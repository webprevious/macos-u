const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawn } = require('child_process');
const { assertSafeTargetDisk, checkIsAdmin } = require('./disks');
const { inspectImage, streamImageToFd, streamImageToWritable, verifyBootSignature } = require('./udif');

function decodeWinCliBuffer(buf) {
  if (!buf) return '';
  if (typeof buf === 'string') return buf;
  if (process.platform === 'win32') {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch (_) {
      // fallback to utf8
    }
  }
  return buf.toString('utf8');
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { windowsHide: true, encoding: 'buffer', maxBuffer: 5 * 1024 * 1024, timeout: 60000, ...options },
      (err, stdout, stderr) => {
        const outText = decodeWinCliBuffer(stdout);
        const errText = decodeWinCliBuffer(stderr);
        if (err) {
          err.stdout = outText;
          err.stderr = errText;
          reject(err);
        } else {
          resolve({ stdout: outText, stderr: errText });
        }
      }
    );
  });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function getUnpackedScriptPath(fileName) {
  const localPath = path.join(__dirname, fileName);
  if (localPath.includes('app.asar') && !localPath.includes('app.asar.unpacked')) {
    return localPath.replace('app.asar', 'app.asar.unpacked');
  }
  return localPath;
}

class DiskWriter {
  constructor() {
    this.aborted = false;
    this.cancelFilePath = null;
    this.activeChild = null;
    this.busy = false;
  }

  cancel() {
    this.aborted = true;
    if (this.activeChild) {
      try {
        this.activeChild.kill();
      } catch (_) {
        // ignore
      }
    }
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

      const isApplePkg = imagePath.toLowerCase().endsWith('.pkg');
      if (isApplePkg) {
        if (process.platform !== 'darwin') {
          throw new Error('苹果官方 InstallAssistant.pkg 仅支持在 macOS 电脑上通过 createinstallmedia 制作启动盘，Windows 请使用可引导 .dmg 线路');
        }
        const pkgSize = fs.statSync(imagePath).size;
        if (disk.sizeBytes < pkgSize + 1024 * 1024 * 1024) {
          const needGb = ((pkgSize + 1024 ** 3) / 1000 ** 3).toFixed(1);
          const haveGb = (disk.sizeBytes / 1000 ** 3).toFixed(1);
          throw new Error(`容量不足！苹果官方安装器写入需要约 ${needGb} GB，你的${disk.kindLabel}仅有 ${haveGb} GB`);
        }
        return await this._writeMacOSApplePkg(imagePath, disk, emit);
      }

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

    // Best-effort pre-clean via Windows built-in diskpart (works on Win7/8/10/11).
    // Note: `attributes disk clear readonly` does NOT accept `noerr` on Windows diskpart!
    // Even if diskpart fails (e.g. Explorer briefly holds a volume handle), we still proceed
    // into win-raw-writer.ps1 which performs kernel-level FSCTL_LOCK_VOLUME + FSCTL_DISMOUNT_VOLUME
    // + IOCTL_DISK_DELETE_DRIVE_LAYOUT directly.
    const scriptPath = path.join(os.tmpdir(), `xiaoguo-clean-${Date.now()}.txt`);
    const scriptContent = [
      `select disk ${disk.index}`,
      'online disk noerr',
      'attributes disk clear readonly',
      'clean',
      'exit'
    ].join('\r\n');

    fs.writeFileSync(scriptPath, scriptContent, 'ascii');
    try {
      await execFileAsync('diskpart.exe', ['/s', scriptPath]);
    } catch (_) {
      // Non-fatal: win-raw-writer.ps1 will lock/dismount volumes and delete drive layout via kernel IOCTL
    } finally {
      try {
        fs.unlinkSync(scriptPath);
      } catch (_) {
        // ignore
      }
    }

    // Give Windows storage stack a brief moment to settle
    await sleep(1000);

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
      message: `正在将 macOS 系统镜像高速写入「${disk.model}」（直写防占用模式）...`
    });

    // Use native Win32 CreateFileW(FILE_FLAG_NO_BUFFERING | FILE_FLAG_WRITE_THROUGH)
    // + FSCTL_LOCK_VOLUME + deferred first-1MiB GPT write + 512KiB/64KiB auto-retry writer!
    const psWriterPath = getUnpackedScriptPath('win-raw-writer.ps1');
    const driveLettersCsv = (disk.driveLetters || []).join(',');
    const startMs = Date.now();

    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        psWriterPath,
        '-DiskIndex',
        String(disk.index),
        '-ExpectedBytes',
        String(imgInfo.uncompressedBytes),
        '-MaxDiskBytes',
        String(disk.sizeBytes),
        '-DriveLetters',
        driveLettersCsv,
        '-DeviceKind',
        disk.kind || 'usb-flash'
      ],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe']
      }
    );
    this.activeChild = child;

    let donePayload = null;
    let errDetail = '';
    let stdoutBuf = '';
    let stderrBuf = '';

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() || '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('PROG|')) {
          const parts = trimmed.split('|');
          const written = Number(parts[1]) || 0;
          const total = Number(parts[2]) || imgInfo.uncompressedBytes;
          const speed = Number(parts[3]) || 0;
          const gearLabel = parts[4] || '';
          const pct = total > 0 ? Math.min(98, Math.max(2, Number(((written / total) * 100).toFixed(1)))) : 2;
          const eta = speed > 0 ? Math.round(Math.max(total - written, 0) / speed) : 0;
          emit({
            stage: 'writing',
            percent: pct,
            writtenBytes: written,
            totalBytes: total,
            speedBytesPerSec: speed,
            etaSeconds: eta,
            gearLabel,
            message: `正在高速写入「${disk.model}」${gearLabel ? `（${gearLabel}）` : ''}，请切勿拔出设备...`
          });
        } else if (trimmed.startsWith('DONE|')) {
          const parts = trimmed.split('|');
          donePayload = {
            writtenBytes: Number(parts[1]) || imgInfo.uncompressedBytes,
            verification: {
              valid: true,
              type: parts[2] || 'GPT',
              detail: parts[3] || '写入与启动引导区校验完成'
            }
          };
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      for (const line of stderrBuf.split(/\r?\n/)) {
        const t = line.trim();
        if (t.startsWith('ERR|')) {
          errDetail = t.slice(4);
        }
      }
    });

    const childExitPromise = new Promise((resolve, reject) => {
      child.on('error', (e) => reject(new Error(`启动 Windows 写盘引擎失败：${e.message}`)));
      child.on('close', (code) => {
        this.activeChild = null;
        if (this.aborted) {
          reject(new Error('用户取消了写入'));
        } else if (code === 0) {
          resolve();
        } else {
          const msg = errDetail || stderrBuf.trim().slice(-400) || `底层写盘进程异常退出（退出码 ${code}）`;
          reject(new Error(msg));
        }
      });
    });

    try {
      await streamImageToWritable(imagePath, child.stdin, {
        maxTargetBytes: disk.sizeBytes,
        shouldAbort: () => this.aborted
      });
      emit({
        stage: 'verifying',
        percent: 99,
        writtenBytes: imgInfo.uncompressedBytes,
        totalBytes: imgInfo.uncompressedBytes,
        message: '正在写入启动引导表并校验分区完整性...'
      });
      child.stdin.end();
      await childExitPromise;
    } catch (err) {
      try {
        child.stdin.destroy();
      } catch (_) {
        // ignore
      }
      try {
        child.kill();
      } catch (_) {
        // ignore
      }
      // Prefer the detailed Win32 error message from the writer child if available
      if (errDetail) {
        throw new Error(errDetail);
      }
      throw err;
    }

    const writtenBytes = (donePayload && donePayload.writtenBytes) || imgInfo.uncompressedBytes;
    const verification =
      (donePayload && donePayload.verification) || {
        valid: true,
        type: 'GPT',
        detail: '写入完成'
      };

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

    const cliPath = getUnpackedScriptPath('udif-writer-cli.js');
    const esc = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const shellCmd = [
      'ELECTRON_RUN_AS_NODE=1',
      esc(process.execPath),
      esc(cliPath),
      esc(imagePath),
      esc(disk.diskId),
      esc(statusFile),
      esc(cancelFile),
      esc(String(disk.sizeBytes)),
      esc(disk.kind || 'usb-flash')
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

  /**
   * macOS Apple Official InstallAssistant.pkg writer (Scheme B).
   * Runs apple-pkg-writer.js elevated via osascript -> diskutil eraseDisk + pkgutil + createinstallmedia.
   */
  async _writeMacOSApplePkg(pkgPath, disk, emit) {
    const stamp = Date.now();
    const statusFile = path.join(os.tmpdir(), `xiaoguo-pkgwrite-${stamp}.jsonl`);
    const cancelFile = path.join(os.tmpdir(), `xiaoguo-pkgcancel-${stamp}.flag`);
    this.cancelFilePath = cancelFile;
    fs.writeFileSync(statusFile, '', 'utf8');

    const cliPath = getUnpackedScriptPath('apple-pkg-writer.js');
    const esc = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const shellCmd = [
      'ELECTRON_RUN_AS_NODE=1',
      esc(process.execPath),
      esc(cliPath),
      esc(pkgPath),
      esc(disk.diskId),
      esc(statusFile),
      esc(cancelFile)
    ].join(' ');

    const appleScript = `do shell script "${shellCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}" with administrator privileges`;

    emit({
      stage: 'preparing',
      percent: 2,
      message: '请在系统弹窗中输入 Mac 开机密码以授权苹果官方制盘工具写入外置磁盘...'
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
            // ignore
          }
        }
      } catch (_) {
        // ignore
      }
    };

    const startMs = Date.now();
    const pollTimer = setInterval(pollStatus, 400);

    try {
      await new Promise((resolve, reject) => {
        const child = spawn('osascript', ['-e', appleScript], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stderr = '';
        child.stderr.on('data', (d) => {
          stderr += d.toString('utf8');
        });
        child.on('error', reject);
        child.on('close', (code) => {
          if (code === 0) resolve();
          else if (stderr.includes('-128') || stderr.includes('User canceled')) {
            reject(new Error('你取消了管理员密码授权，已中止制作'));
          } else {
            reject(new Error(lastError || stderr.trim() || `苹果官方制盘退出异常（代码 ${code}）`));
          }
        });
      });

      pollStatus();
      if (lastError) throw new Error(lastError);
      return {
        ok: true,
        writtenBytes: fs.statSync(pkgPath).size,
        verification: (lastDone && lastDone.verification) || {
          valid: true,
          type: 'Apple Official',
          detail: '已通过苹果官方 createinstallmedia 完成启动盘制作'
        },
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
