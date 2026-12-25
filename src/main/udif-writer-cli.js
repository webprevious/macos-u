/**
 * Standalone elevated disk-writing worker (used on macOS via osascript admin privilege,
 * and can also be invoked for diagnostics/CLI testing).
 *
 * Usage:
 *   ELECTRON_RUN_AS_NODE=1 electron udif-writer-cli.js <imagePath> <diskId> <statusFile> <cancelFile> <maxBytes>
 */
const fs = require('fs');
const { execFileSync } = require('child_process');
const { streamImageToFd, verifyBootSignature } = require('./udif');

function writeStatus(statusFile, payload) {
  try {
    fs.appendFileSync(statusFile, `${JSON.stringify({ ts: Date.now(), ...payload })}\n`, 'utf8');
  } catch (_) {
    // ignore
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

    writeStatus(statusFile, { stage: 'writing', percent: 0, message: `正在高速写入镜像到 ${rawDiskPath}...` });
    const outFd = fs.openSync(rawDiskPath, 'r+');
    let verification;
    let writtenBytes = 0;
    try {
      const res = await streamImageToFd(imagePath, outFd, {
        maxTargetBytes,
        shouldAbort: () => Boolean(cancelFile && fs.existsSync(cancelFile)),
        onProgress: (p) => {
          writeStatus(statusFile, {
            stage: 'writing',
            percent: p.percent,
            writtenBytes: p.writtenBytes,
            totalBytes: p.totalBytes,
            speedBytesPerSec: p.speedBytesPerSec,
            etaSeconds: p.etaSeconds
          });
        }
      });
      writtenBytes = res.writtenBytes;
      writeStatus(statusFile, { stage: 'verifying', percent: 99, message: '正在同步缓存并校验启动分区表...' });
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

main();
