const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { loadCachedAppleOfficialMap } = require('./apple-catalog');

const BUILTIN_CATALOG_PATH = path.join(__dirname, '..', 'shared', 'catalog.json');

function loadBuiltinCatalog() {
  const raw = fs.readFileSync(BUILTIN_CATALOG_PATH, 'utf8');
  return JSON.parse(raw);
}

function validateCatalog(data) {
  if (!data || typeof data !== 'object') return false;
  if (!Array.isArray(data.versions) || data.versions.length === 0) return false;
  for (const v of data.versions) {
    if (!v || !v.id || !v.displayName || !v.url || !v.fileName) return false;
  }
  return true;
}

function fetchJson(url, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https://') ? https : http;
    const req = lib.get(
      url,
      {
        headers: {
          'User-Agent': 'XiaoGuoMacUSB/1.0',
          Accept: 'application/json'
        },
        timeout: timeoutMs
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          fetchJson(res.headers.location, timeoutMs).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`HTTP ${res.statusCode}`));
          return;
        }
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            resolve(parsed);
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('请求超时'));
    });
    req.on('error', reject);
  });
}

function getCatalogCachePath(userDataDir) {
  return path.join(userDataDir, 'catalog-cache.json');
}

function loadActiveCatalog(userDataDir) {
  const builtin = loadBuiltinCatalog();
  if (userDataDir) {
    const cachePath = getCatalogCachePath(userDataDir);
    if (fs.existsSync(cachePath)) {
      try {
        const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
        if (validateCatalog(cached)) {
          return { ...builtin, ...cached, source: 'cache' };
        }
      } catch (_) {
        // ignore corrupted cache
      }
    }
  }
  return { ...builtin, source: 'builtin' };
}

async function refreshRemoteCatalog(remoteUrl, userDataDir) {
  if (!remoteUrl || !/^https?:\/\//i.test(remoteUrl.trim())) {
    throw new Error('请先填写有效的 http:// 或 https:// 在线清单地址');
  }
  const remote = await fetchJson(remoteUrl.trim());
  if (!validateCatalog(remote)) {
    throw new Error('在线清单格式不正确（缺少 versions 或必要字段）');
  }
  const merged = { ...loadBuiltinCatalog(), ...remote, remoteCatalogUrl: remoteUrl.trim() };
  if (userDataDir) {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(getCatalogCachePath(userDataDir), JSON.stringify(merged, null, 2), 'utf8');
  }
  return { ...merged, source: 'remote' };
}

function buildMirrorsForVersion(v, appleOfficialMap, platform = process.platform) {
  const baseMirrors = Array.isArray(v.mirrors) && v.mirrors.length > 0
    ? v.mirrors.map((m) => ({
        id: m.id || 'primary',
        label: m.label || '主力线路',
        url: m.url,
        fileName: m.fileName || v.fileName,
        sizeBytes: m.sizeBytes || v.sizeBytes || 0,
        kind: m.kind || 'usb-dmg',
        platform: m.platform || 'all'
      }))
    : [
        {
          id: 'primary',
          label: '主力线路（国内直链）',
          url: v.url,
          fileName: v.fileName,
          sizeBytes: v.sizeBytes || 0,
          kind: 'usb-dmg',
          platform: 'all'
        }
      ];

  const merged = [];
  // On macOS, prepend live Apple Official CDN mirror (swcdn.apple.com InstallAssistant.pkg) when available!
  if (platform === 'darwin' && v.supportsAppleOfficial && appleOfficialMap && v.majorVersion) {
    const official = appleOfficialMap[String(v.majorVersion)];
    if (official && official.url) {
      merged.push({
        id: 'apple-official-cdn',
        label: `🍎 苹果官方高速 CDN（${official.version} 原版直连）`,
        url: official.url,
        fileName: official.fileName,
        sizeBytes: official.sizeBytes || v.sizeBytes || 0,
        kind: 'apple-pkg',
        platform: 'darwin',
        officialVersion: official.version,
        officialBuild: official.build || ''
      });
    }
  }

  for (const m of baseMirrors) {
    if (!m.platform || m.platform === 'all' || m.platform === platform) {
      merged.push(m);
    }
  }
  return merged;
}

function annotateLocalDownloadStatus(catalog, downloadDir, options = {}) {
  const platform = options.platform || process.platform;
  const appleOfficialMap = options.appleOfficialMap || (options.userDataDir ? loadCachedAppleOfficialMap(options.userDataDir) : null);

  const versions = (catalog.versions || []).map((v) => {
    const mirrors = buildMirrorsForVersion(v, appleOfficialMap, platform);
    let localStatus = 'none'; // none | partial | complete
    let localSize = 0;
    let localPath = path.join(downloadDir, v.fileName);
    let localMirrorId = null;

    // Check every mirror's target file so a completed download from ANY mirror is recognized immediately
    for (const m of mirrors) {
      const candidatePath = path.join(downloadDir, m.fileName);
      if (!fs.existsSync(candidatePath)) continue;
      try {
        const st = fs.statSync(candidatePath);
        const hasCtrl = fs.existsSync(`${candidatePath}.aria2`) || fs.existsSync(`${candidatePath}.partmeta.json`);
        const refSize = m.sizeBytes || v.sizeBytes || 0;
        if (!hasCtrl && refSize > 0 && st.size >= Math.floor(refSize * 0.98)) {
          localStatus = 'complete';
          localSize = st.size;
          localPath = candidatePath;
          localMirrorId = m.id;
          break;
        }
        if (localStatus === 'none' && (hasCtrl || st.size > 1024 * 1024)) {
          localStatus = 'partial';
          localSize = st.size;
          localPath = candidatePath;
          localMirrorId = m.id;
        }
      } catch (_) {
        // ignore stat errors
      }
    }

    const hasAppleOfficial = mirrors.some((m) => m.kind === 'apple-pkg');
    return {
      ...v,
      mirrors,
      hasAppleOfficial,
      localPath,
      localStatus,
      localSize,
      localMirrorId
    };
  });

  return { ...catalog, versions };
}

module.exports = {
  loadBuiltinCatalog,
  loadActiveCatalog,
  refreshRemoteCatalog,
  annotateLocalDownloadStatus,
  buildMirrorsForVersion,
  validateCatalog
};
