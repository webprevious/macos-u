const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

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

function annotateLocalDownloadStatus(catalog, downloadDir) {
  const versions = (catalog.versions || []).map((v) => {
    const localPath = path.join(downloadDir, v.fileName);
    const aria2Meta = `${localPath}.aria2`;
    const partMeta = `${localPath}.partmeta.json`;
    let localStatus = 'none'; // none | partial | complete
    let localSize = 0;

    if (fs.existsSync(localPath)) {
      try {
        const st = fs.statSync(localPath);
        localSize = st.size;
        if (fs.existsSync(aria2Meta) || fs.existsSync(partMeta)) {
          localStatus = 'partial';
        } else if (v.sizeBytes && st.size >= Math.floor(v.sizeBytes * 0.98)) {
          localStatus = 'complete';
        } else if (st.size > 1024 * 1024) {
          // Might be an interrupted download without control file
          localStatus = 'partial';
        }
      } catch (_) {
        // ignore stat errors
      }
    }

    return {
      ...v,
      localPath,
      localStatus,
      localSize
    };
  });

  return { ...catalog, versions };
}

module.exports = {
  loadBuiltinCatalog,
  loadActiveCatalog,
  refreshRemoteCatalog,
  annotateLocalDownloadStatus,
  validateCatalog
};
