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
 * Fetches up to 256 KiB (via Range header, following redirects) within timeoutMs
 * and computes real TTFB latency + measured throughput in bytes/sec.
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

          // Parse total size from Content-Range or Content-Length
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
 * Concurrently benchmarks all compatible mirrors and returns them ranked fastest-first.
 */
async function benchmarkMirrors(mirrors, options = {}) {
  const list = (mirrors || []).filter((m) => m && m.url && (m.platform === 'all' || !m.platform || m.platform === process.platform));
  if (list.length === 0) return [];
  const results = await Promise.all(list.map((m) => probeMirrorSpeed(m, options)));
  results.sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1;
    // Priority tiers: Apple Official CDN (macOS) > Domestic Primary > International Backup (Archive.org)
    // Only let an international backup beat a healthy domestic primary if it is genuinely fast (> 2 MB/s and >= 3x faster).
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
      engineLabel: probe.usable ? '内置 aria2c 多线程稳速引擎' : '内置多线程分段稳速引擎'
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
    connections = 8,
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
      // Check if any mirror already has a partial resumable download on disk; prefer continuing it unless dead
      const partialExisting = ordered.find((m) => {
        const fp = path.join(saveDir, m.fileName);
        return fs.existsSync(fp) && (fs.existsSync(`${fp}.aria2`) || fs.existsSync(`${fp}.partmeta.json`));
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
        // Keep healthy mirrors ranked fastest-first, followed by any slower/timed-out mirrors as last resort
        const dead = ranked.filter((r) => !r.ok);
        ordered = [...healthy, ...dead];
        // If user had an unfinished breakpoint file on a healthy mirror whose speed is decent, keep resuming it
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
        // Continue to next mirror on network error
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

  async download({ url, saveDir, fileName, expectedBytes = 0, connections = 8, mirrorLabel = '', onProgress }) {
    this.aborted = false;
    this.paused = false;
    fs.mkdirSync(saveDir, { recursive: true });

    const outPath = path.join(saveDir, fileName);
    const probe = probeAria2Binary();
    const safeConns = Math.max(1, Math.min(16, Number(connections) || 8));

    // Smooth speed/ETA with EMA so UI doesn't jump wildly when server fluctuates
    let emaSpeed = 0;
    const smoothProgress = (p) => {
      if (typeof onProgress !== 'function') return;
      const rawSpeed = p.speedBytesPerSec || 0;
      if (rawSpeed > 0) {
        emaSpeed = emaSpeed > 0 ? Math.round(emaSpeed * 0.65 + rawSpeed * 0.35) : rawSpeed;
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
          onProgress: smoothProgress
        });
      } catch (err) {
        if (!this.aborted && !this.paused && err && err.canFallbackToBuiltin) {
          cachedAria2Probe = { usable: false, path: null, reason: err.message };
          return this._downloadWithNodeMultiRange({
            url,
            outPath,
            expectedBytes,
            connections: Math.min(safeConns, 8),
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
      connections: Math.min(safeConns, 8),
      onProgress: smoothProgress
    });
  }

  _downloadWithAria2({ aria2Path, url, saveDir, fileName, outPath, expectedBytes, connections, onProgress }) {
    return new Promise((resolve, reject) => {
      // Stability & anti-stall optimizations:
      // - disk-cache=64M prevents mechanical HDD flush stalls (eliminates sawtooth speed drops)
      // - lowest-speed-limit=25K kills dead-slow/throttled TCP sockets and reopens fast ones
      // - disable-ipv6=true & async-dns=false eliminate home-router IPv6/DNS stalls
      // - min-split-size=1M & stream-piece-selector=geom smooth out multi-thread tail latency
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
      let failures = 0;
      while (!this.aborted && (seg.end < 0 || seg.current <= seg.end)) {
        try {
          await this._downloadRangeChunk(url, seg, fd, supportsRange);
          if (seg.end < 0) break;
        } catch (err) {
          if (this.aborted) break;
          failures++;
          if (failures >= 6) throw err;
          await new Promise((r) => setTimeout(r, 1500 * failures));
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
      const req = lib.get(url, { headers, timeout: 20000 }, (res) => {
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
  probeAria2Binary,
  probeMirrorSpeed,
  benchmarkMirrors
};
