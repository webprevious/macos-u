const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');

const { spawn } = require('child_process');
const { loadBuiltinCatalog, validateCatalog, buildMirrorsForVersion } = require('../src/main/catalog');
const { parseAppleSucatalogProducts, parseVersionFromDistXml } = require('../src/main/apple-catalog');
const {
  inspectImage,
  streamImageToFd,
  streamImageToWritable,
  verifyBootSignature,
  decompressADC,
  CHUNK_ZERO_FILL,
  CHUNK_RAW,
  CHUNK_ZLIB,
  CHUNK_ADC,
  SECTOR_SIZE
} = require('../src/main/udif');
const {
  parseAria2ProgressLine,
  HighSpeedDownloader,
  probeAria2Binary,
  benchmarkMirrors
} = require('../src/main/downloader');
const {
  parseSimplePlistDict,
  listExternalDisks,
  pickPreferredWindowsDataDrive
} = require('../src/main/disks');
const { SafeRawDeviceWritable } = require('../src/main/udif-writer-cli');
const {
  compareVersions,
  selectReleaseAsset,
  buildExpectedAssetName,
  buildCnbDownloadUrl,
  resolveBestUpdateMirrors
} = require('../src/main/updater');

/**
 * Helper to build a valid synthetic Apple UDIF (.dmg) file containing:
 * - Sector 0: Protective MBR with 0x55AA
 * - Sector 1: GPT Header with "EFI PART"
 * - Sector 2..5: zlib-compressed payload
 * - Sector 6..7: zero-fill
 * - Sector 8..9: raw uncompressed payload
 */
function createSyntheticUdifDmg(filePath) {
  const totalSectors = 10;
  const expectedDisk = Buffer.alloc(totalSectors * SECTOR_SIZE, 0);

  // Sector 0: Protective MBR signature
  expectedDisk[510] = 0x55;
  expectedDisk[511] = 0xaa;

  // Sector 1: GPT signature
  Buffer.from('EFI PART', 'ascii').copy(expectedDisk, 512);
  Buffer.from('XIAOGUO-GPT-TEST', 'ascii').copy(expectedDisk, 520);

  // Sectors 2..5: recognizable pattern compressed via zlib
  for (let i = 2 * SECTOR_SIZE; i < 6 * SECTOR_SIZE; i++) {
    expectedDisk[i] = (i * 17 + 31) & 0xff;
  }

  // Sectors 6..7: all zeros (already 0)

  // Sectors 8..9: raw pattern
  for (let i = 8 * SECTOR_SIZE; i < 10 * SECTOR_SIZE; i++) {
    expectedDisk[i] = (i * 7 + 9) & 0xff;
  }

  const chunk0Raw = expectedDisk.subarray(0, 2 * SECTOR_SIZE);
  const chunk1Zlib = zlib.deflateSync(expectedDisk.subarray(2 * SECTOR_SIZE, 6 * SECTOR_SIZE));
  const chunk3Raw = expectedDisk.subarray(8 * SECTOR_SIZE, 10 * SECTOR_SIZE);

  const dataParts = [];
  let offset = 0;

  const off0 = offset;
  dataParts.push(chunk0Raw);
  offset += chunk0Raw.length;

  const off1 = offset;
  dataParts.push(chunk1Zlib);
  offset += chunk1Zlib.length;

  const off3 = offset;
  dataParts.push(chunk3Raw);
  offset += chunk3Raw.length;

  const dataFork = Buffer.concat(dataParts);

  // Build mish block (204 byte header + 5 * 40 byte chunk entries including END)
  const chunks = [
    { type: CHUNK_RAW, secOff: 0, secCnt: 2, compOff: off0, compLen: chunk0Raw.length },
    { type: CHUNK_ZLIB, secOff: 2, secCnt: 4, compOff: off1, compLen: chunk1Zlib.length },
    { type: CHUNK_ZERO_FILL, secOff: 6, secCnt: 2, compOff: 0, compLen: 0 },
    { type: CHUNK_RAW, secOff: 8, secCnt: 2, compOff: off3, compLen: chunk3Raw.length },
    { type: 0xffffffff, secOff: 10, secCnt: 0, compOff: 0, compLen: 0 }
  ];

  const mish = Buffer.alloc(204 + chunks.length * 40, 0);
  Buffer.from('mish', 'ascii').copy(mish, 0);
  mish.writeUInt32BE(1, 4); // version
  mish.writeBigUInt64BE(0n, 8); // sectorNumber
  mish.writeBigUInt64BE(BigInt(totalSectors), 16); // sectorCount
  mish.writeBigUInt64BE(0n, 24); // dataOffset
  mish.writeUInt32BE(chunks.length, 200);

  chunks.forEach((c, idx) => {
    const o = 204 + idx * 40;
    mish.writeUInt32BE(c.type >>> 0, o);
    mish.writeBigUInt64BE(BigInt(c.secOff), o + 8);
    mish.writeBigUInt64BE(BigInt(c.secCnt), o + 16);
    mish.writeBigUInt64BE(BigInt(c.compOff), o + 24);
    mish.writeBigUInt64BE(BigInt(c.compLen), o + 32);
  });

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>resource-fork</key>
  <dict>
    <key>blkx</key>
    <array>
      <dict>
        <key>Name</key>
        <string>Whole Disk</string>
        <key>Data</key>
        <data>${mish.toString('base64')}</data>
      </dict>
    </array>
  </dict>
</dict>
</plist>`;
  const xmlBuf = Buffer.from(xml, 'utf8');

  // Build koly trailer (512 bytes)
  const koly = Buffer.alloc(512, 0);
  Buffer.from('koly', 'ascii').copy(koly, 0);
  koly.writeUInt32BE(4, 4); // version
  koly.writeUInt32BE(512, 8); // header size
  koly.writeBigUInt64BE(0n, 24); // dataForkOffset
  koly.writeBigUInt64BE(BigInt(dataFork.length), 32); // dataForkLength
  koly.writeBigUInt64BE(BigInt(dataFork.length), 216); // xmlOffset
  koly.writeBigUInt64BE(BigInt(xmlBuf.length), 224); // xmlLength
  koly.writeBigUInt64BE(BigInt(totalSectors), 492); // sectorCount

  fs.writeFileSync(filePath, Buffer.concat([dataFork, xmlBuf, koly]));
  return expectedDisk;
}

test('Builtin catalog contains all 16 macOS versions with valid metadata', () => {
  const catalog = loadBuiltinCatalog();
  assert.equal(validateCatalog(catalog), true);
  assert.equal(catalog.versions.length, 16);
  const v1013 = catalog.versions.find((v) => v.id === '10.13.6');
  assert.ok(v1013);
  assert.equal(v1013.wechatSupported, true);
  const v1012 = catalog.versions.find((v) => v.id === '10.12.6');
  assert.equal(v1012.wechatSupported, false);
  const v27 = catalog.versions.find((v) => v.id === '27.3.1');
  assert.ok(v27 && v27.minUsbGb >= 32);
});

test('UDIF DMG inspect + streaming decompress + GPT boot verification matches byte-for-byte', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoguo-test-'));
  try {
    const dmgPath = path.join(tmpDir, 'synthetic.dmg');
    const outPath = path.join(tmpDir, 'target-usb.img');
    const expected = createSyntheticUdifDmg(dmgPath);

    const info = inspectImage(dmgPath);
    assert.equal(info.format, 'udif');
    assert.equal(info.uncompressedBytes, expected.length);
    assert.deepEqual(info.unsupportedChunkTypes, []);

    const outFd = fs.openSync(outPath, 'w+');
    try {
      let lastPct = 0;
      const res = await streamImageToFd(dmgPath, outFd, {
        maxTargetBytes: expected.length * 2,
        onProgress: (p) => {
          lastPct = p.percent;
        }
      });
      assert.equal(res.writtenBytes, expected.length);
      assert.equal(lastPct, 100);
      const ver = verifyBootSignature(outFd);
      assert.equal(ver.valid, true);
      assert.equal(ver.type, 'GPT');
    } finally {
      fs.closeSync(outFd);
    }

    const actual = fs.readFileSync(outPath);
    assert.equal(actual.equals(expected), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('ADC decompressor handles literal and back-reference runs', () => {
  // Literal 4 bytes "ABCD" (0x83 = 0x80 | 3 -> count 4), then 2-byte match len=4 dist=4 -> "ABCD"
  // 2-byte match: ctrl = ((4-3) << 2) | 0 = 0x04, next = 3 (dist = 3+1 = 4)
  const encoded = Buffer.from([0x83, 0x41, 0x42, 0x43, 0x44, 0x04, 0x03]);
  const out = decompressADC(encoded, 8);
  assert.equal(out.toString('ascii'), 'ABCDABCD');
});

test('aria2c progress line parser extracts bytes, percent, connections, speed, and ETA', () => {
  const line = '[#1a2b3c 1.2GiB/5.0GiB(24%) CN:8 DL:12.5MiB ETA:5m12s]';
  const parsed = parseAria2ProgressLine(line);
  assert.ok(parsed);
  assert.equal(parsed.percent, 24);
  assert.equal(parsed.connections, 8);
  assert.equal(parsed.etaSeconds, 312);
  assert.ok(parsed.speedBytesPerSec > 12 * 1024 * 1024);
});

test('Node built-in multi-range downloader downloads local HTTP server payload cleanly', async () => {
  const payload = Buffer.alloc(256 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 13) & 0xff;

  const server = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Length': payload.length,
        'Accept-Ranges': 'bytes'
      });
      res.end();
      return;
    }
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d+)/.exec(range);
      const start = parseInt(m[1], 10);
      const end = Math.min(payload.length - 1, parseInt(m[2], 10));
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes'
      });
      res.end(payload.subarray(start, end + 1));
    } else {
      res.writeHead(200, { 'Content-Length': payload.length });
      res.end(payload);
    }
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoguo-dl-'));

  try {
    const dl = new HighSpeedDownloader();
    const outPath = path.join(tmpDir, 'test.dmg');
    const result = await dl._downloadWithNodeMultiRange({
      url: `http://127.0.0.1:${port}/test.dmg`,
      outPath,
      expectedBytes: payload.length,
      connections: 4
    });
    assert.equal(result.status, 'completed');
    assert.equal(fs.readFileSync(outPath).equals(payload), true);
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('macOS diskutil plist parser extracts external device fields accurately', () => {
  const samplePlist = `
    <dict>
      <key>Internal</key><false/>
      <key>RemovableMedia</key><false/>
      <key>TotalSize</key><integer>500107862016</integer>
      <key>MediaName</key><string>WD Elements 2621</string>
      <key>BusProtocol</key><string>USB</string>
    </dict>`;
  const parsed = parseSimplePlistDict(samplePlist);
  assert.equal(parsed.Internal, false);
  assert.equal(parsed.RemovableMedia, false);
  assert.equal(parsed.TotalSize, 500107862016);
  assert.equal(parsed.MediaName, 'WD Elements 2621');
});

test('aria2c probe validates working binary and safely falls back on unusable binary', () => {
  const bad = probeAria2Binary(path.join(os.tmpdir(), 'non-existent-aria2c-binary'));
  assert.equal(bad.usable, false);
  assert.equal(bad.path, null);

  if (process.platform === 'win32') {
    const good = probeAria2Binary();
    assert.equal(good.usable, true);
    assert.ok(good.path && good.path.endsWith('aria2c.exe'));
  }
});

test('macOS SafeRawDeviceWritable defers first 1 MiB GPT head and writes >2.5 MiB aligned stream byte-for-byte', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoguo-macraw-'));
  try {
    const size = 2560 * 1024; // 2.5 MiB
    const expected = Buffer.alloc(size);
    for (let i = 0; i < size; i++) expected[i] = (i * 3 + 5) & 0xff;
    expected[510] = 0x55;
    expected[511] = 0xaa;
    Buffer.from('EFI PART', 'ascii').copy(expected, 512);

    const srcPath = path.join(tmpDir, 'src.img');
    const dstPath = path.join(tmpDir, 'dst.img');
    fs.writeFileSync(srcPath, expected);

    const outFd = fs.openSync(dstPath, 'w+');
    try {
      const sink = new SafeRawDeviceWritable(outFd, { maxTargetBytes: size * 2 });
      const done = new Promise((resolve, reject) => {
        sink.on('finish', resolve);
        sink.on('error', reject);
      });
      await streamImageToWritable(srcPath, sink, { maxTargetBytes: size * 2 });
      sink.end();
      await done;

      const ver = verifyBootSignature(outFd);
      assert.equal(ver.valid, true);
      assert.equal(ver.type, 'GPT');
    } finally {
      fs.closeSync(outFd);
    }

    const actual = fs.readFileSync(dstPath);
    assert.equal(actual.length, expected.length);
    assert.equal(actual.equals(expected), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Windows Win32 raw writer streams >2 MiB binary payload with deferred 1 MiB GPT head byte-for-byte', async () => {
  if (process.platform !== 'win32') return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoguo-winraw-'));
  try {
    // Build a 2.5 MiB raw image with Protective MBR + GPT + binary bytes including 0x00, 0x0D, 0x0A, 0x1A (Ctrl+Z)
    const size = 2560 * 1024; // 2.5 MiB (multiple of 4096)
    const expected = Buffer.alloc(size);
    for (let i = 0; i < size; i++) expected[i] = i & 0xff;
    expected[510] = 0x55;
    expected[511] = 0xaa;
    Buffer.from('EFI PART', 'ascii').copy(expected, 512);

    const srcPath = path.join(tmpDir, 'src.img');
    const dstPath = path.join(tmpDir, 'dst.img');
    fs.writeFileSync(srcPath, expected);

    const psPath = path.join(__dirname, '..', 'src', 'main', 'win-raw-writer.ps1');
    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        psPath,
        '-ExpectedBytes',
        String(size),
        '-MaxDiskBytes',
        String(size * 2),
        '-TestOutputFile',
        dstPath
      ],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')));

    const exitPromise = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('close', (code) => resolve(code));
    });

    await streamImageToWritable(srcPath, child.stdin, { maxTargetBytes: size * 2 });
    child.stdin.end();
    const code = await exitPromise;

    assert.equal(code, 0, `win-raw-writer failed: stderr=${stderr} stdout=${stdout}`);
    assert.match(stdout, /DONE\|2621440\|GPT\|/);
    const actual = fs.readFileSync(dstPath);
    assert.equal(actual.length, expected.length);
    assert.equal(actual.equals(expected), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Multi-mirror benchmark ranks healthy mirror first and downloadWithMirrors fails over cleanly', async () => {
  const payload = Buffer.alloc(128 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = (i * 29) & 0xff;

  const badServer = http.createServer((req, res) => {
    res.writeHead(503);
    res.end('Service Unavailable');
  });
  const goodServer = http.createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Length': payload.length, 'Accept-Ranges': 'bytes' });
      res.end();
      return;
    }
    const range = req.headers.range;
    if (range) {
      const m = /bytes=(\d+)-(\d+)/.exec(range);
      const start = parseInt(m[1], 10);
      const end = Math.min(payload.length - 1, parseInt(m[2], 10));
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${payload.length}`,
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes'
      });
      res.end(payload.subarray(start, end + 1));
    } else {
      res.writeHead(200, { 'Content-Length': payload.length });
      res.end(payload);
    }
  });

  await Promise.all([
    new Promise((r) => badServer.listen(0, '127.0.0.1', r)),
    new Promise((r) => goodServer.listen(0, '127.0.0.1', r))
  ]);

  const badPort = badServer.address().port;
  const goodPort = goodServer.address().port;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xiaoguo-mirror-'));

  try {
    const mirrors = [
      {
        id: 'bad-primary',
        label: '故障主线路',
        url: `http://127.0.0.1:${badPort}/bad.dmg`,
        fileName: 'bad.dmg',
        sizeBytes: payload.length,
        platform: 'all'
      },
      {
        id: 'good-backup',
        label: '健康备用线路',
        url: `http://127.0.0.1:${goodPort}/good.dmg`,
        fileName: 'good.dmg',
        sizeBytes: payload.length,
        platform: 'all'
      }
    ];

    const ranked = await benchmarkMirrors(mirrors, { timeoutMs: 3000 });
    assert.equal(ranked[0].id, 'good-backup');
    assert.equal(ranked[0].ok, true);
    assert.ok(ranked[0].speedBytesPerSec > 0);
    assert.equal(ranked[1].id, 'bad-primary');
    assert.equal(ranked[1].ok, false);

    // Also verify runtime failover when autoSpeedTest is false (forces bad-primary first, then fails over to good-backup)
    const dl = new HighSpeedDownloader();
    const events = [];
    const res = await dl.downloadWithMirrors({
      mirrors,
      autoSpeedTest: false,
      saveDir: tmpDir,
      connections: 2,
      onMirrorEvent: (e) => events.push(e.type)
    });
    assert.equal(res.status, 'completed');
    assert.equal(res.mirror.id, 'good-backup');
    assert.equal(fs.readFileSync(res.filePath).equals(payload), true);
    assert.ok(events.includes('failover'));
  } finally {
    badServer.close();
    goodServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Apple sucatalog & dist parsers extract InstallAssistant.pkg and expose it only on macOS', () => {
  const sampleCatalog = `
    <plist><dict><key>Products</key><dict>
      <key>082-12345</key><dict>
        <key>PostDate</key><date>2026-10-01T17:00:00Z</date>
        <key>Packages</key><array><dict>
          <key>Size</key><integer>15123456789</integer>
          <key>URL</key><string>https://swcdn.apple.com/content/downloads/12/34/082-12345/InstallAssistant.pkg</string>
        </dict></array>
        <key>Distributions</key><dict>
          <key>English</key><string>https://swdist.apple.com/content/downloads/12/34/082-12345/082-12345.English.dist</string>
        </dict>
      </dict>
    </dict></dict></plist>`;

  const prods = parseAppleSucatalogProducts(sampleCatalog);
  assert.equal(prods.length, 1);
  assert.equal(prods[0].pkgSize, 15123456789);
  assert.match(prods[0].pkgUrl, /InstallAssistant\.pkg$/);
  assert.match(prods[0].distUrl, /\.dist$/);

  const sampleDist = `<auxinfo><dict><key>VERSION</key><string>15.6.1</string><key>BUILD</key><string>24G90</string></dict></auxinfo>`;
  const meta = parseVersionFromDistXml(sampleDist);
  assert.equal(meta.version, '15.6.1');
  assert.equal(meta.build, '24G90');

  const catalog = loadBuiltinCatalog();
  const v15 = catalog.versions.find((v) => v.id === '15.6');
  const appleMap = {
    '15': {
      major: '15',
      version: '15.6.1',
      build: '24G90',
      url: prods[0].pkgUrl,
      sizeBytes: prods[0].pkgSize,
      fileName: 'AppleOfficial-macOS-15.6.1-InstallAssistant.pkg'
    }
  };
  const macMirrors = buildMirrorsForVersion(v15, appleMap, 'darwin');
  assert.equal(macMirrors[0].id, 'apple-official-cdn');
  assert.equal(macMirrors[0].kind, 'apple-pkg');

  const winMirrors = buildMirrorsForVersion(v15, appleMap, 'win32');
  assert.equal(winMirrors.some((m) => m.kind === 'apple-pkg'), false);
});

test('Silent auto-updater prefers CNB when fast and switches to GitHub when CNB is slow or down', async () => {
  assert.equal(compareVersions('v1.2.3', '1.2.2') > 0, true);
  assert.equal(compareVersions('1.2.2', 'v1.2.2'), 0);
  assert.equal(compareVersions('1.1.9', '1.2.2') < 0, true);

  assert.equal(buildExpectedAssetName('v1.2.3', 'win32', 'x64'), 'XiaoGuo-MacUSB-1.2.3-Win7-11-Setup.exe');
  assert.equal(buildExpectedAssetName('1.2.3', 'darwin', 'arm64'), 'XiaoGuo-MacUSB-1.2.3-macOS-arm64.dmg');
  assert.equal(buildExpectedAssetName('1.2.3', 'darwin', 'x64'), 'XiaoGuo-MacUSB-1.2.3-macOS-x64.dmg');
  assert.equal(
    buildCnbDownloadUrl('v1.2.3', 'XiaoGuo-MacUSB-1.2.3-Win7-11-Setup.exe'),
    'https://cnb.cool/xiaoguo2015/macos-usb-download/-/releases/download/v1.2.3/XiaoGuo-MacUSB-1.2.3-Win7-11-Setup.exe'
  );

  const cnb = { id: 'cnb-primary', label: 'CNB 国内高速源', url: 'https://cnb.cool/a.exe', fileName: 'a.exe' };
  const gh = { id: 'github-fallback', label: 'GitHub 官方备用源', url: 'https://github.com/a.exe', fileName: 'a.exe' };

  // Case 1: CNB is fast (>= 200 KB/s) -> picks CNB directly without probing GitHub
  let probedIds = [];
  const fastCnb = await resolveBestUpdateMirrors(cnb, gh, {
    probeFn: async (m) => {
      probedIds.push(m.id);
      return { ok: true, speedBytesPerSec: 2 * 1024 * 1024, sizeBytes: 67000000 };
    }
  });
  assert.equal(fastCnb.chosenSource, 'cnb');
  assert.equal(fastCnb.ordered[0].id, 'cnb-primary');
  assert.deepEqual(probedIds, ['cnb-primary']);

  // Case 2: CNB is slow (50 KB/s) and GitHub is faster (800 KB/s) -> switches to GitHub!
  const slowCnb = await resolveBestUpdateMirrors(cnb, gh, {
    probeFn: async (m) =>
      m.id === 'cnb-primary'
        ? { ok: true, speedBytesPerSec: 50 * 1024, sizeBytes: 67000000 }
        : { ok: true, speedBytesPerSec: 800 * 1024, sizeBytes: 67000000 }
  });
  assert.equal(slowCnb.chosenSource, 'github');
  assert.equal(slowCnb.ordered[0].id, 'github-fallback');

  // Case 3: CNB fails -> switches to GitHub!
  const deadCnb = await resolveBestUpdateMirrors(cnb, gh, {
    probeFn: async (m) =>
      m.id === 'cnb-primary'
        ? { ok: false, speedBytesPerSec: 0, error: 'timeout' }
        : { ok: true, speedBytesPerSec: 500 * 1024, sizeBytes: 67000000 }
  });
  assert.equal(deadCnb.chosenSource, 'github');
  assert.equal(deadCnb.ordered[0].id, 'github-fallback');

  const assets = [
    { name: 'XiaoGuo-MacUSB-1.2.3-Win7-11-Setup.exe', browser_download_url: 'https://example/win.exe' },
    { name: 'XiaoGuo-MacUSB-1.2.3-macOS-arm64.dmg', browser_download_url: 'https://example/arm64.dmg' },
    { name: 'XiaoGuo-MacUSB-1.2.3-macOS-x64.dmg', browser_download_url: 'https://example/x64.dmg' }
  ];
  assert.equal(selectReleaseAsset(assets, 'win32', 'x64').name, 'XiaoGuo-MacUSB-1.2.3-Win7-11-Setup.exe');
  assert.equal(selectReleaseAsset(assets, 'darwin', 'arm64').name, 'XiaoGuo-MacUSB-1.2.3-macOS-arm64.dmg');
  assert.equal(selectReleaseAsset(assets, 'darwin', 'x64').name, 'XiaoGuo-MacUSB-1.2.3-macOS-x64.dmg');
});

test('Windows disk detector excludes C: system drive and preferred data drive picks D/E/F/G', async () => {
  if (process.platform !== 'win32') return;
  const disks = await listExternalDisks();
  assert.ok(Array.isArray(disks));
  for (const d of disks) {
    assert.equal(d.isExternal, true);
    assert.equal((d.driveLetters || []).includes('C:'), false);
  }
  const preferred = await pickPreferredWindowsDataDrive(['D:', 'E:', 'F:', 'G:']);
  if (preferred) {
    assert.ok(['D:', 'E:', 'F:', 'G:'].includes(preferred.letter));
  }
});
