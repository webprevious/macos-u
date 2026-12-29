/**
 * Standalone elevated disk-writing worker (used on macOS via osascript admin privilege).
 * Features:
 * - Adaptive gear shifting:
 *     * External HDD / PSSD starts at 2 MiB, auto-upshifts to 4 MiB (>= 60 MB/s)
 *     * Fast USB 3.x flash drives start at 1 MiB, auto-upshift to 2 MiB / 4 MiB
 *     * Flaky USB drives / hubs persistently downshift (4M -> 2M -> 1M -> 512K -> 256K -> 64K)
 *       and stay in safe mode so they don't repeatedly stall or disconnect
 * - Strict 4096-byte aligned writes & deferred first-1 MiB (MBR + Primary GPT) write
 * - Clear Chinese diagnostics for macOS POSIX raw-device errors
 * - Post-write GPT/MBR/APM read-back verification
 *
 * Usage:
 *   ELECTRON_RUN_AS_NODE=1 electron udif-writer-cli.js <imagePath> <diskId> <statusFile> <cancelFile> <maxBytes> [deviceKind]
 */
const fs = require('fs');
const { Writable } = require('stream');
const { execFileSync } = require('child_process');
const { streamImageToWritable, verifyBootSignature } = require('./udif');

const ALIGN_BYTES = 4096;
const HEAD_SIZE = 1024 * 1024; // 1 MiB deferred MBR + GPT header
const GEARS = [4 * 1024 * 1024, 2 * 1024 * 1024, 1 * 1024 * 1024, 512 * 1024, 256 * 1024, 64 * 1024];

function gearLabel(blockSize, degraded) {
  if (degraded && blockSize <= 256 * 1024) return `兼容护盘 ${Math.round(blockSize / 1024)}KB`;
  if (blockSize >= 4 * 1024 * 1024) return '极速满载 4MB';
  if (blockSize >= 2 * 1024 * 1024) return '高速大块 2MB';
  if (blockSize >= 1 * 1024 * 1024) return '标准 1MB';
  return `稳健 ${Math.round(blockSize / 1024)}KB`;
}

function writeStatus(statusFile, payload) {
  try {
    fs.appendFileSync(statusFile, `${JSON.stringify({ ts: Date.now(), ...payload })}\n`, 'utf8');
  } catch (_) {
    // ignore
  }
}

function describePosixWriteError(err, offsetBytes) {
  const code = (err && err.code) || '';
  const mb = Math.floor((offsetBytes || 0) / (1024 * 1024));
  switch (code) {
    case 'EACCES':
    case 'EPERM':
      return `没有写入权限（${code}）：请确认已在系统弹窗输入正确的 Mac 开机密码，并在「系统设置 → 隐私与安全性 → 完全磁盘访问权限」允许本软件访问外置磁盘（位置 ${mb} MB）`;
    case 'EBUSY':
      return `目标磁盘正被占用（EBUSY）：请先关闭访达中打开的该 U 盘窗口或占用程序后重试（位置 ${mb} MB）`;
    case 'EROFS':
      return `设备处于只读/写保护状态（EROFS）：请检查 U 盘物理写保护开关或更换 U 盘`;
    case 'ENXIO':
    case 'ENODEV':
      return `U 盘或移动硬盘在写入途中掉线（${code}，位置 ${mb} MB）：请插牢接口，尽量避免使用供电不足的 Type-C 扩展坞`;
    case 'EIO':
      return `U 盘底层 I/O 写入失败（EIO，位置 ${mb} MB）：常见于 Type-C 扩展坞供电不足、接口松动或 U 盘坏块/扩容盘，建议直连 Mac 接口或更换 U 盘重试`;
    case 'ENOSPC':
      return `目标磁盘空间不足（ENOSPC，位置 ${mb} MB）：请更换容量更大的 U 盘或移动硬盘`;
    case 'EINVAL':
      return `底层扇区对齐参数被拒绝（EINVAL，位置 ${mb} MB）：请重试或更换 U 盘`;
    default:
      return `macOS 底层写盘失败（${code || (err && err.message) || err}，位置 ${mb} MB）：请检查接口连接、扩展坞供电或更换 U 盘`;
  }
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

/**
 * Adaptive Writable sink for raw block devices:
 * - Aggregates/slices writes to the current adaptive gear size (up to 4 MiB for PSSD/fast USB,
 *   persistently stepping down to 64 KiB on errors or severe stalls for flaky drives)
 * - Defers first 1 MiB (MBR + Primary GPT) until _final()
 */
class SafeRawDeviceWritable extends Writable {
  constructor(outFd, { maxTargetBytes = 0, deviceKind = 'usb-flash', onWritten, writeSyncFn } = {}) {
    super({ highWaterMark: 4 * 1024 * 1024 });
    this.outFd = outFd;
    this.maxTargetBytes = maxTargetBytes;
    this.onWritten = onWritten;
    this.writeSyncFn = writeSyncFn || fs.writeSync;
    this.diskOffset = 0;
    this.totalInputBytes = 0;
    this.deferredHead = Buffer.alloc(HEAD_SIZE, 0);
    this.deferredHeadLen = 0;
    this.zeroBuf = Buffer.alloc(HEAD_SIZE, 0);

    // Adaptive gear state
    this.gearIndex = deviceKind === 'usb-hdd' ? 1 : 2; // 2 MiB for HDD/PSSD, 1 MiB for USB flash
    this.hasDegraded = false;
    this.pendingBuf = Buffer.allocUnsafe(GEARS[0]);
    this.pendingLen = 0;
    this.lastSampleBytes = 0;
    this.lastSampleTime = Date.now();
  }

  getGearInfo() {
    return {
      blockSize: GEARS[this.gearIndex],
      degraded: this.hasDegraded,
      label: gearLabel(GEARS[this.gearIndex], this.hasDegraded)
    };
  }

  _downshift(jumpToSafe = false) {
    this.hasDegraded = true;
    if (jumpToSafe) {
      this.gearIndex = GEARS.length - 1;
    } else if (this.gearIndex < GEARS.length - 1) {
      this.gearIndex += 1;
    }
  }

  _writeAlignedWithRetry(diskOffset, buf, length) {
    const maxAttempts = 5;
    let lastErr = null;
    let attemptBlockSize = Math.min(GEARS[this.gearIndex], length);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        let pos = 0;
        while (pos < length) {
          const step = Math.min(attemptBlockSize, length - pos);
          const t0 = Date.now();
          let written = 0;
          while (written < step) {
            const n = this.writeSyncFn(this.outFd, buf, pos + written, step - written, diskOffset + pos + written);
            if (n <= 0) {
              const e = new Error('write returned 0 bytes');
              e.code = 'EIO';
              throw e;
            }
            written += n;
          }
          if (Date.now() - t0 > 6000 && this.gearIndex < GEARS.length - 1) {
            this._downshift(false);
            attemptBlockSize = Math.min(attemptBlockSize, GEARS[this.gearIndex]);
          }
          pos += step;
          if (this.hasDegraded && GEARS[this.gearIndex] <= 64 * 1024 && pos < length) {
            sleepSync(2);
          }
        }
        return;
      } catch (err) {
        lastErr = err;
        this._downshift(attempt >= 2);
        attemptBlockSize = GEARS[this.gearIndex];
        if (attempt >= maxAttempts) {
          throw new Error(describePosixWriteError(lastErr, diskOffset));
        }
        sleepSync(400 * attempt);
      }
    }
  }

  _flushPending(isFinal = false) {
    if (this.pendingLen === 0) return;
    let writeLen = this.pendingLen;
    if (writeLen % ALIGN_BYTES !== 0) {
      if (!isFinal) {
        // Keep remainder until we have a sector-aligned block
        const alignedPart = Math.floor(writeLen / ALIGN_BYTES) * ALIGN_BYTES;
        if (alignedPart === 0) return;
        this._commitBlock(this.pendingBuf, alignedPart);
        const rem = writeLen - alignedPart;
        this.pendingBuf.copy(this.pendingBuf, 0, alignedPart, writeLen);
        this.pendingLen = rem;
        return;
      }
      const padded = Math.ceil(writeLen / ALIGN_BYTES) * ALIGN_BYTES;
      this.pendingBuf.fill(0, writeLen, padded);
      writeLen = padded;
    }
    this._commitBlock(this.pendingBuf, writeLen);
    this.pendingLen = 0;
  }

  _commitBlock(buf, rawLen) {
    let writeLen = rawLen;
    if (this.maxTargetBytes > 0 && this.diskOffset + writeLen > this.maxTargetBytes) {
      const rem = this.maxTargetBytes - this.diskOffset;
      if (rem <= 0) return;
      writeLen = Math.floor(rem / 512) * 512;
      if (writeLen <= 0) return;
    }

    if (this.diskOffset < HEAD_SIZE) {
      const headTake = Math.min(writeLen, HEAD_SIZE - this.diskOffset);
      buf.copy(this.deferredHead, this.diskOffset, 0, headTake);
      if (this.diskOffset + headTake > this.deferredHeadLen) {
        this.deferredHeadLen = this.diskOffset + headTake;
      }
      this._writeAlignedWithRetry(this.diskOffset, this.zeroBuf, headTake);
      if (writeLen > headTake) {
        this._writeAlignedWithRetry(this.diskOffset + headTake, buf.subarray(headTake), writeLen - headTake);
      }
    } else {
      this._writeAlignedWithRetry(this.diskOffset, buf, writeLen);
    }

    this.diskOffset += writeLen;

    // Auto-upshift for high-speed PSSD / USB 3.2 if no errors have occurred
    const now = Date.now();
    const dt = (now - this.lastSampleTime) / 1000;
    if (dt >= 1.2) {
      const instantSpeed = (this.diskOffset - this.lastSampleBytes) / dt;
      this.lastSampleBytes = this.diskOffset;
      this.lastSampleTime = now;
      if (!this.hasDegraded) {
        if (instantSpeed >= 60 * 1024 * 1024 && this.gearIndex > 0) {
          this.gearIndex = 0; // 4 MiB
        } else if (instantSpeed >= 35 * 1024 * 1024 && this.gearIndex > 1) {
          this.gearIndex = 1; // 2 MiB
        }
      }
    }
  }

  _write(chunk, encoding, callback) {
    try {
      let off = 0;
      while (off < chunk.length) {
        const targetSize = GEARS[this.gearIndex];
        const cap = Math.min(this.pendingBuf.length, targetSize);
        if (this.pendingLen >= cap) {
          this._flushPending(false);
        }
        const space = Math.max(ALIGN_BYTES, cap - this.pendingLen);
        const take = Math.min(space, chunk.length - off, this.pendingBuf.length - this.pendingLen);
        chunk.copy(this.pendingBuf, this.pendingLen, off, off + take);
        this.pendingLen += take;
        off += take;
        if (this.pendingLen >= targetSize) {
          this._flushPending(false);
        }
      }

      this.totalInputBytes += chunk.length;
      if (typeof this.onWritten === 'function') {
        this.onWritten(this.totalInputBytes, this.getGearInfo());
      }
      callback();
    } catch (err) {
      callback(err);
    }
  }

  _final(callback) {
    try {
      this._flushPending(true);
      if (this.deferredHeadLen > 0) {
        const headAligned = Math.ceil(this.deferredHeadLen / ALIGN_BYTES) * ALIGN_BYTES;
        this._writeAlignedWithRetry(0, this.deferredHead, headAligned);
      }
      callback();
    } catch (err) {
      callback(err);
    }
  }
}

async function main() {
  const [, , imagePath, diskId, statusFile, cancelFile, maxBytesArg, deviceKindArg] = process.argv;
  if (!imagePath || !diskId || !statusFile) {
    console.error('Missing required arguments');
    process.exit(2);
  }

  if (!/^disk([1-9]\d*)$/.test(diskId)) {
    writeStatus(statusFile, { stage: 'error', message: `安全拦截：非法目标磁盘标识 ${diskId}` });
    process.exit(3);
  }

  const maxTargetBytes = Number(maxBytesArg) || 0;
  const deviceKind = deviceKindArg || 'usb-flash';
  const diskPath = `/dev/${diskId}`;
  const rawDiskPath = `/dev/r${diskId}`;

  try {
    writeStatus(statusFile, { stage: 'preparing', message: `正在卸载 ${diskPath} 上的旧分区...` });
    execFileSync('diskutil', ['unmountDisk', 'force', diskPath], { stdio: 'pipe' });

    writeStatus(statusFile, { stage: 'writing', percent: 0, message: `正在高速写入镜像到 ${rawDiskPath}（自适应变速护盘模式）...` });
    const outFd = fs.openSync(rawDiskPath, 'r+');
    let verification;
    let writtenBytes = 0;

    try {
      const startTime = Date.now();
      let lastReport = 0;
      let totalExpected = 0;

      const sink = new SafeRawDeviceWritable(outFd, {
        maxTargetBytes,
        deviceKind,
        onWritten: (bytesNow, gear) => {
          const now = Date.now();
          if (now - lastReport < 300) return;
          lastReport = now;
          const elapsed = Math.max((now - startTime) / 1000, 0.001);
          const speed = bytesNow / elapsed;
          const total = totalExpected || bytesNow;
          const pct = total > 0 ? Math.min(98, (bytesNow / total) * 100) : 0;
          const eta = speed > 0 ? Math.round(Math.max(total - bytesNow, 0) / speed) : 0;
          writeStatus(statusFile, {
            stage: 'writing',
            percent: Number(pct.toFixed(1)),
            writtenBytes: bytesNow,
            totalBytes: total,
            speedBytesPerSec: speed,
            etaSeconds: eta,
            gearLabel: gear ? gear.label : ''
          });
        }
      });

      const finishedPromise = new Promise((resolve, reject) => {
        sink.on('finish', resolve);
        sink.on('error', reject);
      });

      const res = await streamImageToWritable(imagePath, sink, {
        maxTargetBytes,
        shouldAbort: () => Boolean(cancelFile && fs.existsSync(cancelFile)),
        onProgress: (p) => {
          if (p.totalBytes) totalExpected = p.totalBytes;
        }
      });

      writeStatus(statusFile, { stage: 'verifying', percent: 99, message: '正在写入启动引导分区表并校验完整性...' });
      sink.end();
      await finishedPromise;
      writtenBytes = res.writtenBytes;

      try {
        fs.fsyncSync(outFd);
      } catch (_) {
        // raw char device on macOS may not support fsync
      }
      verification = verifyBootSignature(outFd);
    } finally {
      fs.closeSync(outFd);
    }

    try {
      execFileSync('diskutil', ['unmountDisk', 'force', diskPath], { stdio: 'pipe' });
    } catch (_) {
      // ignore
    }

    writeStatus(statusFile, {
      stage: 'done',
      percent: 100,
      writtenBytes,
      verification,
      message: '写入与校验完成！'
    });
    process.exit(0);
  } catch (err) {
    writeStatus(statusFile, {
      stage: 'error',
      message: err && err.message ? err.message : String(err)
    });
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  SafeRawDeviceWritable,
  describePosixWriteError,
  gearLabel
};
