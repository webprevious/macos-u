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

/**
 * Lightweight real-throughput probe for a single mirror URL.
 * Fetches up to 256 KiB (via Range header, following redirects) within timeoutMs.
 */
function probeMirrorSpeed(mirror, { timeoutMs = 4500, sampleBytes = 256 * 1024, maxRedirects = 5 } = {}) {
  return new Promise((resolve) => {
    const startTs = Date.now();
    let settled = false;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      resolve({
        id: mirror.id,
        label: mirror.label,
        url: mirror.url,
        fileName: mirror.fileName,
        kind: mirror.kind || 'usb-dmg',
        platform: mirror.platform || 'all',
        sizeBytes: mirror.sizeBytes || 0,
        ...payload
      });
    };

    const doRequest = (targetUrl, depth) => {
      if (depth > maxRedirects) {
        finish({ ok: false, latencyMs: Date.now() - startTs, speedBytesPerSec: 0, error: '重定向次数过多' });
        return;
      }
      let lib;
      try {
        lib = targetUrl.startsWith('https://') ? https : http;
      } catch (_) {
        finish({ ok: false, latencyMs: 0, speedBytesPerSec: 0, error: '无效地址' });
        return;
      }

      const req = lib.get(
        targetUrl,
        {
          agent: false,
          headers: {
            'User-Agent': DEFAULT_UA,
            Range: `bytes=0-${sampleBytes - 1}`
          },
          timeout: timeoutMs
        },
        (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            let nextUrl = res.headers.location;
            if (nextUrl.startsWith('/')) {
              const u = new URL(targetUrl);
              nextUrl = `${u.protocol}//${u.host}${nextUrl}`;
            }
            doRequest(nextUrl, depth + 1);
            return;
          }
          if (res.statusCode !== 200 && res.statusCode !== 206) {
            res.resume();
            finish({
              ok: false,
              statusCode: res.statusCode,
              latencyMs: Date.now() - startTs,
              speedBytesPerSec: 0,
              error: `HTTP ${res.statusCode}`
            });
            return;
          }

          const ttfbMs = Date.now() - startTs;
          const dataStart = Date.now();
          let received = 0;

          let detectedTotal = mirror.sizeBytes || 0;
          const cr = String(res.headers['content-range'] || '');
          const crMatch = /\/(\d+)$/.exec(cr);
          if (crMatch) detectedTotal = Number(crMatch[1]) || detectedTotal;
          else if (res.statusCode === 200 && res.headers['content-length']) {
            detectedTotal = Number(res.headers['content-length']) || detectedTotal;
          }

          const doneRead = () => {
            const dlSec = Math.max((Date.now() - dataStart) / 1000, 0.05);
            const speed = Math.round(received / dlSec);
            finish({
              ok: received > 0,
              statusCode: res.statusCode,
              supportsRange: res.statusCode === 206 || String(res.headers['accept-ranges'] || '').toLowerCase() === 'bytes',
              sizeBytes: detectedTotal,
              latencyMs: ttfbMs,
              sampleReceived: received,
              speedBytesPerSec: speed,
              error: received > 0 ? '' : '未收到数据'
            });
          };

          res.on('data', (chunk) => {
            received += chunk.length;
            if (received >= sampleBytes) {
              req.destroy();
              doneRead();
            }
          });
          res.on('end', doneRead);
          res.on('error', (err) => {
            if (received >= 16 * 1024) doneRead();
            else finish({ ok: false, latencyMs: Date.now() - startTs, speedBytesPerSec: 0, error: err.message });
          });
        }
      );

      req.on('timeout', () => {
        req.destroy();
        finish({ ok: false, latencyMs: Date.now() - startTs, speedBytesPerSec: 0, error: '连接超时' });
      });
      req.on('error', (err) => {
        finish({ ok: false, latencyMs: Date.now() - startTs, speedBytesPerSec: 0, error: err.message });
      });
    };

    doRequest(mirror.url, 0);
  });
}

/**
 * Concurrently benchmarks all compatible mirrors and returns them ranked with domestic/official priority.
 */
async function benchmarkMirrors(mirrors, options = {}) {
  const list = (mirrors || []).filter((m) => m && m.url && (m.platform === 'all' || !m.platform || m.platform === process.platform));
  if (list.length === 0) return [];
  const results = await Promise.all(list.map((m) => probeMirrorSpeed(m, options)));
  results.sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1;
    const tierOf = (m) => {
      if (m.kind === 'apple-pkg' || m.id === 'apple-official-cdn') return 3;
      if (m.id === 'archive-org' || /archive\.org/i.test(m.url)) return 1;
      return 2;
    };
    const tierA = tierOf(a);
    const tierB = tierOf(b);
    if (tierA !== tierB) {
      const high = tierA > tierB ? a : b;
      const low = tierA > tierB ? b : a;
      const lowClearlyFaster = low.speedBytesPerSec >= 2 * 1024 * 1024 && low.speedBytesPerSec >= high.speedBytesPerSec * 3;
      if (!lowClearlyFaster) {
        return tierB - tierA;
      }
    }
    if (b.speedBytesPerSec !== a.speedBytesPerSec) return b.speedBytesPerSec - a.speedBytesPerSec;
    return (a.latencyMs || 99999) - (b.latencyMs || 99999);
  });
  return results;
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
      engineLabel: '内置破限速高并发引擎（默认512线程）'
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

  /**
   * Smart multi-mirror download with optional automatic speed test & automatic failover.
   */
  async downloadWithMirrors({
    mirrors,
    preferredMirrorId = 'auto',
    autoSpeedTest = true,
    saveDir,
    connections = 128,
    onProgress,
    onMirrorEvent
  }) {
    this.aborted = false;
    this.paused = false;

    const compatible = (mirrors || []).filter(
      (m) => m && m.url && (!m.platform || m.platform === 'all' || m.platform === process.platform)
    );
    if (compatible.length === 0) {
      throw new Error('没有适用于当前系统的可用镜像下载地址');
    }

    let ordered = [...compatible];

    if (preferredMirrorId && preferredMirrorId !== 'auto') {
      const idx = ordered.findIndex((m) => m.id === preferredMirrorId);
      if (idx > 0) {
        const [picked] = ordered.splice(idx, 1);
        ordered.unshift(picked);
      }
    } else if (autoSpeedTest && ordered.length > 1) {
      const partialExisting = ordered.find((m) => {
        const fp = path.join(saveDir, m.fileName);
        return fs.existsSync(fp) && (fs.existsSync(`${fp}.partmeta.json`) || fs.existsSync(`${fp}.aria2`));
      });

      if (typeof onMirrorEvent === 'function') {
        onMirrorEvent({ type: 'probing', message: `正在对 ${ordered.length} 条下载线路自动测速择优（约 3 秒）...` });
      }
      const ranked = await benchmarkMirrors(ordered, { timeoutMs: 4000 });
      if (this.aborted || this.paused) {
        return { status: this.paused ? 'paused' : 'cancelled' };
      }

      const healthy = ranked.filter((r) => r.ok);
      if (healthy.length > 0) {
        const dead = ranked.filter((r) => !r.ok);
        ordered = [...healthy, ...dead];
        if (partialExisting) {
          const match = healthy.find((h) => h.id === partialExisting.id);
          if (match && match.speedBytesPerSec >= healthy[0].speedBytesPerSec * 0.5) {
            ordered = [match, ...ordered.filter((x) => x.id !== match.id)];
          }
        }
        if (typeof onMirrorEvent === 'function') {
          onMirrorEvent({
            type: 'selected',
            mirror: ordered[0],
            ranked,
            message: `测速完成，已自动选用最快线路：${ordered[0].label}`
          });
        }
      }
    }

    let lastErr = null;
    for (let i = 0; i < ordered.length; i++) {
      const mirror = ordered[i];
      if (this.aborted || this.paused) {
        return { status: this.paused ? 'paused' : 'cancelled' };
      }

      if (typeof onMirrorEvent === 'function') {
        onMirrorEvent({
          type: 'active',
          mirror,
          attempt: i + 1,
          totalMirrors: ordered.length,
          message:
            i === 0
              ? `当前线路：${mirror.label}`
              : `上一条线路不稳定，已自动切换至备用线路：${mirror.label}`
        });
      }

      try {
        const res = await this.download({
          url: mirror.url,
          saveDir,
          fileName: mirror.fileName,
          expectedBytes: mirror.sizeBytes || 0,
          connections,
          mirrorLabel: mirror.label,
          onProgress
        });
        return {
          ...res,
          mirror
        };
      } catch (err) {
        lastErr = err;
        if (this.aborted || this.paused) {
          return { status: this.paused ? 'paused' : 'cancelled', mirror };
        }
        if (i + 1 < ordered.length && typeof onMirrorEvent === 'function') {
          onMirrorEvent({
            type: 'failover',
            failedMirror: mirror,
            nextMirror: ordered[i + 1],
            reason: err.message,
            message: `线路「${mirror.label}」连接中断，正在自动切换至「${ordered[i + 1].label}」...`
          });
        }
      }
    }

    throw lastErr || new Error('所有下载线路均失败，请检查网络后重试');
  }

  async download({
    url,
    saveDir,
    fileName,
    expectedBytes = 0,
    connections = 128,
    mirrorLabel = '',
    forceAria2 = false,
    onProgress
  }) {
    this.aborted = false;
    this.paused = false;
    fs.mkdirSync(saveDir, { recursive: true });

    const outPath = path.join(saveDir, fileName);
    const probe = probeAria2Binary();
    const safeConns = Math.max(1, Math.min(768, Number(connections) || 512));

    let emaSpeed = 0;
    const smoothProgress = (p) => {
      if (typeof onProgress !== 'function') return;
      const rawSpeed = p.speedBytesPerSec || 0;
      if (rawSpeed > 0) {
        emaSpeed = emaSpeed > 0 ? Math.round(emaSpeed * 0.6 + rawSpeed * 0.4) : rawSpeed;
      } else {
        emaSpeed = Math.round(emaSpeed * 0.5);
      }
      const remaining = Math.max((p.totalBytes || expectedBytes) - (p.downloadedBytes || 0), 0);
      const smoothEta = emaSpeed > 0 ? Math.round(remaining / emaSpeed) : p.etaSeconds || 0;
      onProgress({
        ...p,
        speedBytesPerSec: emaSpeed,
        rawSpeedBytesPerSec: rawSpeed,
        etaSeconds: smoothEta,
        mirrorLabel
      });
    };

    // Official aria2c is hard-capped at 16 connections per server at compile time.
    // For high-concurrency downloads (>16 threads, breaking per-connection throttling like d1.801000.xyz),
    // use our built-in dynamic work-stealing Ultra Multi-Range Engine (supports up to 192 threads)!
    if (safeConns > 16 && !forceAria2) {
      if (fs.existsSync(`${outPath}.aria2`)) {
        // Switching from old 8-thread aria2c to Ultra engine: clear legacy .aria2 file cleanly
        try {
          fs.unlinkSync(`${outPath}.aria2`);
          if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
        } catch (_) {
          // ignore
        }
      }
      return this._downloadWithNodeMultiRange({
        url,
        outPath,
        expectedBytes,
        connections: safeConns,
        onProgress: smoothProgress
      });
    }

    if (probe.usable && probe.path) {
      try {
        return await this._downloadWithAria2({
          aria2Path: probe.path,
          url,
          saveDir,
          fileName,
          outPath,
          expectedBytes,
          connections: Math.min(safeConns, 16),
          onProgress: smoothProgress
        });
      } catch (err) {
        if (!this.aborted && !this.paused && err && err.canFallbackToBuiltin) {
          cachedAria2Probe = { usable: false, path: null, reason: err.message };
          return this._downloadWithNodeMultiRange({
            url,
            outPath,
            expectedBytes,
            connections: safeConns,
            onProgress: smoothProgress
          });
        }
        throw err;
      }
    }

    return this._downloadWithNodeMultiRange({
      url,
      outPath,
      expectedBytes,
      connections: safeConns,
      onProgress: smoothProgress
    });
  }

  _downloadWithAria2({ aria2Path, url, saveDir, fileName, outPath, expectedBytes, connections, onProgress }) {
    return new Promise((resolve, reject) => {
      const splitCount = Math.min(16, Math.max(connections, 12));
      const args = [
        '--continue=true',
        `--dir=${saveDir}`,
        `--out=${fileName}`,
        `--max-connection-per-server=${connections}`,
        `--split=${splitCount}`,
        '--min-split-size=1M',
        '--stream-piece-selector=geom',
        '--disk-cache=64M',
        '--file-allocation=none',
        '--max-tries=5',
        '--retry-wait=2',
        '--timeout=25',
        '--connect-timeout=15',
        '--disable-ipv6=true',
        '--async-dns=false',
        '--enable-http-keep-alive=true',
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
   * High-Concurrency Dynamic Work-Stealing Multi-Range Engine (supports up to 192 threads).
   * - Splits file into 4 MiB sequential pieces (or 64 KiB for tiny test files)
   * - Smart adaptive concurrency ramp-up: starts at min(16, target) and ramps up smoothly when
   *   per-connection speed is throttled (< 400 KB/s), backing off automatically on HTTP 429/503!
   * - Buffers 256 KiB per worker in RAM before flushing to disk (keeps CPU & HDD load super low)
   * - Per-socket 15s stall watchdog automatically replaces dead/stalled sockets
   * - Exact piece-level checkpointing to `<outPath>.partmeta.json` for 100% safe breakpoint resume
   */
  async _downloadWithNodeMultiRange({ url, outPath, expectedBytes, connections, onProgress }) {
    const head = await this._httpHead(url);
    const finalUrl = head.finalUrl || url;
    const totalBytes = head.contentLength || expectedBytes;
    const supportsRange = head.acceptRanges && totalBytes > 0;
    const metaPath = `${outPath}.partmeta.json`;
    const maxWorkers = supportsRange ? Math.max(1, Math.min(768, Number(connections) || 512)) : 1;

    // Choose sensible piece size: 4 MiB for large DMG files so 512-768 workers spread cleanly across 5-20 GB
    const pieceSize = totalBytes >= 64 * 1024 * 1024 ? 4 * 1024 * 1024 : Math.max(32 * 1024, Math.ceil(totalBytes / Math.max(maxWorkers, 4)));

    let pieces = []; // each: { start, end, current, done }
    if (fs.existsSync(metaPath) && fs.existsSync(outPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        if (saved.url === url && saved.totalBytes === totalBytes && Array.isArray(saved.pieces) && saved.pieces.length > 0) {
          pieces = saved.pieces.map((p) => ({
            start: p.start,
            end: p.end,
            current: p.current,
            done: Boolean(p.done || p.current > p.end),
            inFlight: false
          }));
        }
      } catch (_) {
        pieces = [];
      }
    }

    if (pieces.length === 0) {
      if (supportsRange) {
        for (let start = 0; start < totalBytes; start += pieceSize) {
          const end = Math.min(totalBytes - 1, start + pieceSize - 1);
          pieces.push({ start, end, current: start, done: false, inFlight: false });
        }
      } else {
        pieces.push({ start: 0, end: totalBytes > 0 ? totalBytes - 1 : -1, current: 0, done: false, inFlight: false });
      }
    }

    const fd = fs.openSync(outPath, fs.existsSync(outPath) ? 'r+' : 'w+');
    let downloadedTotal = pieces.reduce((acc, p) => acc + Math.max(0, p.current - p.start), 0);
    let lastBytes = downloadedTotal;
    let lastTime = Date.now();
    let activeWorkers = 0;
    let desiredWorkers = supportsRange ? Math.min(maxWorkers, Math.max(16, Math.min(64, pieces.length))) : 1;
    let consecutiveHardErrors = 0;
    let rateLimitedHits = 0;
    let fatalError = null;

    const saveMeta = () => {
      try {
        const compact = pieces.map((p) => ({
          start: p.start,
          end: p.end,
          current: p.current,
          done: p.done ? 1 : 0
        }));
        fs.writeFileSync(metaPath, JSON.stringify({ url, totalBytes, pieces: compact }), 'utf8');
      } catch (_) {
        // ignore
      }
    };

    const pickNextPiece = () => {
      for (let i = 0; i < pieces.length; i++) {
        const p = pieces[i];
        if (!p.done && !p.inFlight) {
          p.inFlight = true;
          return p;
        }
      }
      return null;
    };

    const hasRemainingWork = () => pieces.some((p) => !p.done);

    const writeBufferedAt = (buf, len, pos) => {
      let written = 0;
      while (written < len) {
        const n = fs.writeSync(fd, buf, written, len - written, pos + written);
        if (n <= 0) throw new Error('写入本地镜像文件失败（磁盘空间可能已满）');
        written += n;
      }
    };

    const downloadOnePiece = (piece) => {
      return new Promise((resolve, reject) => {
        const targetUrl = finalUrl;
        const lib = targetUrl.startsWith('https://') ? https : http;
        const headers = { 'User-Agent': DEFAULT_UA };
        if (supportsRange && piece.end >= 0) {
          headers.Range = `bytes=${piece.current}-${piece.end}`;
        }

        const WRITE_BUF_SIZE = 128 * 1024;
        const writeBuf = Buffer.allocUnsafe(WRITE_BUF_SIZE);
        let writeBufUsed = 0;
        let writeBufPos = piece.current;
        let lastDataTs = Date.now();
        let settled = false;

        const flushPieceBuf = () => {
          if (writeBufUsed > 0) {
            writeBufferedAt(writeBuf, writeBufUsed, writeBufPos);
            piece.current = writeBufPos + writeBufUsed;
            writeBufPos = piece.current;
            writeBufUsed = 0;
          }
        };

        const finish = (err) => {
          if (settled) return;
          settled = true;
          clearInterval(watchdog);
          try {
            flushPieceBuf();
          } catch (flushErr) {
            err = err || flushErr;
          }
          if (err) reject(err);
          else resolve();
        };

        let reqRef = null;
        const watchdog = setInterval(() => {
          if (this.aborted) {
            if (reqRef) {
              try {
                reqRef.destroy();
              } catch (_) {}
            }
            finish(new Error('ABORTED'));
            return;
          }
          if (Date.now() - lastDataTs > 15000) {
            if (reqRef) {
              try {
                reqRef.destroy();
              } catch (_) {}
            }
            finish(new Error('STALL_TIMEOUT'));
          }
        }, 3000);

        const req = lib.get(targetUrl, { agent: false, headers, timeout: 15000 }, (res) => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            res.resume();
            this.activeHttpReqs.delete(req);
            // Redirect handled on next retry with updated URL
            finish(new Error(`REDIRECT:${res.headers.location}`));
            return;
          }
          if (res.statusCode === 429 || res.statusCode === 503) {
            res.resume();
            this.activeHttpReqs.delete(req);
            rateLimitedHits++;
            const e = new Error(`HTTP ${res.statusCode}`);
            e.statusCode = res.statusCode;
            finish(e);
            return;
          }
          if (res.statusCode !== 200 && res.statusCode !== 206) {
            res.resume();
            this.activeHttpReqs.delete(req);
            const e = new Error(`HTTP ${res.statusCode}`);
            e.statusCode = res.statusCode;
            finish(e);
            return;
          }

          consecutiveHardErrors = 0;
          res.on('data', (chunk) => {
            if (this.aborted) {
              req.destroy();
              return;
            }
            lastDataTs = Date.now();
            let off = 0;
            while (off < chunk.length) {
              const space = WRITE_BUF_SIZE - writeBufUsed;
              const take = Math.min(space, chunk.length - off);
              chunk.copy(writeBuf, writeBufUsed, off, off + take);
              writeBufUsed += take;
              off += take;
              downloadedTotal += take;
              if (writeBufUsed === WRITE_BUF_SIZE) {
                try {
                  flushPieceBuf();
                } catch (diskErr) {
                  req.destroy();
                  finish(diskErr);
                  return;
                }
              }
            }
          });

          res.on('end', () => {
            this.activeHttpReqs.delete(req);
            try {
              flushPieceBuf();
              if (!supportsRange || piece.end < 0 || piece.current > piece.end) {
                piece.done = true;
              }
              finish(null);
            } catch (err) {
              finish(err);
            }
          });

          res.on('error', (err) => {
            this.activeHttpReqs.delete(req);
            finish(err);
          });
        });

        reqRef = req;
        this.activeHttpReqs.add(req);
        req.on('timeout', () => {
          this.activeHttpReqs.delete(req);
          req.destroy();
          finish(new Error('CONNECT_TIMEOUT'));
        });
        req.on('error', (err) => {
          this.activeHttpReqs.delete(req);
          finish(err);
        });
      });
    };

    const workerLoop = async (workerId) => {
      activeWorkers++;
      try {
        while (!this.aborted && !fatalError && workerId < desiredWorkers) {
          const piece = pickNextPiece();
          if (!piece) break;
          try {
            await downloadOnePiece(piece);
          } catch (err) {
            if (this.aborted) break;
            if (err && (err.statusCode === 404 || err.statusCode === 403 || err.statusCode === 410)) {
              fatalError = err;
              break;
            }
            consecutiveHardErrors++;
            if (consecutiveHardErrors >= Math.max(24, maxWorkers * 2)) {
              fatalError = err;
              break;
            }
            await new Promise((r) => setTimeout(r, 800));
          } finally {
            piece.inFlight = false;
          }
        }
      } finally {
        activeWorkers--;
      }
    };

    const spawnedPromises = [];
    let nextWorkerId = 0;
    const ensureWorkers = () => {
      while (nextWorkerId < desiredWorkers && hasRemainingWork() && !this.aborted && !fatalError) {
        const wid = nextWorkerId++;
        spawnedPromises.push(workerLoop(wid));
      }
    };

    ensureWorkers();

    let ticks = 0;
    const timer = setInterval(() => {
      ticks++;
      const now = Date.now();
      const dt = Math.max((now - lastTime) / 1000, 0.2);
      const deltaBytes = Math.max(0, downloadedTotal - lastBytes);
      const speed = deltaBytes / dt;
      lastBytes = downloadedTotal;
      lastTime = now;

      // Fast adaptive concurrency ramp-up / backoff every 1 second until full line speed!
      if (supportsRange && !this.aborted && !fatalError) {
        if (rateLimitedHits >= 8) {
          desiredWorkers = Math.max(32, Math.floor(desiredWorkers * 0.8));
          rateLimitedHits = 0;
        } else if (desiredWorkers < maxWorkers && hasRemainingWork()) {
          const perConnSpeed = activeWorkers > 0 ? speed / activeWorkers : 0;
          // If each connection is throttled (< 400 KB/s) and total speed < 60 MB/s, ramp up aggressively!
          if (perConnSpeed < 400 * 1024 && speed < 60 * 1024 * 1024) {
            const step = 128;
            desiredWorkers = Math.min(maxWorkers, desiredWorkers + step);
            ensureWorkers();
          }
        }
      }

      if (ticks % 2 === 0) saveMeta();

      if (typeof onProgress === 'function') {
        const remaining = Math.max(totalBytes - downloadedTotal, 0);
        onProgress({
          downloadedBytes: downloadedTotal,
          totalBytes,
          percent: totalBytes > 0 ? Math.min(99, Math.round((downloadedTotal / totalBytes) * 100)) : 0,
          speedBytesPerSec: speed,
          etaSeconds: speed > 0 ? Math.round(remaining / speed) : 0,
          connections: activeWorkers,
          engine: 'ultra-multi'
        });
      }
    }, 1000);

    try {
      // Wait until all spawned workers complete (and re-check in case ramp-up added more promises)
      let idx = 0;
      while (idx < spawnedPromises.length) {
        const batch = spawnedPromises.slice(idx);
        idx = spawnedPromises.length;
        await Promise.all(batch);
      }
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
    if (fatalError || hasRemainingWork()) {
      throw fatalError || new Error('部分数据分片下载未完成，可点击重试自动断点续传');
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
        engine: 'ultra-multi'
      });
    }
    return { status: 'completed', filePath: outPath, sizeBytes: finalSize };
  }

  _httpHead(url, depth = 0) {
    return new Promise((resolve, reject) => {
      if (depth > 6) {
        reject(new Error('重定向次数过多'));
        return;
      }
      const lib = url.startsWith('https://') ? https : http;
      const req = lib.request(
        url,
        { method: 'HEAD', agent: false, headers: { 'User-Agent': DEFAULT_UA }, timeout: 15000 },
        (res) => {
          res.resume();
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            let nextUrl = res.headers.location;
            if (nextUrl.startsWith('/')) {
              const u = new URL(url);
              nextUrl = `${u.protocol}//${u.host}${nextUrl}`;
            }
            this._httpHead(nextUrl, depth + 1).then(resolve, reject);
            return;
          }
          if (res.statusCode >= 400) {
            const err = new Error(`HTTP ${res.statusCode}`);
            err.statusCode = res.statusCode;
            reject(err);
            return;
          }
          resolve({
            finalUrl: url,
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
}

module.exports = {
  HighSpeedDownloader,
  parseAria2ProgressLine,
  parseHumanSize,
  parseEtaSeconds,
  resolveAria2Binary,
  probeAria2Binary,
  probeMirrorSpeed,
  benchmarkMirrors
};
