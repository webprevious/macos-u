/**
 * Silent Background Auto-Updater with Dual Sources:
 *   1. Primary: Tencent CNB (https://cnb.cool/xiaoguo2015/macos-usb-download) — fast in China
 *   2. Fallback: GitHub Releases (https://github.com/webprevious/macos-u) — automatic failover if CNB is slow or unavailable
 *
 * Behavior:
 * 1. On startup, silently checks CNB latest release (with GitHub fallback/notes merge).
 * 2. Probes CNB speed; uses CNB by default if healthy & >= 200 KB/s; if CNB is slow or fails,
 *    compares with GitHub and automatically switches to whichever is faster, with runtime failover.
 * 3. Silently downloads in background using an isolated downloader instance.
 * 4. Once completely downloaded and verified, emits "ready" so the topbar shows "🚀 升级到 vX.Y.Z".
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { HighSpeedDownloader, probeMirrorSpeed } = require('./downloader');

const DEFAULT_CNB_REPO = 'xiaoguo2015/macos-usb-download';
const DEFAULT_GITHUB_REPO = 'webprevious/macos-u';
const CNB_SLOW_THRESHOLD_BPS = 200 * 1024; // 200 KB/s: below this, compare against GitHub and pick faster

function normalizeVersion(v) {
  return String(v || '')
    .trim()
    .replace(/^v/i, '')
    .split('-')[0];
}

function compareVersions(a, b) {
  const pa = normalizeVersion(a)
    .split('.')
    .map((x) => parseInt(x, 10) || 0);
  const pb = normalizeVersion(b)
    .split('.')
    .map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Deterministic installer filename for a version + OS/arch.
 */
function buildExpectedAssetName(version, platform = process.platform, arch = process.arch) {
  const ver = normalizeVersion(version);
  if (platform === 'win32') {
    return `XiaoGuo-MacUSB-${ver}-Win7-11-Setup.exe`;
  }
  if (platform === 'darwin') {
    const archTag = arch === 'arm64' ? 'arm64' : 'x64';
    return `XiaoGuo-MacUSB-${ver}-macOS-${archTag}.dmg`;
  }
  return null;
}

/**
 * Selects the matching installer asset from a GitHub Release's assets array.
 */
function selectReleaseAsset(assets, platform = process.platform, arch = process.arch) {
  const list = Array.isArray(assets) ? assets : [];
  if (platform === 'win32') {
    return (
      list.find((a) => /setup\.exe$/i.test(a.name)) ||
      list.find((a) => /安装版\.exe$/i.test(a.name)) ||
      list.find((a) => /\.exe$/i.test(a.name) && !/portable|绿色/i.test(a.name)) ||
      list.find((a) => /\.exe$/i.test(a.name)) ||
      null
    );
  }
  if (platform === 'darwin') {
    const archTag = arch === 'arm64' ? 'arm64' : 'x64';
    return (
      list.find((a) => new RegExp(`${archTag}\\.dmg$`, 'i').test(a.name)) ||
      list.find((a) => /universal\.dmg$/i.test(a.name)) ||
      list.find((a) => /\.dmg$/i.test(a.name)) ||
      null
    );
  }
  return null;
}

function buildCnbDownloadUrl(tag, assetName, cnbRepo = DEFAULT_CNB_REPO) {
  return `https://cnb.cool/${cnbRepo}/-/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
}

function buildGithubDownloadUrl(tag, assetName, githubRepo = DEFAULT_GITHUB_REPO) {
  return `https://github.com/${githubRepo}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(assetName)}`;
}

/**
 * Extracts latest tag name from CNB's 307 redirect:
 *   HEAD https://cnb.cool/<repo>/-/releases/latest
 *   Location: /<repo>/-/releases/tag/v1.2.2
 */
function fetchLatestFromCnb(cnbRepo = DEFAULT_CNB_REPO, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const url = `https://cnb.cool/${cnbRepo}/-/releases/latest`;
    const req = https.request(
      url,
      {
        method: 'HEAD',
        headers: { 'User-Agent': 'XiaoGuoMacUSB-Updater/1.2' },
        timeout: timeoutMs
      },
      (res) => {
        res.resume();
        const loc = String(res.headers.location || '');
        const m = /\/releases\/tag\/([^/?#\s]+)/i.exec(loc);
        if (m && m[1]) {
          const tag = decodeURIComponent(m[1]);
          resolve({
            source: 'cnb',
            tag,
            version: normalizeVersion(tag),
            releaseUrl: `https://cnb.cool/${cnbRepo}/-/releases/tag/${encodeURIComponent(tag)}`,
            releaseNotes: ''
          });
        } else {
          reject(new Error(`CNB 未返回最新标签（HTTP ${res.statusCode}）`));
        }
      }
    );
    req.on('timeout', () => req.destroy(new Error('CNB 检查更新超时')));
    req.on('error', reject);
    req.end();
  });
}

function fetchLatestFromGithub(repo = DEFAULT_GITHUB_REPO, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const url = `https://api.github.com/repos/${repo}/releases/latest`;
    const req = https.get(
      url,
      {
        headers: {
          'User-Agent': 'XiaoGuoMacUSB-Updater/1.2',
          Accept: 'application/vnd.github+json'
        },
        timeout: timeoutMs
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`GitHub API HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const rel = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            const tag = String(rel.tag_name || rel.name || '').trim();
            resolve({
              source: 'github',
              tag,
              version: normalizeVersion(tag),
              releaseUrl: rel.html_url || '',
              releaseNotes: String(rel.body || '').trim(),
              assets: Array.isArray(rel.assets) ? rel.assets : []
            });
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('GitHub 检查更新超时')));
    req.on('error', reject);
  });
}

/**
 * Chooses ordered update mirrors: CNB first by default; if CNB is unreachable or slow (< 200 KB/s),
 * probes GitHub and switches to GitHub if GitHub is faster.
 */
async function resolveBestUpdateMirrors(cnbMirror, githubMirror, { probeFn = probeMirrorSpeed, slowThresholdBps = CNB_SLOW_THRESHOLD_BPS } = {}) {
  const cnbProbe = cnbMirror ? await probeFn(cnbMirror, { timeoutMs: 4500 }) : null;

  if (cnbProbe && cnbProbe.ok && cnbProbe.speedBytesPerSec >= slowThresholdBps) {
    // CNB is healthy and fast -> use CNB immediately without even waiting for GitHub!
    const ordered = [{ ...cnbMirror, sizeBytes: cnbProbe.sizeBytes || cnbMirror.sizeBytes || 0, measuredSpeed: cnbProbe.speedBytesPerSec }];
    if (githubMirror) ordered.push(githubMirror);
    return { ordered, primaryProbe: cnbProbe, chosenSource: 'cnb' };
  }

  // CNB failed or is slow -> also test GitHub
  const ghProbe = githubMirror ? await probeFn(githubMirror, { timeoutMs: 6000 }) : null;
  const cnbOk = Boolean(cnbProbe && cnbProbe.ok);
  const ghOk = Boolean(ghProbe && ghProbe.ok);

  if (ghOk && (!cnbOk || ghProbe.speedBytesPerSec > cnbProbe.speedBytesPerSec)) {
    const ordered = [{ ...githubMirror, sizeBytes: ghProbe.sizeBytes || githubMirror.sizeBytes || 0, measuredSpeed: ghProbe.speedBytesPerSec }];
    if (cnbOk) {
      ordered.push({ ...cnbMirror, sizeBytes: cnbProbe.sizeBytes || cnbMirror.sizeBytes || 0, measuredSpeed: cnbProbe.speedBytesPerSec });
    }
    return { ordered, primaryProbe: ghProbe, chosenSource: 'github' };
  }

  if (cnbOk) {
    const ordered = [{ ...cnbMirror, sizeBytes: cnbProbe.sizeBytes || cnbMirror.sizeBytes || 0, measuredSpeed: cnbProbe.speedBytesPerSec }];
    if (githubMirror) ordered.push(githubMirror);
    return { ordered, primaryProbe: cnbProbe, chosenSource: 'cnb' };
  }

  // Neither probe succeeded cleanly: keep CNB -> GitHub failover order as last resort
  const fallback = [];
  if (cnbMirror) fallback.push(cnbMirror);
  if (githubMirror) fallback.push(githubMirror);
  return { ordered: fallback, primaryProbe: cnbProbe || ghProbe, chosenSource: 'cnb' };
}

class SilentAutoUpdater {
  constructor({
    currentVersion,
    userDataDir,
    cnbRepo = DEFAULT_CNB_REPO,
    githubRepo = DEFAULT_GITHUB_REPO,
    onStateChange
  }) {
    this.currentVersion = currentVersion;
    this.userDataDir = userDataDir;
    this.cnbRepo = cnbRepo;
    this.githubRepo = githubRepo;
    this.onStateChange = onStateChange;
    // Dedicated downloader instance so background update NEVER interferes with macOS DMG download
    this.bgDownloader = new HighSpeedDownloader();
    this.checking = false;
    this.state = {
      status: 'idle', // idle | checking | up-to-date | downloading | ready | error
      currentVersion,
      latestVersion: currentVersion,
      percent: 0,
      filePath: null,
      assetName: '',
      sizeBytes: 0,
      sourceLabel: '',
      releaseUrl: '',
      releaseNotes: '',
      message: ''
    };
  }

  getState() {
    return { ...this.state };
  }

  _updateState(patch) {
    this.state = { ...this.state, ...patch };
    if (typeof this.onStateChange === 'function') {
      this.onStateChange(this.getState());
    }
  }

  stop() {
    this.bgDownloader.pause();
  }

  async _discoverLatestRelease() {
    // Query CNB first (fast in China) and GitHub in parallel; prefer CNB when same/newer version
    const [cnbRes, ghRes] = await Promise.allSettled([
      fetchLatestFromCnb(this.cnbRepo, 7000),
      fetchLatestFromGithub(this.githubRepo, 8000)
    ]);

    const cnb = cnbRes.status === 'fulfilled' ? cnbRes.value : null;
    const gh = ghRes.status === 'fulfilled' ? ghRes.value : null;

    if (!cnb && !gh) {
      const msg = (cnbRes.reason && cnbRes.reason.message) || (ghRes.reason && ghRes.reason.message) || '无法连接更新服务器';
      throw new Error(msg);
    }

    let chosen = cnb || gh;
    if (cnb && gh && compareVersions(gh.version, cnb.version) > 0) {
      chosen = gh;
    }

    const tag = chosen.tag;
    const version = chosen.version;
    const ghAsset = gh && gh.version === version ? selectReleaseAsset(gh.assets) : null;
    const assetName = (ghAsset && ghAsset.name) || buildExpectedAssetName(version);
    if (!assetName) {
      return { tag, version, assetName: null, mirrors: [], releaseUrl: chosen.releaseUrl, releaseNotes: '' };
    }

    const expectedSize = (ghAsset && Number(ghAsset.size)) || 0;
    const cnbMirror =
      cnb && cnb.version === version
        ? {
            id: 'cnb-primary',
            label: 'CNB 国内高速源',
            url: buildCnbDownloadUrl(tag, assetName, this.cnbRepo),
            fileName: assetName,
            sizeBytes: expectedSize,
            platform: 'all'
          }
        : {
            // Even if CNB latest check timed out, still construct CNB mirror as candidate if GitHub found a tag
            id: 'cnb-primary',
            label: 'CNB 国内高速源',
            url: buildCnbDownloadUrl(tag, assetName, this.cnbRepo),
            fileName: assetName,
            sizeBytes: expectedSize,
            platform: 'all'
          };

    const githubMirror = {
      id: 'github-fallback',
      label: 'GitHub 官方备用源',
      url: (ghAsset && ghAsset.browser_download_url) || buildGithubDownloadUrl(tag, assetName, this.githubRepo),
      fileName: assetName,
      sizeBytes: expectedSize,
      platform: 'all'
    };

    const releaseNotes = (gh && gh.version === version && gh.releaseNotes) || chosen.releaseNotes || '';
    const releaseUrl = (cnb && cnb.releaseUrl) || (gh && gh.releaseUrl) || '';

    return {
      tag,
      version,
      assetName,
      expectedSize,
      cnbMirror,
      githubMirror,
      releaseUrl,
      releaseNotes
    };
  }

  async checkAndSilentDownload({ manual = false } = {}) {
    if (this.checking || this.state.status === 'downloading') {
      return this.getState();
    }
    if (this.state.status === 'ready' && this.state.filePath && fs.existsSync(this.state.filePath)) {
      return this.getState();
    }

    this.checking = true;
    if (manual) {
      this._updateState({ status: 'checking', message: '正在从 CNB / GitHub 检查最新版本...' });
    }

    try {
      const info = await this._discoverLatestRelease();
      if (!info.version || compareVersions(info.version, this.currentVersion) <= 0) {
        this._updateState({
          status: 'up-to-date',
          latestVersion: info.version || this.currentVersion,
          releaseUrl: info.releaseUrl || '',
          message: `当前已是最新版本 v${this.currentVersion}`
        });
        return this.getState();
      }

      if (!info.assetName) {
        this._updateState({
          status: 'up-to-date',
          latestVersion: info.version,
          releaseUrl: info.releaseUrl || '',
          message: `发现 v${info.version}，但未找到适配当前系统的安装包`
        });
        return this.getState();
      }

      const updatesDir = path.join(this.userDataDir, 'updates');
      fs.mkdirSync(updatesDir, { recursive: true });
      const targetPath = path.join(updatesDir, info.assetName);

      // Probe CNB first (default); if CNB is slow (< 200 KB/s) or unavailable, auto-switch to GitHub
      const { ordered, primaryProbe } = await resolveBestUpdateMirrors(info.cnbMirror, info.githubMirror);
      const expectedSize = (primaryProbe && primaryProbe.sizeBytes) || info.expectedSize || 0;
      const activeLabel = (ordered[0] && ordered[0].label) || 'CNB 国内高速源';

      // Check if already completely downloaded from an earlier session
      if (
        fs.existsSync(targetPath) &&
        !fs.existsSync(`${targetPath}.aria2`) &&
        !fs.existsSync(`${targetPath}.partmeta.json`)
      ) {
        const st = fs.statSync(targetPath);
        if (st.size > 10 * 1024 * 1024 && (expectedSize === 0 || st.size >= Math.floor(expectedSize * 0.99))) {
          this._updateState({
            status: 'ready',
            latestVersion: info.version,
            percent: 100,
            filePath: targetPath,
            assetName: info.assetName,
            sizeBytes: st.size,
            sourceLabel: activeLabel,
            releaseUrl: info.releaseUrl,
            releaseNotes: info.releaseNotes,
            message: `新版本 v${info.version} 已在后台下载完成，点击即可升级`
          });
          return this.getState();
        }
      }

      this._updateState({
        status: 'downloading',
        latestVersion: info.version,
        percent: 0,
        filePath: targetPath,
        assetName: info.assetName,
        sizeBytes: expectedSize,
        sourceLabel: activeLabel,
        releaseUrl: info.releaseUrl,
        releaseNotes: info.releaseNotes,
        message: `正在通过 ${activeLabel} 后台静默下载 v${info.version}...`
      });

      const res = await this.bgDownloader.downloadWithMirrors({
        mirrors: ordered,
        preferredMirrorId: ordered[0] ? ordered[0].id : 'auto',
        autoSpeedTest: false, // Already probed CNB-first with slow-fallback above
        saveDir: updatesDir,
        connections: 4,
        onMirrorEvent: (ev) => {
          if (ev && ev.mirror && ev.mirror.label) {
            this._updateState({
              sourceLabel: ev.mirror.label,
              message: `正在通过 ${ev.mirror.label} 后台静默下载 v${info.version}...`
            });
          }
        },
        onProgress: (p) => {
          const pct = Math.min(99, Math.max(0, Number(p.percent) || 0));
          if (pct !== this.state.percent) {
            this._updateState({
              status: 'downloading',
              percent: pct,
              message: `正在通过 ${this.state.sourceLabel || activeLabel} 后台静默下载 v${info.version}（${pct}%）`
            });
          }
        }
      });

      if (res && res.status === 'completed' && fs.existsSync(targetPath)) {
        const finalSize = fs.statSync(targetPath).size;
        this._updateState({
          status: 'ready',
          latestVersion: info.version,
          percent: 100,
          filePath: targetPath,
          assetName: info.assetName,
          sizeBytes: finalSize,
          sourceLabel: (res.mirror && res.mirror.label) || this.state.sourceLabel || activeLabel,
          releaseUrl: info.releaseUrl,
          releaseNotes: info.releaseNotes,
          message: `新版本 v${info.version} 已下载就绪，点击「立即升级」即可更新！`
        });
      } else {
        this._updateState({ status: 'idle', message: '' });
      }
      return this.getState();
    } catch (err) {
      this._updateState({
        status: manual ? 'error' : 'idle',
        message: manual ? `检查更新失败：${err.message || err}` : ''
      });
      return this.getState();
    } finally {
      this.checking = false;
    }
  }
}

module.exports = {
  SilentAutoUpdater,
  compareVersions,
  normalizeVersion,
  selectReleaseAsset,
  buildExpectedAssetName,
  buildCnbDownloadUrl,
  buildGithubDownloadUrl,
  fetchLatestFromCnb,
  resolveBestUpdateMirrors,
  CNB_SLOW_THRESHOLD_BPS
};
