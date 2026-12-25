/**
 * Standalone elevated disk-writing worker (used on macOS via osascript admin privilege).
 * Features:
 * - Strict sequential 512 KiB / 4096-byte aligned writes via streamImageToWritable
 * - Deferred first-1 MiB (MBR + Primary GPT) write until the very end
 * - Automatic 5x retry with backoff + 64 KiB sub-chunk step-down for flaky USB hubs/drives
 * - Clear Chinese diagnostics for macOS POSIX raw-device errors
 * - Post-write GPT/MBR/APM read-back verification
 *
 * Usage:
 *   ELECTRON_RUN_AS_NODE=1 electron udif-writer-cli.js <imagePath> <diskId> <statusFile> <cancelFile> <maxBytes>
 */
const fs = require('fs');
const { Writable } = require('stream');
const { execFileSync } = require('child_process');
const { streamImageToWritable, verifyBootSignature } = require('./udif');

const ALIGN_BYTES = 4096;
const HEAD_SIZE = 1024 * 1024; // 1 MiB deferred MBR + GPT header
const RETRY_SUBCHUNK = 64 * 1024; // 64 KiB safe fallback transfer size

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
  // Lightweight synchronous backoff inside isolated worker process
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function writeAlignedWithRetry(fd, diskOffset, buf, length) {
  let blockSize = length;
  const maxAttempts = 5;
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      let pos = 0;
      while (pos < length) {
        const step = Math.min(blockSize, length - pos);
        let written = 0;
        while (written < step) {
          const n = fs.writeSync(fd, buf, pos + written, step - written, diskOffset + pos + written);
          if (n <= 0) {
            const e = new Error('write returned 0 bytes');
            e.code = 'EIO';
            throw e;
          }
          written += n;
        }
        pos += step;
      }
      return;
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts) {
        throw new Error(describePosixWriteError(lastErr, diskOffset));
      }
      blockSize = RETRY_SUBCHUNK;
      sleepSync(400 * attempt);
    }
  }
}

/**
 * Writable stream sink that writes 4096-byte aligned blocks to a raw block device (or test file),
 * deferring the first 1 MiB (MBR + Primary GPT) until finish(), with 64 KiB retry step-down.
 */
class SafeRawDeviceWritable extends Writable {
  constructor(outFd, { maxTargetBytes = 0, onWritten } = {}) {
    super({ highWaterMark: 1024 * 1024 });
    this.outFd = outFd;
    this.maxTargetBytes = maxTargetBytes;
    this.onWritten = onWritten;
    this.diskOffset = 0;
    this.totalInputBytes = 0;
    this.deferredHead = Buffer.alloc(HEAD_SIZE, 0);
    this.deferredHeadLen = 0;
    this.zeroBuf = Buffer.alloc(512 * 1024, 0);
  }

  _write(chunk, encoding, callback) {
    try {
      let buf = chunk;
      let writeLen = buf.length;
      if (writeLen % ALIGN_BYTES !== 0) {
        const padded = Math.ceil(writeLen / ALIGN_BYTES) * ALIGN_BYTES;
        buf = Buffer.alloc(padded, 0);
        chunk.copy(buf, 0, 0, chunk.length);
        writeLen = padded;
      }

      if (this.maxTargetBytes > 0 && this.diskOffset + writeLen > this.maxTargetBytes) {
        const rem = this.maxTargetBytes - this.diskOffset;
        if (rem <= 0) {
          callback();
          return;
        }
        writeLen = Math.floor(rem / 512) * 512;
        if (writeLen <= 0) {
          callback();
          return;
        }
      }

      if (this.diskOffset < HEAD_SIZE) {
        const headTake = Math.min(writeLen, HEAD_SIZE - this.diskOffset);
        buf.copy(this.deferredHead, this.diskOffset, 0, headTake);
        if (this.diskOffset + headTake > this.deferredHeadLen) {
          this.deferredHeadLen = this.diskOffset + headTake;
        }
        // Write zeros to the first 1 MiB for now
        let zRem = headTake;
        let zOff = this.diskOffset;
        while (zRem > 0) {
          const zStep = Math.min(this.zeroBuf.length, zRem);
          writeAlignedWithRetry(this.outFd, zOff, this.zeroBuf, zStep);
          zOff += zStep;
          zRem -= zStep;
        }
        // If this chunk crossed past HEAD_SIZE, write the tail normally
        if (writeLen > headTake) {
          writeAlignedWithRetry(this.outFd, this.diskOffset + headTake, buf.subarray(headTake), writeLen - headTake);
        }
      } else {
        writeAlignedWithRetry(this.outFd, this.diskOffset, buf, writeLen);
      }

      this.diskOffset += writeLen;
      this.totalInputBytes += chunk.length;
      if (typeof this.onWritten === 'function') {
        this.onWritten(this.totalInputBytes);
      }
      callback();
    } catch (err) {
      callback(err);
    }
  }

  _final(callback) {
    try {
      // Atomically write the saved first 1 MiB (MBR + Primary GPT) at offset 0
      if (this.deferredHeadLen > 0) {
        const headAligned = Math.ceil(this.deferredHeadLen / ALIGN_BYTES) * ALIGN_BYTES;
        const stepSize = 512 * 1024;
        let pos = 0;
        while (pos < headAligned) {
          const step = Math.min(stepSize, headAligned - pos);
          writeAlignedWithRetry(this.outFd, pos, this.deferredHead.subarray(pos, pos + step), step);
          pos += step;
        }
      }
      callback();
    } catch (err) {
      callback(err);
    }
  }
}

async function main() {
  const [, , imagePath, diskId, statusFile, cancelFile, maxBytesArg] = process.argv;
  if (!imagePath || !diskId || !statusFile) {
    console.error('Missing required arguments');
    process.exit(2);
  }

  // Strict macOS device name validation: must be disk1..disk99, NEVER disk0
  if (!/^disk([1-9]\d*)$/.test(diskId)) {
    writeStatus(statusFile, { stage: 'error', message: `安全拦截：非法目标磁盘标识 ${diskId}` });
    process.exit(3);
  }

  const maxTargetBytes = Number(maxBytesArg) || 0;
  const diskPath = `/dev/${diskId}`;
  const rawDiskPath = `/dev/r${diskId}`;

  try {
    writeStatus(statusFile, { stage: 'preparing', message: `正在卸载 ${diskPath} 上的旧分区...` });
    execFileSync('diskutil', ['unmountDisk', 'force', diskPath], { stdio: 'pipe' });

    writeStatus(statusFile, { stage: 'writing', percent: 0, message: `正在高速写入镜像到 ${rawDiskPath}（安全对齐模式）...` });
    const outFd = fs.openSync(rawDiskPath, 'r+');
    let verification;
    let writtenBytes = 0;

    try {
      const startTime = Date.now();
      let lastReport = 0;
      let totalExpected = 0;

      const sink = new SafeRawDeviceWritable(outFd, {
        maxTargetBytes,
        onWritten: (bytesNow) => {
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
            etaSeconds: eta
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
        // raw char device on macOS may not support fsync; writes are already unbuffered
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
  describePosixWriteError
};
