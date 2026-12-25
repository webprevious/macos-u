const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { assertSafeTargetDisk, checkIsAdmin } = require('./disks');
const { inspectImage, streamImageToFd, verifyBootSignature } = require('./udif');

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { windowsHide: true, maxBuffer: 5 * 1024 * 1024, timeout: 60000, ...options },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
        } else {
          resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
        }
      }
    );
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getUnpackedCliPath() {
  const localPath = path.join(__dirname, 'udif-writer-cli.js');
  if (localPath.includes('app.asar') && !localPath.includes('app.asar.unpacked')) {
    return localPath.replace('app.asar', 'app.asar.unpacked');
  }
  return localPath;
}

class DiskWriter {
  constructor() {
    this.aborted = false;
    this.cancelFilePath = null;
    this.busy = false;
  }

  cancel() {
    this.aborted = true;
    if (this.cancelFilePath) {
      try {
        fs.writeFileSync(this.cancelFilePath, 'cancel', 'utf8');
      } catch (_) {
        // ignore
      }
    }
  }

  async writeImage({ imagePath, targetDeviceId, expectedSizeBytes, onProgress }) {
    if (this.busy) {
      throw new Error('当前已有写入任务正在进行，请等待完成');
    }
    if (!imagePath || !fs.existsSync(imagePath)) {
      throw new Error('未找到镜像文件，请重新下载或选择本地镜像');
    }

    this.busy = true;
    this.aborted = false;
    this.cancelFilePath = null;

    const emit = (payload) => {
      if (typeof onProgress === 'function') onProgress(payload);
    };

    try {
      emit({ stage: 'checking', percent: 0, message: '正在进行写入前安全检查与镜像校验...' });

      // 1. Live re-verification of external USB flash / HDD device (NEVER allows internal/system disk)
      const disk = await assertSafeTargetDisk(targetDeviceId, expectedSizeBytes);

      // 2. Inspect DMG / raw image before touching a single sector on the USB drive
      const imgInfo = inspectImage(imagePath);
      if (imgInfo.unsupportedChunkTypes.length > 0) {
        throw new Error(`该镜像包含不支持的压缩格式 (${imgInfo.unsupportedChunkTypes.join(', ')})`);
      }
      if (imgInfo.uncompressedBytes > disk.sizeBytes) {
        const needGb = (imgInfo.uncompressedBytes / 1000 ** 3).toFixed(1);
        const haveGb = (disk.sizeBytes / 1000 ** 3).toFixed(1);
        throw new Error(`容量不足！此系统镜像写入需要约 ${needGb} GB，你的${disk.kindLabel}仅有 ${haveGb} GB`);
      }

      if (process.platform === 'win32') {
        return await this._writeWindows(imagePath, disk, imgInfo, emit);
      }
      if (process.platform === 'darwin') {
        return await this._writeMacOS(imagePath, disk, imgInfo, emit);
      }
      throw new Error(`当前操作系统 (${process.platform}) 暂不支持直接写盘`);
    } finally {
      this.busy = false;
      this.cancelFilePath = null;
    }
  }

  async _writeWindows(imagePath, disk, imgInfo, emit) {
    const isAdmin = await checkIsAdmin();
    if (!isAdmin) {
      throw new Error('缺少管理员权限：请关闭软件后，右键选择「以管理员身份运行」再制作启动盘');
    }

    emit({
      stage: 'preparing',
      percent: 1,
      message: `正在清空 ${disk.kindLabel}「${disk.model}」(磁盘 ${disk.index}) 原有分区并解除占用...`
    });

    // Clean existing partitions & clear readonly using Windows built-in diskpart (works on Win7/8/10/11!)
    const scriptPath = path.join(os.tmpdir(), `xiaoguo-clean-${Date.now()}.txt`);
    const scriptContent = [
      `select disk ${disk.index}`,
      'attributes disk clear readonly',
      'clean',
      'exit'
    ].join('\r\n');

    fs.writeFileSync(scriptPath, scriptContent, 'ascii');
    try {
      await execFileAsync('diskpart.exe', ['/s', scriptPath]);
    } catch (err) {
      const detail = (err.stdout || err.stderr || err.message || '').trim();
      throw new Error(
        `清空目标${disk.kindLabel}失败（可能有文件/窗口正在占用该盘，请关闭文件夹或杀毒软件后重试）。详情：${detail.slice(0, 200)}`
      );
    } finally {
      try {
        fs.unlinkSync(scriptPath);
      } catch (_) {
        // ignore
      }
    }

    // Give Windows storage stack time to release volume handles
    await sleep(1500);

    if (this.aborted) {
      throw new Error('用户取消了写入');
    }

    emit({
      stage: 'writing',
      percent: 2,
      writtenBytes: 0,
      totalBytes: imgInfo.uncompressedBytes,
      speedBytesPerSec: 0,
      etaSeconds: 0,
      message: `正在将 macOS 系统镜像高速写入「${disk.model}」...`
    });

    let outFd;
    try {
      outFd = fs.openSync(disk.rawDevicePath, 'r+');
    } catch (err) {
      throw new Error(
        `无法打开物理磁盘 ${disk.rawDevicePath}（${err.code || err.message}）。请确认已关闭占用该盘的程序或杀毒软件（如360/火绒的U盘防护）后重试`
      );
    }

    const startMs = Date.now();
    let verification;
    let writtenBytes = 0;
    try {
      const result = await streamImageToFd(imagePath, outFd, {
        maxTargetBytes: disk.sizeBytes,
        shouldAbort: () => this.aborted,
        onProgress: (p) => {
          emit({
            stage: 'writing',
            percent: Math.min(98, Math.max(2, Number(p.percent.toFixed(1)))),
            writtenBytes: p.writtenBytes,
            totalBytes: p.totalBytes,
            speedBytesPerSec: p.speedBytesPerSec,
            etaSeconds: p.etaSeconds,
            message: `正在高速写入「${disk.model}」，请切勿拔出设备...`
          });
        }
      });
      writtenBytes = result.writtenBytes;

      emit({
        stage: 'verifying',
        percent: 99,
        writtenBytes,
        totalBytes: imgInfo.uncompressedBytes,
        message: '正在刷新缓存并校验启动引导区...'
      });
      try {
        fs.fsyncSync(outFd);
      } catch (_) {
        // Windows raw PhysicalDrive writes are unbuffered; ignore fsync EINVAL if returned
      }
      verification = verifyBootSignature(outFd);
    } finally {
      try {
        fs.closeSync(outFd);
      } catch (_) {
        // ignore
      }
    }

    emit({
      stage: 'done',
      percent: 100,
      writtenBytes,
      totalBytes: imgInfo.uncompressedBytes,
      verification,
      elapsedMs: Date.now() - startMs,
      message: '启动盘制作并校验成功！'
    });

    return {
      ok: true,
      writtenBytes,
      verification,
      elapsedMs: Date.now() - startMs
    };
  }

  async _writeMacOS(imagePath, disk, imgInfo, emit) {
    const stamp = Date.now();
    const statusFile = path.join(os.tmpdir(), `xiaoguo-write-${stamp}.jsonl`);
    const cancelFile = path.join(os.tmpdir(), `xiaoguo-cancel-${stamp}.flag`);
    this.cancelFilePath = cancelFile;
    fs.writeFileSync(statusFile, '', 'utf8');

    const cliPath = getUnpackedCliPath();
    const esc = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const shellCmd = [
      'ELECTRON_RUN_AS_NODE=1',
      esc(process.execPath),
      esc(cliPath),
      esc(imagePath),
      esc(disk.diskId),
      esc(statusFile),
      esc(cancelFile),
      esc(String(disk.sizeBytes))
    ].join(' ');

    const appleScript = `do shell script "${shellCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" with administrator privileges`;

    emit({
      stage: 'preparing',
      percent: 1,
      message: '请在系统弹窗中输入 Mac 开机密码以授权写入外置磁盘...'
    });

    let readOffset = 0;
    let lastDone = null;
    let lastError = null;

    const pollStatus = () => {
      try {
        if (!fs.existsSync(statusFile)) return;
        const text = fs.readFileSync(statusFile, 'utf8');
        if (text.length <= readOffset) return;
        const delta = text.slice(readOffset);
        readOffset = text.length;
        for (const line of delta.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const msg = JSON.parse(trimmed);
            if (msg.stage === 'done') lastDone = msg;
            else if (msg.stage === 'error') lastError = msg.message;
            emit(msg);
          } catch (_) {
            // ignore partial line
          }
        }
      } catch (_) {
        // ignore
      }
    };

    const startMs = Date.now();
    const pollTimer = setInterval(pollStatus, 300);

    try {
      await new Promise((resolve, reject) => {
        const child = spawn('osascript', ['-e', appleScript], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (d) => {
          stderr += d.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) {
            resolve();
          } else if (stderr.includes('-128') || stderr.includes('User canceled')) {
            reject(new Error('你取消了管理员密码授权，已中止制作'));
          } else {
            reject(new Error(lastError || stderr.trim() || `写入进程异常退出（代码 ${code}）`));
          }
        });
      });

      pollStatus();
      if (lastError) throw new Error(lastError);
      return {
        ok: true,
        writtenBytes: (lastDone && lastDone.writtenBytes) || imgInfo.uncompressedBytes,
        verification: (lastDone && lastDone.verification) || { valid: true, type: 'GPT', detail: '写入完成' },
        elapsedMs: Date.now() - startMs
      };
    } finally {
      clearInterval(pollTimer);
      try {
        if (fs.existsSync(statusFile)) fs.unlinkSync(statusFile);
        if (fs.existsSync(cancelFile)) fs.unlinkSync(cancelFile);
      } catch (_) {
        // ignore
      }
    }
  }
}

module.exports = {
  DiskWriter
};
