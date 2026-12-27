/**
 * Live Apple Official CDN resolver for macOS 11+ InstallAssistant.pkg (Scheme B).
 * Queries Apple's official Software Update Catalog (swscan.apple.com) and resolves
 * direct swcdn.apple.com InstallAssistant.pkg URLs mapped by major macOS version (11..27).
 * Results are cached locally for 12 hours so subsequent launches are instant.
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const zlib = require('zlib');

const APPLE_SUCATALOG_URLS = [
  'https://swscan.apple.com/content/catalogs/others/index-26-15-14-13-12-10.16-10.15-10.14-10.13-10.12-10.11-10.10-10.9-mountainlion-lion-snowleopard-leopard.merged-1.sucatalog.gz',
  'https://swscan.apple.com/content/catalogs/others/index-15-14-13-12-10.16-10.15-10.14-10.13-10.12-10.11-10.10-10.9-mountainlion-lion-snowleopard-leopard.merged-1.sucatalog.gz'
];

const CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

function httpGetBuffer(url, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https://') ? https : http;
    const req = lib.get(
      url,
      {
        headers: {
          'User-Agent': 'SoftwareUpdate/6 (Macintosh; Intel Mac OS X)',
          'Accept-Encoding': 'gzip'
        },
        timeout: timeoutMs
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          httpGetBuffer(res.headers.location, timeoutMs).then(resolve, reject);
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
          const raw = Buffer.concat(chunks);
          const isGzip =
            String(res.headers['content-encoding'] || '').includes('gzip') ||
            url.endsWith('.gz') ||
            (raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b);
          if (isGzip) {
            zlib.gunzip(raw, (err, inflated) => {
              if (err) reject(err);
              else resolve(inflated);
            });
          } else {
            resolve(raw);
          }
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('请求苹果官方目录超时')));
    req.on('error', reject);
  });
}

/**
 * Parses an Apple sucatalog XML plist to find all products that contain InstallAssistant.pkg,
 * returning { productId, pkgUrl, pkgSize, distUrl, postDate } entries.
 */
function parseAppleSucatalogProducts(xmlText) {
  const results = [];
  const productsIdx = xmlText.indexOf('<key>Products</key>');
  if (productsIdx === -1) return results;

  // Match each InstallAssistant.pkg URL and scan surrounding product block
  const pkgRe = /https?:\/\/swcdn\.apple\.com\/[^\s<]+?\/InstallAssistant\.pkg/g;
  const seen = new Set();
  let m;
  while ((m = pkgRe.exec(xmlText)) !== null) {
    const pkgUrl = m[0];
    if (seen.has(pkgUrl)) continue;
    seen.add(pkgUrl);

    // Inspect window around this match to extract Size, PostDate, and Distributions URL
    const winStart = Math.max(productsIdx, m.index - 2500);
    const winEnd = Math.min(xmlText.length, m.index + 4500);
    const windowTxt = xmlText.slice(winStart, winEnd);

    let pkgSize = 0;
    // Size usually appears immediately before or after URL inside the same package <dict>
    const localSlice = xmlText.slice(Math.max(0, m.index - 300), Math.min(xmlText.length, m.index + 400));
    const sizeMatch = /<key>Size<\/key>\s*<integer>(\d+)<\/integer>/.exec(localSlice);
    if (sizeMatch) pkgSize = Number(sizeMatch[1]) || 0;

    // Extract English or zh_CN distribution URL (.dist) which contains exact macOS Version & Title
    const distMatch = /https?:\/\/swdist\.apple\.com\/[^\s<]+?\.dist/.exec(windowTxt);
    const dateMatch = /<key>PostDate<\/key>\s*<date>([^<]+)<\/date>/.exec(windowTxt);

    results.push({
      pkgUrl,
      pkgSize,
      distUrl: distMatch ? distMatch[0] : null,
      postDate: dateMatch ? dateMatch[1] : ''
    });
  }
  return results;
}

/**
 * Parses Apple .dist XML to extract the macOS Version (e.g. "15.6.1") and Build (e.g. "24G90").
 */
function parseVersionFromDistXml(distText) {
  // Apple .dist contains <auxinfo>...<key>VERSION</key><string>15.6.1</string><key>BUILD</key><string>24G90</string>
  const verMatch = /<key>VERSION<\/key>\s*<string>([\d.]+)<\/string>/i.exec(distText);
  const buildMatch = /<key>BUILD<\/key>\s*<string>([A-Za-z0-9]+)<\/string>/i.exec(distText);
  const titleMatch = /"SU_TITLE"\s*=\s*"([^"]+)"/.exec(distText);
  return {
    version: verMatch ? verMatch[1] : null,
    build: buildMatch ? buildMatch[1] : null,
    title: titleMatch ? titleMatch[1] : null
  };
}

function compareSemver(a, b) {
  const pa = String(a || '0').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '0').split('.').map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function getCachePath(userDataDir) {
  return path.join(userDataDir, 'apple-official-cache.json');
}

function loadCachedAppleOfficialMap(userDataDir) {
  if (!userDataDir) return null;
  const p = getCachePath(userDataDir);
  if (!fs.existsSync(p)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (data && data.fetchedAt && Date.now() - data.fetchedAt < CACHE_TTL_MS && data.byMajor) {
      return data.byMajor;
    }
  } catch (_) {
    // ignore corrupted cache
  }
  return null;
}

/**
 * Fetches live official Apple InstallAssistant.pkg links grouped by major version ("11".."27").
 * Returns a map: { "15": { version, build, url, sizeBytes, fileName }, ... }
 */
async function fetchAppleOfficialInstallers(userDataDir, { forceRefresh = false } = {}) {
  if (!forceRefresh) {
    const cached = loadCachedAppleOfficialMap(userDataDir);
    if (cached && Object.keys(cached).length > 0) return cached;
  }

  let products = [];
  for (const catUrl of APPLE_SUCATALOG_URLS) {
    try {
      const xmlBuf = await httpGetBuffer(catUrl, 30000);
      const parsed = parseAppleSucatalogProducts(xmlBuf.toString('utf8'));
      if (parsed.length > 0) {
        products = parsed;
        break;
      }
    } catch (_) {
      // try next catalog
    }
  }

  if (products.length === 0) {
    return loadCachedAppleOfficialMap(userDataDir) || {};
  }

  // Sort newest first and inspect .dist metadata in small parallel batches
  products.sort((a, b) => String(b.postDate).localeCompare(String(a.postDate)));
  const byMajor = {};

  const inspectOne = async (prod) => {
    if (!prod.distUrl) return;
    try {
      const distBuf = await httpGetBuffer(prod.distUrl, 10000);
      const meta = parseVersionFromDistXml(distBuf.toString('utf8'));
      if (!meta.version) return;
      const major = meta.version.split('.')[0];
      if (!major || Number(major) < 11) return;

      const existing = byMajor[major];
      if (!existing || compareSemver(meta.version, existing.version) > 0) {
        byMajor[major] = {
          major,
          version: meta.version,
          build: meta.build || '',
          title: meta.title || `macOS ${meta.version}`,
          url: prod.pkgUrl,
          sizeBytes: prod.pkgSize || 0,
          fileName: `AppleOfficial-macOS-${meta.version}-InstallAssistant.pkg`,
          postDate: prod.postDate
        };
      }
    } catch (_) {
      // skip unreachable .dist
    }
  };

  // Limit to 25 most recent products to stay super fast
  const batch = products.slice(0, 25);
  const concurrency = 6;
  for (let i = 0; i < batch.length; i += concurrency) {
    await Promise.all(batch.slice(i, i + concurrency).map(inspectOne));
  }

  if (userDataDir && Object.keys(byMajor).length > 0) {
    try {
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.writeFileSync(
        getCachePath(userDataDir),
        JSON.stringify({ fetchedAt: Date.now(), byMajor }, null, 2),
        'utf8'
      );
    } catch (_) {
      // ignore cache write error
    }
  }

  return byMajor;
}

module.exports = {
  fetchAppleOfficialInstallers,
  loadCachedAppleOfficialMap,
  parseAppleSucatalogProducts,
  parseVersionFromDistXml,
  compareSemver
};
