/**
 * Standalone elevated macOS worker for Apple Official InstallAssistant.pkg (Scheme B).
 * Uses Apple's own `diskutil eraseDisk`, `pkgutil --expand-full`, and `createinstallmedia`
 * to build a 100% genuine Apple-signed bootable macOS USB installer from official swcdn.apple.com CDN!
 *
 * Usage:
 *   ELECTRON_RUN_AS_NODE=1 electron apple-pkg-writer.js <pkgPath> <diskId> <statusFile> <cancelFile>
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const VOLUME_NAME = 'XiaoGuoMacUSB';

function writeStatus(statusFile, payload) {
  try {
    fs.appendFileSync(statusFile, `${JSON.stringify({ ts: Date.now(), ...payload })}\n`, 'utf8');
  } catch (_) {
    // ignore
  }
}

function findCreateInstallMedia(rootDir) {
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (ent.name.endsWith('.app')) {
          const candidate = path.join(full, 'Contents', 'Resources', 'createinstallmedia');
          if (fs.existsSync(candidate)) return candidate;
        }
        // Keep recursion shallow for speed
        if (full.length - rootDir.length < 180) stack.push(full);
      }
    }
  }
  return null;
}

function runCommandStreaming(cmd, args, { cancelFile, onLine }) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdoutTail = '';
    let stderrTail = '';

    const cancelWatcher = setInterval(() => {
      if (cancelFile && fs.existsSync(cancelFile)) {
        try {
          child.kill('SIGTERM');
        } catch (_) {
          // ignore
        }
      }
    }, 500);

    const processChunk = (buf, isErr) => {
      const text = buf.toString('utf8');
      if (isErr) stderrTail = (stderrTail + text).slice(-1000);
      else stdoutTail = (stdoutTail + text).slice(-1000);
      if (typeof onLine === 'function') {
        for (const line of text.split(/[\r\n]+/)) {
          const t = line.trim();
          if (t) onLine(t);
        }
      }
    };

    child.stdout.on('data', (b) => processChunk(b, false));
    child.stderr.on('data', (b) => processChunk(b, true));

    child.on('error', (err) => {
      clearInterval(cancelWatcher);
      reject(err);
    });
    child.on('close', (code) => {
      clearInterval(cancelWatcher);
      if (cancelFile && fs.existsSync(cancelFile)) {
        reject(new Error('用户取消了制作'));
      } else if (code === 0) {
        resolve();
      } else {
        reject(new Error(stderrTail.trim() || stdoutTail.trim() || `${cmd} 退出码 ${code}`));
      }
    });
  });
}

async function main() {
  const [, , pkgPath, diskId, statusFile, cancelFile] = process.argv;
  if (!pkgPath || !diskId || !statusFile) {
    console.error('Missing required arguments');
    process.exit(2);
  }
  if (!/^disk([1-9]\d*)$/.test(diskId)) {
    writeStatus(statusFile, { stage: 'error', message: `安全拦截：非法目标磁盘标识 ${diskId}` });
    process.exit(3);
  }

  const diskPath = `/dev/${diskId}`;
  const volumePath = `/Volumes/${VOLUME_NAME}`;
  const expandDir = path.join(os.tmpdir(), `xiaoguo-pkg-expand-${Date.now()}`);

  try {
    writeStatus(statusFile, {
      stage: 'preparing',
      percent: 5,
      message: `正在抹掉并格式化 ${diskPath} 为 macOS 启动分区格式（GUID + HFS+）...`
    });
    execFileSync('diskutil', ['eraseDisk', 'HFS+', VOLUME_NAME, 'GPT', diskPath], { stdio: 'pipe' });

    if (cancelFile && fs.existsSync(cancelFile)) {
      throw new Error('用户取消了制作');
    }

    writeStatus(statusFile, {
      stage: 'writing',
      percent: 15,
      message: '正在从苹果官方 InstallAssistant.pkg 解包官方安装器（约需 1～2 分钟）...'
    });
    await runCommandStreaming('pkgutil', ['--expand-full', pkgPath, expandDir], { cancelFile });

    const createMediaBin = findCreateInstallMedia(expandDir);
    if (!createMediaBin) {
      throw new Error('未能从苹果官方安装包中找到 createinstallmedia 工具，该安装包可能不完整');
    }

    writeStatus(statusFile, {
      stage: 'writing',
      percent: 30,
      message: '正在调用苹果官方 createinstallmedia 写入启动 U 盘，请切勿拔出设备...'
    });

    let lastPct = 30;
    await runCommandStreaming(createMediaBin, ['--volume', volumePath, '--nointeraction'], {
      cancelFile,
      onLine: (line) => {
        // Parse Apple createinstallmedia output:
        // "Erasing disk: 0%... 10%... 20%... 30%... 100%"
        // "Copying to disk: 0%... 10%... 20%... 100%"
        // "Making disk bootable..."
        const pctMatches = line.match(/(\d+)%/g);
        if (pctMatches && pctMatches.length > 0) {
          const val = parseInt(pctMatches[pctMatches.length - 1], 10);
          if (/Erasing/i.test(line)) {
            lastPct = Math.max(lastPct, 30 + Math.round(val * 0.1));
          } else if (/Copying/i.test(line)) {
            lastPct = Math.max(lastPct, 40 + Math.round(val * 0.55));
          }
        } else if (/Making disk bootable/i.test(line)) {
          lastPct = Math.max(lastPct, 96);
        }
        writeStatus(statusFile, {
          stage: 'writing',
          percent: Math.min(98, lastPct),
          message: `苹果官方工具正在制作启动盘：${line.slice(0, 80)}`
        });
      }
    });

    writeStatus(statusFile, {
      stage: 'done',
      percent: 100,
      verification: {
        valid: true,
        type: 'Apple Official',
        detail: '已通过苹果官方 createinstallmedia 完成原生签名启动盘制作！'
      },
      message: '苹果官方启动盘制作成功！'
    });
    process.exit(0);
  } catch (err) {
    writeStatus(statusFile, {
      stage: 'error',
      message: err && err.message ? err.message : String(err)
    });
    process.exit(1);
  } finally {
    try {
      fs.rmSync(expandDir, { recursive: true, force: true });
    } catch (_) {
      // ignore cleanup errors
    }
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  findCreateInstallMedia
};
