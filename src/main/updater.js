/**
 * Silent Background Auto-Updater via GitHub Releases (works on Windows 7-11 & macOS 10.13+
 * without requiring paid Apple Developer ID notarization).
 *
 * Behavior:
 * 1. On app startup, silently queries GitHub Releases latest endpoint.
 * 2. If a newer version exists and has a matching installer asset for this OS/arch,
 *    silently downloads it in the background using an isolated downloader instance.
 * 3. Once fully downloaded and size-verified, notifies renderer so a crisp "升级到 vX.Y.Z" button appears.
 * 4. Clicking upgrade launches the new installer (Windows Setup.exe + quit old app; macOS mounts .dmg).
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { HighSpeedDownloader } = require('./downloader');

const DEFAULT_REPO = 'webprevious/macos-u';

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
 * Selects the matching installer asset from a GitHub Release's assets array
 * for the given platform ('win32' | 'darwin') and arch ('x64' | 'arm64').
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

function fetchLatestReleaseJson(repo = DEFAULT_REPO, timeoutMs = 12000) {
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
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error('检查更新超时')));
    req.on('error', reject);
  });
}

class SilentAutoUpdater {
  constructor({ currentVersion, userDataDir, repo = DEFAULT_REPO, onStateChange }) {
    this.currentVersion = currentVersion;
    this.userDataDir = userDataDir;
    this.repo = repo;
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

  async checkAndSilentDownload({ manual = false } = {}) {
    if (this.checking || this.state.status === 'downloading') {
      return this.getState();
    }
    if (this.state.status === 'ready' && this.state.filePath && fs.existsSync(this.state.filePath)) {
      return this.getState();
    }

    this.checking = true;
    if (manual) {
      this._updateState({ status: 'checking', message: '正在检查 GitHub 最新版本...' });
    }

    try {
      const rel = await fetchLatestReleaseJson(this.repo);
      const latestVer = normalizeVersion(rel.tag_name || rel.name || '');
      if (!latestVer || compareVersions(latestVer, this.currentVersion) <= 0) {
        this._updateState({
          status: 'up-to-date',
          latestVersion: latestVer || this.currentVersion,
          releaseUrl: rel.html_url || '',
          message: `当前已是最新版本 v${this.currentVersion}`
        });
        return this.getState();
      }

      const asset = selectReleaseAsset(rel.assets);
      if (!asset || !asset.browser_download_url) {
        this._updateState({
          status: 'up-to-date',
          latestVersion: latestVer,
          releaseUrl: rel.html_url || '',
          message: `发现 v${latestVer}，但未找到适配当前系统的安装包`
        });
        return this.getState();
      }

      const updatesDir = path.join(this.userDataDir, 'updates');
      fs.mkdirSync(updatesDir, { recursive: true });
      const targetPath = path.join(updatesDir, asset.name);
      const expectedSize = Number(asset.size) || 0;

      // Check if already completely downloaded from an earlier session
      if (
        fs.existsSync(targetPath) &&
        !fs.existsSync(`${targetPath}.aria2`) &&
        !fs.existsSync(`${targetPath}.partmeta.json`)
      ) {
        const st = fs.statSync(targetPath);
        if (expectedSize === 0 || st.size >= Math.floor(expectedSize * 0.99)) {
          this._updateState({
            status: 'ready',
            latestVersion: latestVer,
            percent: 100,
            filePath: targetPath,
            assetName: asset.name,
            sizeBytes: st.size,
            releaseUrl: rel.html_url || '',
            releaseNotes: String(rel.body || '').trim(),
            message: `新版本 v${latestVer} 已在后台下载完成，点击即可升级`
          });
          return this.getState();
        }
      }

      // Start silent background download!
      this._updateState({
        status: 'downloading',
        latestVersion: latestVer,
        percent: 0,
        filePath: targetPath,
        assetName: asset.name,
        sizeBytes: expectedSize,
        releaseUrl: rel.html_url || '',
        releaseNotes: String(rel.body || '').trim(),
        message: `正在后台静默下载新版本 v${latestVer}...`
      });

      const res = await this.bgDownloader.download({
        url: asset.browser_download_url,
        saveDir: updatesDir,
        fileName: asset.name,
        expectedBytes: expectedSize,
        connections: 4, // Keep background bandwidth gentle
        onProgress: (p) => {
          const pct = Math.min(99, Math.max(0, Number(p.percent) || 0));
          if (pct !== this.state.percent) {
            this._updateState({
              status: 'downloading',
              percent: pct,
              message: `正在后台静默下载新版本 v${latestVer}（${pct}%）`
            });
          }
        }
      });

      if (res && res.status === 'completed' && fs.existsSync(targetPath)) {
        const finalSize = fs.statSync(targetPath).size;
        this._updateState({
          status: 'ready',
          latestVersion: latestVer,
          percent: 100,
          filePath: targetPath,
          assetName: asset.name,
          sizeBytes: finalSize,
          releaseUrl: rel.html_url || '',
          releaseNotes: String(rel.body || '').trim(),
          message: `新版本 v${latestVer} 已下载就绪，点击「立即升级」即可更新！`
        });
      } else {
        this._updateState({
          status: 'idle',
          message: ''
        });
      }
      return this.getState();
    } catch (err) {
      // Fail silently on startup; report cleanly only if user manually clicked check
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
  selectReleaseAsset
};
