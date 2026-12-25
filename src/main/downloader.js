const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { spawn, execFileSync } = require('child_process');
const { EventEmitter } = require('events');

const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function parseHumanSize(str) {
  if (!str) return 0;
  const m = /^([\d.]+)\s*(B|KiB|MiB|GiB|TiB|KB|MB|GB|TB)?$/i.exec(str.trim());
  if (!m) return 0;
  const val = parseFloat(m[1]);
  const unit = (m[2] || 'B').toUpperCase();
  const mul = {
    B: 1,
    KB: 1000,
    MB: 1000 ** 2,
    GB: 1000 ** 3,
    TB: 1000 ** 4,
    KIB: 1024,
    MIB: 1024 ** 2,
    GIB: 1024 ** 3,
    TIB: 1024 ** 4
  };
  return Math.round(val * (mul[unit] || 1));
}

function parseEtaSeconds(str) {
  if (!str) return 0;
  let total = 0;
  const h = /(\d+)h/.exec(str);
  const m = /(\d+)m/.exec(str);
  const s = /(\d+)s/.exec(str);
  if (h) total += parseInt(h[1], 10) * 3600;
  if (m) total += parseInt(m[1], 10) * 60;
  if (s) total += parseInt(s[1], 10);
  return total;
}

/**
 * Parses aria2c stdout progress line, e.g.:
 * [#a1b2c3 128MiB/5.0GiB(2%) CN:8 DL:4.2MiB ETA:19m42s]
 */
function parseAria2ProgressLine(line) {
  const m =
    /\[#\w+\s+([\d.]+\w+)\/([\d.]+\w+)\((\d+)%\)\s+CN:(\d+)\s+DL:([\d.]+\w+)(?:\s+ETA:([^\]]+))?\]/.exec(line);
  if (!m) return null;
  return {
    downloadedBytes: parseHumanSize(m[1]),
    totalBytes: parseHumanSize(m[2]),
    percent: parseInt(m[3], 10),
    connections: parseInt(m[4], 10),
    speedBytesPerSec: parseHumanSize(m[5]),
    etaSeconds: parseEtaSeconds(m[6] || ''),
    engine: 'aria2c'
  };
}

function resolveAria2Binary() {
  const exeName = process.platform === 'win32' ? 'aria2c.exe' : 'aria2c';
  const candidates = [];

  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'bin', exeName));
  }
  const sub = process.platform === 'win32' ? 'win' : 'mac';
  candidates.push(path.join(__dirname, '..', '..', 'resources', 'bin', sub, exeName));

  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

let cachedAria2Probe = null;

/**
 * Verifies that aria2c not only exists on disk, but can actually execute cleanly
 * on the current OS version (guards against macOS 10.13-12 dylib/minos mismatches
 * or Windows security tools blocking the binary).
 */
function probeAria2Binary(customPath) {
  if (!customPath && cachedAria2Probe) return cachedAria2Probe;
  const binPath = customPath || resolveAria2Binary();
  if (!binPath || !fs.existsSync(binPath)) {
    const res = { usable: false, path: null, reason: 'not-found' };
    if (!customPath) cachedAria2Probe = res;
    return res;
  }
  try {
    const out = execFileSync(binPath, ['--version'], {
      windowsHide: true,
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const text = String(out || '');
    const usable = /aria2\s+version/i.test(text);
    const res = usable
      ? { usable: true, path: binPath, versionLine: text.split(/\r?\n/)[0].trim() }
      : { usable: false, path: null, reason: 'unexpected-output' };
    if (!customPath) cachedAria2Probe = res;
    return res;
  } catch (err) {
    const res = { usable: false, path: null, reason: err.code || err.message || 'exec-failed' };
    if (!customPath) cachedAria2Probe = res;
    return res;
  }
}

class HighSpeedDownloader extends EventEmitter {
  constructor() {
    super();
    this.activeChild = null;
    this.aborted = false;
    this.paused = false;
    this.activeHttpReqs = new Set();
  }

  getEngineInfo() {
    const probe = probeAria2Binary();
    return {
      hasAria2: probe.usable,
      aria2Path: probe.path,
      fallbackReason: probe.usable ? '' : probe.reason,
      engineLabel: probe.usable ? '内置 aria2c 高速多线程引擎' : '内置多线程分段下载引擎'
    };
  }

  pause() {
    this.paused = true;
    this.aborted = true;
    this._stopActive();
  }

  cancel() {
    this.paused = false;
    this.aborted = true;
    this._stopActive();
  }

  _stopActive() {
    if (this.activeChild) {
      try {
        this.activeChild.kill();
      } catch (_) {
        // ignore
      }
      this.activeChild = null;
    }
    for (const req of this.activeHttpReqs) {
      try {
        req.destroy();
      } catch (_) {
        // ignore
      }
    }
    this.activeHttpReqs.clear();
  }

  async download({ url, saveDir, fileName, expectedBytes = 0, connections = 8, onProgress }) {
    this.aborted = false;
    this.paused = false;
    fs.mkdirSync(saveDir, { recursive: true });

    const outPath = path.join(saveDir, fileName);
    const probe = probeAria2Binary();
    const safeConns = Math.max(1, Math.min(16, Number(connections) || 8));

    if (probe.usable && probe.path) {
      try {
        return await this._downloadWithAria2({
          aria2Path: probe.path,
          url,
          saveDir,
          fileName,
          outPath,
          expectedBytes,
          connections: safeConns,
          onProgress
        });
      } catch (err) {
        // If aria2c failed immediately before transferring data (e.g. OS loader/dylib error),
        // transparently fall back to the built-in Node multi-range downloader!
        if (!this.aborted && !this.paused && err && err.canFallbackToBuiltin) {
          cachedAria2Probe = { usable: false, path: null, reason: err.message };
          return this._downloadWithNodeMultiRange({
            url,
            outPath,
            expectedBytes,
            connections: Math.min(safeConns, 8),
            onProgress
          });
        }
        throw err;
      }
    }

    return this._downloadWithNodeMultiRange({
      url,
      outPath,
      expectedBytes,
      connections: Math.min(safeConns, 8),
      onProgress
    });
  }

  _downloadWithAria2({ aria2Path, url, saveDir, fileName, outPath, expectedBytes, connections, onProgress }) {
    return new Promise((resolve, reject) => {
      const args = [
        '--continue=true',
        `--dir=${saveDir}`,
        `--out=${fileName}`,
        `--max-connection-per-server=${connections}`,
        `--split=${connections}`,
        '--min-split-size=2M',
        '--file-allocation=none',
        '--max-tries=0',
        '--retry-wait=3',
        '--timeout=25',
        '--connect-timeout=15',
        '--auto-file-renaming=false',
        '--allow-overwrite=true',
        '--summary-interval=1',
        '--console-log-level=warn',
        '--download-result=hide',
        `--user-agent=${DEFAULT_UA}`,
        url
      ];

      const child = spawn(aria2Path, args, {
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      this.activeChild = child;

      let stderrTail = '';
      let lastStats = {
        downloadedBytes: 0,
        totalBytes: expectedBytes,
        percent: 0,
        speedBytesPerSec: 0,
        etaSeconds: 0,
        connections,
        engine: 'aria2c'
      };

      const handleChunk = (buf) => {
        const text = buf.toString('utf8');
        for (const line of text.split(/\r?\n/)) {
          const parsed = parseAria2ProgressLine(line);
          if (parsed) {
            lastStats = parsed;
            if (typeof onProgress === 'function') onProgress(parsed);
          } else if (line.includes('ERROR') || line.includes('Exception')) {
            stderrTail = line.trim();
          }
        }
      };

      child.stdout.on('data', handleChunk);
      child.stderr.on('data', (buf) => {
        stderrTail = buf.toString('utf8').trim().slice(-400);
        handleChunk(buf);
      });

      child.on('error', (err) => {
        this.activeChild = null;
        const wrapped = new Error(`启动高速下载引擎失败: ${err.message}`);
        wrapped.canFallbackToBuiltin = true;
        reject(wrapped);
      });

      child.on('close', (code) => {
        this.activeChild = null;
        if (this.paused) {
          resolve({ status: 'paused', filePath: outPath, stats: lastStats });
          return;
        }
        if (this.aborted) {
          resolve({ status: 'cancelled', filePath: outPath, stats: lastStats });
          return;
        }
        if (code === 0 && fs.existsSync(outPath)) {
          const finalSize = fs.statSync(outPath).size;
          if (typeof onProgress === 'function') {
            onProgress({
              downloadedBytes: finalSize,
              totalBytes: finalSize,
              percent: 100,
              speedBytesPerSec: lastStats.speedBytesPerSec,
              etaSeconds: 0,
              connections,
              engine: 'aria2c'
            });
          }
          resolve({ status: 'completed', filePath: outPath, sizeBytes: finalSize });
        } else {
          const err = new Error(
            `下载中断（退出码 ${code}）${stderrTail ? `：${stderrTail}` : '，可点击“继续下载”断点续传'}`
          );
          if (
            lastStats.downloadedBytes === 0 &&
            (code === 126 ||
              code === 127 ||
              code === 134 ||
              /dyld|Library not loaded|Symbol not found|Bad CPU type|cannot execute/i.test(stderrTail))
          ) {
            err.canFallbackToBuiltin = true;
          }
          reject(err);
        }
      });
    });
  }

  /**
   * Pure Node.js fallback multi-connection HTTP range downloader with checkpoint resume.
   */
  async _downloadWithNodeMultiRange({ url, outPath, expectedBytes, connections, onProgress }) {
    const head = await this._httpHead(url);
    const totalBytes = head.contentLength || expectedBytes;
    const supportsRange = head.acceptRanges && totalBytes > 0;
    const metaPath = `${outPath}.partmeta.json`;
    const workerCount = supportsRange ? Math.max(1, Math.min(8, connections)) : 1;

    let segments = [];
    if (fs.existsSync(metaPath) && fs.existsSync(outPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (saved.url === url && saved.totalBytes === totalBytes && Array.isArray(saved.segments)) {
          segments = saved.segments;
        }
      } catch (_) {
        // reset segments
      }
    }

    if (segments.length === 0) {
      if (supportsRange) {
        const step = Math.ceil(totalBytes / workerCount);
        for (let i = 0; i < workerCount; i++) {
          const start = i * step;
          const end = Math.min(totalBytes - 1, start + step - 1);
          if (start <= end) {
            segments.push({ start, end, current: start });
          }
        }
      } else {
        segments.push({ start: 0, end: totalBytes > 0 ? totalBytes - 1 : -1, current: 0 });
      }
    }

    const fd = fs.openSync(outPath, fs.existsSync(outPath) ? 'r+' : 'w+');
    let lastBytes = segments.reduce((acc, s) => acc + (s.current - s.start), 0);
    let lastTime = Date.now();

    const saveMeta = () => {
      try {
        fs.writeFileSync(metaPath, JSON.stringify({ url, totalBytes, segments }), 'utf8');
      } catch (_) {
        // ignore
      }
    };

    const timer = setInterval(() => {
      const now = Date.now();
      const downloaded = segments.reduce((acc, s) => acc + (s.current - s.start), 0);
      const dt = Math.max((now - lastTime) / 1000, 0.2);
      const speed = Math.max(0, (downloaded - lastBytes) / dt);
      lastBytes = downloaded;
      lastTime = now;
      saveMeta();
      if (typeof onProgress === 'function') {
        const remaining = Math.max(totalBytes - downloaded, 0);
        onProgress({
          downloadedBytes: downloaded,
          totalBytes,
          percent: totalBytes > 0 ? Math.min(100, Math.round((downloaded / totalBytes) * 100)) : 0,
          speedBytesPerSec: speed,
          etaSeconds: speed > 0 ? Math.round(remaining / speed) : 0,
          connections: segments.filter((s) => s.end < 0 || s.current <= s.end).length,
          engine: 'builtin-multi'
        });
      }
    }, 1000);

    const runSegment = async (seg) => {
      while (!this.aborted && (seg.end < 0 || seg.current <= seg.end)) {
        try {
          await this._downloadRangeChunk(url, seg, fd, supportsRange);
          if (seg.end < 0) break;
        } catch (err) {
          if (this.aborted) break;
          await new Promise((r) => setTimeout(r, 2000));
        }
      }
    };

    try {
      await Promise.all(segments.map((s) => runSegment(s)));
      saveMeta();
    } finally {
      clearInterval(timer);
      try {
        fs.closeSync(fd);
      } catch (_) {
        // ignore
      }
    }

    if (this.paused) {
      return { status: 'paused', filePath: outPath };
    }
    if (this.aborted) {
      return { status: 'cancelled', filePath: outPath };
    }
    if (fs.existsSync(metaPath)) {
      fs.unlinkSync(metaPath);
    }
    const finalSize = fs.statSync(outPath).size;
    if (typeof onProgress === 'function') {
      onProgress({
        downloadedBytes: finalSize,
        totalBytes: finalSize,
        percent: 100,
        speedBytesPerSec: 0,
        etaSeconds: 0,
        connections: 0,
        engine: 'builtin-multi'
      });
    }
    return { status: 'completed', filePath: outPath, sizeBytes: finalSize };
  }

  _httpHead(url) {
    return new Promise((resolve, reject) => {
      const lib = url.startsWith('https://') ? https : http;
      const req = lib.request(
        url,
        { method: 'HEAD', headers: { 'User-Agent': DEFAULT_UA }, timeout: 15000 },
        (res) => {
          res.resume();
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            this._httpHead(res.headers.location).then(resolve, reject);
            return;
          }
          resolve({
            contentLength: Number(res.headers['content-length'] || 0),
            acceptRanges: String(res.headers['accept-ranges'] || '').toLowerCase() === 'bytes'
          });
        }
      );
      req.on('error', reject);
      req.on('timeout', () => req.destroy(new Error('HEAD 超时')));
      req.end();
    });
  }

  _downloadRangeChunk(url, seg, fd, supportsRange) {
    return new Promise((resolve, reject) => {
      const lib = url.startsWith('https://') ? https : http;
      const headers = { 'User-Agent': DEFAULT_UA };
      if (supportsRange && seg.end >= 0) {
        headers.Range = `bytes=${seg.current}-${seg.end}`;
      }
      const req = lib.get(url, { headers, timeout: 25000 }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          this.activeHttpReqs.delete(req);
          this._downloadRangeChunk(res.headers.location, seg, fd, supportsRange).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200 && res.statusCode !== 206) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        res.on('data', (chunk) => {
          if (this.aborted) {
            req.destroy();
            return;
          }
          fs.writeSync(fd, chunk, 0, chunk.length, seg.current);
          seg.current += chunk.length;
        });
        res.on('end', () => {
          this.activeHttpReqs.delete(req);
          resolve();
        });
        res.on('error', (err) => {
          this.activeHttpReqs.delete(req);
          reject(err);
        });
      });
      this.activeHttpReqs.add(req);
      req.on('timeout', () => {
        this.activeHttpReqs.delete(req);
        req.destroy(new Error('分段下载超时'));
      });
      req.on('error', (err) => {
        this.activeHttpReqs.delete(req);
        reject(err);
      });
    });
  }
}

module.exports = {
  HighSpeedDownloader,
  parseAria2ProgressLine,
  parseHumanSize,
  parseEtaSeconds,
  resolveAria2Binary,
  probeAria2Binary
};
