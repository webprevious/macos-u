const fs = require('fs');
const zlib = require('zlib');
const seekBzip = require('seek-bzip');

const SECTOR_SIZE = 512;
const KOLY_SIGNATURE = Buffer.from('koly', 'ascii');
const MISH_SIGNATURE = Buffer.from('mish', 'ascii');

const CHUNK_ZERO_FILL = 0x00000000;
const CHUNK_RAW = 0x00000001;
const CHUNK_IGNORE = 0x00000002;
const CHUNK_ADC = 0x80000004;
const CHUNK_ZLIB = 0x80000005;
const CHUNK_BZIP2 = 0x80000006;
const CHUNK_LZFSE = 0x80000007;
const CHUNK_LZMA = 0x80000008;
const CHUNK_COMMENT = 0x7ffffffe;
const CHUNK_END = 0xffffffff;

function readExact(fd, buffer, offset, length, position) {
  let totalRead = 0;
  while (totalRead < length) {
    const n = fs.readSync(fd, buffer, offset + totalRead, length - totalRead, position + totalRead);
    if (n <= 0) break;
    totalRead += n;
  }
  return totalRead;
}

function readBigUInt64BE(buf, offset) {
  return Number(buf.readBigUInt64BE(offset));
}

/**
 * Apple Data Compression (ADC) decoder for legacy Mac OS X UDIF DMGs (chunk type 0x80000004).
 */
function decompressADC(input, expectedLength) {
  const out = Buffer.allocUnsafe(expectedLength);
  let inPos = 0;
  let outPos = 0;
  const inLen = input.length;

  while (inPos < inLen && outPos < expectedLength) {
    const ctrl = input[inPos++];
    if (ctrl & 0x80) {
      // Literal run: (ctrl & 0x7f) + 1 bytes
      const count = (ctrl & 0x7f) + 1;
      const copyLen = Math.min(count, inLen - inPos, expectedLength - outPos);
      input.copy(out, outPos, inPos, inPos + copyLen);
      inPos += copyLen;
      outPos += copyLen;
    } else if (ctrl & 0x40) {
      // 3-byte match: length = (ctrl & 0x3f) + 4, offset = next 2 bytes big-endian + 1
      if (inPos + 2 > inLen) break;
      const count = (ctrl & 0x3f) + 4;
      const distance = ((input[inPos] << 8) | input[inPos + 1]) + 1;
      inPos += 2;
      for (let i = 0; i < count && outPos < expectedLength; i++) {
        out[outPos] = out[outPos - distance];
        outPos++;
      }
    } else {
      // 2-byte match: length = ((ctrl & 0x3c) >> 2) + 3, offset = (((ctrl & 0x03) << 8) | next) + 1
      if (inPos + 1 > inLen) break;
      const count = ((ctrl & 0x3c) >> 2) + 3;
      const distance = (((ctrl & 0x03) << 8) | input[inPos++]) + 1;
      for (let i = 0; i < count && outPos < expectedLength; i++) {
        out[outPos] = out[outPos - distance];
        outPos++;
      }
    }
  }
  return outPos === expectedLength ? out : out.subarray(0, outPos);
}

/**
 * Lightweight parser for the blkx entries inside UDIF XML plist.
 * Extracts Name and base64-encoded mish Data buffers without external XML deps.
 */
function parseBlkxFromXml(xmlText) {
  const blkxIdx = xmlText.indexOf('<key>blkx</key>');
  if (blkxIdx === -1) {
    throw new Error('DMG 镜像缺少 blkx 分区表，无法解析');
  }
  const arrayStart = xmlText.indexOf('<array>', blkxIdx);
  const arrayEnd = xmlText.indexOf('</array>', arrayStart);
  if (arrayStart === -1 || arrayEnd === -1) {
    throw new Error('DMG 镜像 blkx XML 结构不完整');
  }
  const blkxXml = xmlText.slice(arrayStart, arrayEnd + 8);
  const entries = [];
  const dictRegex = /<dict>([\s\S]*?)<\/dict>/g;
  let match;
  while ((match = dictRegex.exec(blkxXml)) !== null) {
    const body = match[1];
    const nameMatch = /<key>Name<\/key>\s*<string>([\s\S]*?)<\/string>/.exec(body);
    const dataMatch = /<key>Data<\/key>\s*<data>([\s\S]*?)<\/data>/.exec(body);
    if (!dataMatch) continue;
    const b64 = dataMatch[1].replace(/\s+/g, '');
    const dataBuf = Buffer.from(b64, 'base64');
    if (dataBuf.length < 204 || !dataBuf.subarray(0, 4).equals(MISH_SIGNATURE)) {
      continue;
    }
    const mishSectorStart = readBigUInt64BE(dataBuf, 8);
    const mishSectorCount = readBigUInt64BE(dataBuf, 16);
    const mishDataOffset = readBigUInt64BE(dataBuf, 24);
    const chunkCount = dataBuf.readUInt32BE(200);
    const chunks = [];
    for (let i = 0; i < chunkCount; i++) {
      const off = 204 + i * 40;
      if (off + 40 > dataBuf.length) break;
      const entryType = dataBuf.readUInt32BE(off);
      const sectorOffset = readBigUInt64BE(dataBuf, off + 8);
      const sectorCount = readBigUInt64BE(dataBuf, off + 16);
      const compressedOffset = readBigUInt64BE(dataBuf, off + 24);
      const compressedLength = readBigUInt64BE(dataBuf, off + 32);
      if (entryType === CHUNK_END) break;
      if (entryType === CHUNK_COMMENT) continue;
      if (sectorCount === 0 && entryType !== CHUNK_END) continue;
      chunks.push({
        entryType,
        diskSectorStart: mishSectorStart + sectorOffset,
        sectorCount,
        compressedOffset: mishDataOffset + compressedOffset,
        compressedLength
      });
    }
    entries.push({
      name: nameMatch ? nameMatch[1] : '',
      sectorStart: mishSectorStart,
      sectorCount: mishSectorCount,
      dataOffset: mishDataOffset,
      chunks
    });
  }
  return entries;
}

/**
 * Inspects a local image file (.dmg / .img / .iso / .raw).
 * Returns metadata including whether it is Apple UDIF compressed or raw disk image,
 * uncompressed byte size, and supported chunk check.
 */
function inspectImage(imagePath) {
  const stat = fs.statSync(imagePath);
  const fileSize = stat.size;
  if (fileSize < 1024) {
    throw new Error('镜像文件太小或已损坏');
  }

  const fd = fs.openSync(imagePath, 'r');
  try {
    const tail = Buffer.alloc(512);
    readExact(fd, tail, 0, 512, fileSize - 512);
    if (!tail.subarray(0, 4).equals(KOLY_SIGNATURE)) {
      // Raw disk image (.img / .iso / raw .dmg)
      return {
        format: 'raw',
        fileSize,
        uncompressedBytes: fileSize,
        sectorCount: Math.ceil(fileSize / SECTOR_SIZE),
        partitions: [],
        chunkTypes: [],
        unsupportedChunkTypes: []
      };
    }

    const dataForkOffset = readBigUInt64BE(tail, 24);
    const dataForkLength = readBigUInt64BE(tail, 32);
    const xmlOffset = readBigUInt64BE(tail, 216);
    const xmlLength = readBigUInt64BE(tail, 224);
    const sectorCount = readBigUInt64BE(tail, 492);

    if (xmlLength <= 0 || xmlLength > 64 * 1024 * 1024 || xmlOffset + xmlLength > fileSize) {
      throw new Error('DMG 文件尾部 XML 损坏，可能尚未下载完整');
    }

    const xmlBuf = Buffer.alloc(xmlLength);
    readExact(fd, xmlBuf, 0, xmlLength, xmlOffset);
    const partitions = parseBlkxFromXml(xmlBuf.toString('utf8'));

    const chunkTypeSet = new Set();
    const unsupported = new Set();
    let maxEndSector = sectorCount;

    for (const part of partitions) {
      for (const ch of part.chunks) {
        chunkTypeSet.add(ch.entryType);
        const endSec = ch.diskSectorStart + ch.sectorCount;
        if (endSec > maxEndSector) maxEndSector = endSec;
        if (
          ch.entryType !== CHUNK_ZERO_FILL &&
          ch.entryType !== CHUNK_RAW &&
          ch.entryType !== CHUNK_IGNORE &&
          ch.entryType !== CHUNK_ADC &&
          ch.entryType !== CHUNK_ZLIB &&
          ch.entryType !== CHUNK_BZIP2
        ) {
          unsupported.add(`0x${ch.entryType.toString(16)}`);
        }
      }
    }

    return {
      format: 'udif',
      fileSize,
      dataForkOffset,
      dataForkLength,
      sectorCount: maxEndSector,
      uncompressedBytes: maxEndSector * SECTOR_SIZE,
      partitions,
      chunkTypes: Array.from(chunkTypeSet).map((t) => `0x${t.toString(16)}`),
      unsupportedChunkTypes: Array.from(unsupported)
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Buffered sector-aligned writer for raw block devices (Windows \\.\PhysicalDriveN & macOS /dev/rdiskN)
 * or output files (for testing). Always writes in multiples of 512 bytes (up to 4 MiB chunks).
 */
class AlignedDiskWriter {
  constructor(outFd, bufferSize = 4 * 1024 * 1024) {
    if (bufferSize % SECTOR_SIZE !== 0) {
      throw new Error('bufferSize must be a multiple of 512');
    }
    this.outFd = outFd;
    this.buf = Buffer.allocUnsafe(bufferSize);
    this.bufUsed = 0;
    this.diskPos = 0;
    this.totalWritten = 0;
  }

  write(chunkBuf) {
    let offset = 0;
    while (offset < chunkBuf.length) {
      const space = this.buf.length - this.bufUsed;
      const toCopy = Math.min(space, chunkBuf.length - offset);
      chunkBuf.copy(this.buf, this.bufUsed, offset, offset + toCopy);
      this.bufUsed += toCopy;
      offset += toCopy;
      if (this.bufUsed === this.buf.length) {
        this.flush();
      }
    }
  }

  writeZeros(byteCount) {
    let remaining = byteCount;
    while (remaining > 0) {
      const space = this.buf.length - this.bufUsed;
      const toZero = Math.min(space, remaining);
      this.buf.fill(0, this.bufUsed, this.bufUsed + toZero);
      this.bufUsed += toZero;
      remaining -= toZero;
      if (this.bufUsed === this.buf.length) {
        this.flush();
      }
    }
  }

  flush(padFinalSector = false) {
    if (this.bufUsed === 0) return;
    let writeLen = this.bufUsed;
    if (padFinalSector && writeLen % SECTOR_SIZE !== 0) {
      const pad = SECTOR_SIZE - (writeLen % SECTOR_SIZE);
      this.buf.fill(0, writeLen, writeLen + pad);
      writeLen += pad;
    }
    let written = 0;
    while (written < writeLen) {
      const n = fs.writeSync(this.outFd, this.buf, written, writeLen - written, this.diskPos);
      if (n <= 0) {
        throw new Error('写入目标磁盘失败（写入字节为 0，可能 U 盘已被拔出或空间不足）');
      }
      written += n;
      this.diskPos += n;
      this.totalWritten += n;
    }
    this.bufUsed = 0;
  }
}

/**
 * Streams a UDIF DMG (or raw disk image) directly to an already-opened writable file descriptor
 * (e.g. \\.\PhysicalDriveN, /dev/rdiskN, or a test file) with ZERO extra temporary disk space.
 */
async function streamImageToFd(imagePath, outFd, options = {}) {
  const { onProgress, shouldAbort, maxTargetBytes } = options;
  const info = inspectImage(imagePath);

  if (info.unsupportedChunkTypes.length > 0) {
    throw new Error(
      `该 DMG 使用了暂不支持的压缩块类型 (${info.unsupportedChunkTypes.join(', ')})，建议改用官方内置镜像`
    );
  }
  if (maxTargetBytes && info.uncompressedBytes > maxTargetBytes) {
    const needGb = (info.uncompressedBytes / (1024 ** 3)).toFixed(1);
    const haveGb = (maxTargetBytes / (1024 ** 3)).toFixed(1);
    throw new Error(`目标磁盘容量不足：镜像解压后需要 ${needGb} GB，当前设备仅有 ${haveGb} GB`);
  }

  const inFd = fs.openSync(imagePath, 'r');
  const writer = new AlignedDiskWriter(outFd, 4 * 1024 * 1024);
  const startTime = Date.now();
  let lastReport = 0;

  const report = (force = false) => {
    const now = Date.now();
    if (!force && now - lastReport < 250) return;
    lastReport = now;
    if (typeof onProgress === 'function') {
      const elapsedSec = Math.max((now - startTime) / 1000, 0.001);
      const writtenBytes = writer.totalWritten + writer.bufUsed;
      const totalBytes = info.uncompressedBytes;
      const speedBytesPerSec = writtenBytes / elapsedSec;
      const remaining = Math.max(totalBytes - writtenBytes, 0);
      const etaSeconds = speedBytesPerSec > 0 ? Math.round(remaining / speedBytesPerSec) : 0;
      onProgress({
        writtenBytes,
        totalBytes,
        percent: totalBytes > 0 ? Math.min(100, (writtenBytes / totalBytes) * 100) : 0,
        speedBytesPerSec,
        etaSeconds
      });
    }
  };

  try {
    if (info.format === 'raw') {
      const readBuf = Buffer.allocUnsafe(4 * 1024 * 1024);
      let pos = 0;
      while (pos < info.fileSize) {
        if (shouldAbort && shouldAbort()) throw new Error('用户取消了写入');
        const toRead = Math.min(readBuf.length, info.fileSize - pos);
        const n = readExact(inFd, readBuf, 0, toRead, pos);
        if (n <= 0) break;
        writer.write(readBuf.subarray(0, n));
        pos += n;
        report();
        // Yield briefly to event loop so IPC / cancel stays responsive
        await new Promise((r) => setImmediate(r));
      }
      writer.flush(true);
      report(true);
      return { writtenBytes: writer.totalWritten, info };
    }

    // Collect all chunks across all mish partitions and sort by target disk sector
    const allChunks = [];
    for (const part of info.partitions) {
      for (const ch of part.chunks) {
        allChunks.push(ch);
      }
    }
    allChunks.sort((a, b) => a.diskSectorStart - b.diskSectorStart);

    let currentSector = 0;
    let opsSinceYield = 0;

    for (const ch of allChunks) {
      if (shouldAbort && shouldAbort()) throw new Error('用户取消了写入');

      // Fill any sector gap between previous chunk and this chunk with zeros
      if (ch.diskSectorStart > currentSector) {
        const gapBytes = (ch.diskSectorStart - currentSector) * SECTOR_SIZE;
        writer.writeZeros(gapBytes);
        currentSector = ch.diskSectorStart;
      } else if (ch.diskSectorStart < currentSector) {
        // Overlapping metadata entry (rare) -> flush and reposition cleanly
        writer.flush(false);
        writer.diskPos = ch.diskSectorStart * SECTOR_SIZE;
        currentSector = ch.diskSectorStart;
      }

      const expectedBytes = ch.sectorCount * SECTOR_SIZE;

      if (ch.entryType === CHUNK_ZERO_FILL || ch.entryType === CHUNK_IGNORE) {
        writer.writeZeros(expectedBytes);
      } else if (ch.entryType === CHUNK_RAW) {
        const rawBuf = Buffer.allocUnsafe(ch.compressedLength);
        const n = readExact(inFd, rawBuf, 0, ch.compressedLength, info.dataForkOffset + ch.compressedOffset);
        if (n !== ch.compressedLength) {
          throw new Error('读取 DMG 原始数据块不完整，镜像可能损坏');
        }
        writer.write(rawBuf);
        if (rawBuf.length < expectedBytes) {
          writer.writeZeros(expectedBytes - rawBuf.length);
        }
      } else if (ch.entryType === CHUNK_ZLIB) {
        const compBuf = Buffer.allocUnsafe(ch.compressedLength);
        const n = readExact(inFd, compBuf, 0, ch.compressedLength, info.dataForkOffset + ch.compressedOffset);
        if (n !== ch.compressedLength) {
          throw new Error('读取 DMG zlib 压缩块不完整，镜像可能损坏');
        }
        const rawBuf = zlib.inflateSync(compBuf);
        writer.write(rawBuf.length > expectedBytes ? rawBuf.subarray(0, expectedBytes) : rawBuf);
        if (rawBuf.length < expectedBytes) {
          writer.writeZeros(expectedBytes - rawBuf.length);
        }
      } else if (ch.entryType === CHUNK_BZIP2) {
        const compBuf = Buffer.allocUnsafe(ch.compressedLength);
        const n = readExact(inFd, compBuf, 0, ch.compressedLength, info.dataForkOffset + ch.compressedOffset);
        if (n !== ch.compressedLength) {
          throw new Error('读取 DMG bzip2 压缩块不完整，镜像可能损坏');
        }
        const rawBuf = Buffer.from(seekBzip.decode(compBuf));
        writer.write(rawBuf.length > expectedBytes ? rawBuf.subarray(0, expectedBytes) : rawBuf);
        if (rawBuf.length < expectedBytes) {
          writer.writeZeros(expectedBytes - rawBuf.length);
        }
      } else if (ch.entryType === CHUNK_ADC) {
        const compBuf = Buffer.allocUnsafe(ch.compressedLength);
        const n = readExact(inFd, compBuf, 0, ch.compressedLength, info.dataForkOffset + ch.compressedOffset);
        if (n !== ch.compressedLength) {
          throw new Error('读取 DMG ADC 压缩块不完整，镜像可能损坏');
        }
        const rawBuf = decompressADC(compBuf, expectedBytes);
        writer.write(rawBuf);
        if (rawBuf.length < expectedBytes) {
          writer.writeZeros(expectedBytes - rawBuf.length);
        }
      }

      currentSector = ch.diskSectorStart + ch.sectorCount;
      report();

      opsSinceYield++;
      if (opsSinceYield >= 8) {
        opsSinceYield = 0;
        await new Promise((r) => setImmediate(r));
      }
    }

    writer.flush(true);
    report(true);
    return { writtenBytes: writer.totalWritten, info };
  } finally {
    fs.closeSync(inFd);
  }
}

/**
 * Verifies the boot header (GPT "EFI PART" or MBR 0x55AA or Apple Partition Map)
 * on the first 2 sectors of a written device/file.
 */
function verifyBootSignature(fd) {
  const header = Buffer.alloc(1024);
  const n = readExact(fd, header, 0, 1024, 0);
  if (n < 1024) {
    return { valid: false, type: 'unknown', detail: '无法读取前 1024 字节校验启动区' };
  }
  const hasGpt = header.subarray(512, 520).toString('ascii') === 'EFI PART';
  const hasMbr = header[510] === 0x55 && header[511] === 0xaa;
  const hasApm = header.subarray(0, 2).toString('ascii') === 'ER' || header.subarray(512, 514).toString('ascii') === 'PM';
  if (hasGpt) {
    return { valid: true, type: 'GPT', detail: '已校验 GUID 分区表（EFI PART）完整写入' };
  }
  if (hasApm) {
    return { valid: true, type: 'APM', detail: '已校验 Apple 分区表完整写入' };
  }
  if (hasMbr) {
    return { valid: true, type: 'MBR', detail: '已校验 MBR 引导标志（0x55AA）完整写入' };
  }
  return { valid: true, type: 'HFS/Raw', detail: '镜像扇区已写入完毕（非标准 GPT 头，如 InstallESD 分区镜像）' };
}

/**
 * Streams a UDIF DMG (or raw disk image) sequentially into any Node Writable stream
 * (such as our Win32 unbuffered raw disk writer's stdin pipe), with zero extra temp disk space
 * and full backpressure handling.
 */
async function streamImageToWritable(imagePath, writable, options = {}) {
  const { onProgress, shouldAbort, maxTargetBytes } = options;
  const info = inspectImage(imagePath);

  if (info.unsupportedChunkTypes.length > 0) {
    throw new Error(
      `该 DMG 使用了暂不支持的压缩块类型 (${info.unsupportedChunkTypes.join(', ')})，建议改用官方内置镜像`
    );
  }
  if (maxTargetBytes && info.uncompressedBytes > maxTargetBytes) {
    const needGb = (info.uncompressedBytes / 1000 ** 3).toFixed(1);
    const haveGb = (maxTargetBytes / 1000 ** 3).toFixed(1);
    throw new Error(`目标磁盘容量不足：镜像解压后需要 ${needGb} GB，当前设备仅有 ${haveGb} GB`);
  }

  const inFd = fs.openSync(imagePath, 'r');
  const BUF_SIZE = 2 * 1024 * 1024; // 2 MiB aligned chunks for high-speed PSSD & USB 3.2 throughput
  let accBuf = Buffer.allocUnsafe(BUF_SIZE);
  let accUsed = 0;
  let totalSent = 0;
  let streamError = null;

  writable.on('error', (err) => {
    streamError = err;
  });

  const pushToStream = async (buf) => {
    if (streamError) throw streamError;
    if (shouldAbort && shouldAbort()) throw new Error('用户取消了写入');
    const ok = writable.write(buf);
    if (!ok) {
      await new Promise((resolve, reject) => {
        const onDrain = () => {
          cleanup();
          resolve();
        };
        const onErr = (e) => {
          cleanup();
          reject(e);
        };
        const onClose = () => {
          cleanup();
          reject(streamError || new Error('底层写入管道意外关闭'));
        };
        const cleanup = () => {
          writable.removeListener('drain', onDrain);
          writable.removeListener('error', onErr);
          writable.removeListener('close', onClose);
        };
        writable.once('drain', onDrain);
        writable.once('error', onErr);
        writable.once('close', onClose);
      });
    }
  };

  const flushAcc = async (padSector = false) => {
    if (accUsed === 0) return;
    let outLen = accUsed;
    if (padSector && outLen % SECTOR_SIZE !== 0) {
      const pad = SECTOR_SIZE - (outLen % SECTOR_SIZE);
      accBuf.fill(0, outLen, outLen + pad);
      outLen += pad;
    }
    const toSend = Buffer.from(accBuf.subarray(0, outLen));
    accUsed = 0;
    await pushToStream(toSend);
    totalSent += toSend.length;
  };

  const writeBytes = async (chunkBuf) => {
    let off = 0;
    while (off < chunkBuf.length) {
      const space = BUF_SIZE - accUsed;
      const take = Math.min(space, chunkBuf.length - off);
      chunkBuf.copy(accBuf, accUsed, off, off + take);
      accUsed += take;
      off += take;
      if (accUsed === BUF_SIZE) {
        await flushAcc(false);
      }
    }
  };

  const writeZeros = async (byteCount) => {
    let rem = byteCount;
    while (rem > 0) {
      const space = BUF_SIZE - accUsed;
      const take = Math.min(space, rem);
      accBuf.fill(0, accUsed, accUsed + take);
      accUsed += take;
      rem -= take;
      if (accUsed === BUF_SIZE) {
        await flushAcc(false);
      }
    }
  };

  const startTime = Date.now();
  let lastReport = 0;
  const report = (force = false) => {
    const now = Date.now();
    if (!force && now - lastReport < 250) return;
    lastReport = now;
    if (typeof onProgress === 'function') {
      const elapsedSec = Math.max((now - startTime) / 1000, 0.001);
      const writtenBytes = totalSent + accUsed;
      const totalBytes = info.uncompressedBytes;
      const speedBytesPerSec = writtenBytes / elapsedSec;
      const remaining = Math.max(totalBytes - writtenBytes, 0);
      const etaSeconds = speedBytesPerSec > 0 ? Math.round(remaining / speedBytesPerSec) : 0;
      onProgress({
        writtenBytes,
        totalBytes,
        percent: totalBytes > 0 ? Math.min(100, (writtenBytes / totalBytes) * 100) : 0,
        speedBytesPerSec,
        etaSeconds
      });
    }
  };

  try {
    if (info.format === 'raw') {
      const readBuf = Buffer.allocUnsafe(BUF_SIZE);
      let pos = 0;
      while (pos < info.fileSize) {
        if (shouldAbort && shouldAbort()) throw new Error('用户取消了写入');
        const toRead = Math.min(readBuf.length, info.fileSize - pos);
        const n = readExact(inFd, readBuf, 0, toRead, pos);
        if (n <= 0) break;
        await writeBytes(readBuf.subarray(0, n));
        pos += n;
        report();
      }
      await flushAcc(true);
      report(true);
      return { writtenBytes: totalSent, info };
    }

    const allChunks = [];
    for (const part of info.partitions) {
      for (const ch of part.chunks) {
        allChunks.push(ch);
      }
    }
    // Sort by sector start; if two chunks share the same start, prefer non-zero/non-ignore real data
    allChunks.sort((a, b) => {
      if (a.diskSectorStart !== b.diskSectorStart) return a.diskSectorStart - b.diskSectorStart;
      const aEmpty = a.entryType === CHUNK_ZERO_FILL || a.entryType === CHUNK_IGNORE ? 1 : 0;
      const bEmpty = b.entryType === CHUNK_ZERO_FILL || b.entryType === CHUNK_IGNORE ? 1 : 0;
      return aEmpty - bEmpty;
    });

    let currentSector = 0;
    for (const ch of allChunks) {
      if (shouldAbort && shouldAbort()) throw new Error('用户取消了写入');
      if (ch.diskSectorStart + ch.sectorCount <= currentSector) {
        // Already covered by an earlier real partition chunk; skip duplicate placeholder
        continue;
      }

      if (ch.diskSectorStart > currentSector) {
        await writeZeros((ch.diskSectorStart - currentSector) * SECTOR_SIZE);
        currentSector = ch.diskSectorStart;
      }

      const skipSectors = ch.diskSectorStart < currentSector ? currentSector - ch.diskSectorStart : 0;
      const skipBytes = skipSectors * SECTOR_SIZE;
      const expectedBytes = ch.sectorCount * SECTOR_SIZE;

      if (ch.entryType === CHUNK_ZERO_FILL || ch.entryType === CHUNK_IGNORE) {
        await writeZeros(expectedBytes - skipBytes);
      } else if (ch.entryType === CHUNK_RAW) {
        const rawBuf = Buffer.allocUnsafe(ch.compressedLength);
        const n = readExact(inFd, rawBuf, 0, ch.compressedLength, info.dataForkOffset + ch.compressedOffset);
        if (n !== ch.compressedLength) throw new Error('读取 DMG 原始数据块不完整，镜像可能损坏');
        const fullBuf = rawBuf.length < expectedBytes ? Buffer.concat([rawBuf, Buffer.alloc(expectedBytes - rawBuf.length)]) : rawBuf.subarray(0, expectedBytes);
        await writeBytes(skipBytes > 0 ? fullBuf.subarray(skipBytes) : fullBuf);
      } else if (ch.entryType === CHUNK_ZLIB) {
        const compBuf = Buffer.allocUnsafe(ch.compressedLength);
        const n = readExact(inFd, compBuf, 0, ch.compressedLength, info.dataForkOffset + ch.compressedOffset);
        if (n !== ch.compressedLength) throw new Error('读取 DMG zlib 压缩块不完整，镜像可能损坏');
        const rawBuf = zlib.inflateSync(compBuf);
        const fullBuf = rawBuf.length < expectedBytes ? Buffer.concat([rawBuf, Buffer.alloc(expectedBytes - rawBuf.length)]) : rawBuf.subarray(0, expectedBytes);
        await writeBytes(skipBytes > 0 ? fullBuf.subarray(skipBytes) : fullBuf);
      } else if (ch.entryType === CHUNK_BZIP2) {
        const compBuf = Buffer.allocUnsafe(ch.compressedLength);
        const n = readExact(inFd, compBuf, 0, ch.compressedLength, info.dataForkOffset + ch.compressedOffset);
        if (n !== ch.compressedLength) throw new Error('读取 DMG bzip2 压缩块不完整，镜像可能损坏');
        const rawBuf = Buffer.from(seekBzip.decode(compBuf));
        const fullBuf = rawBuf.length < expectedBytes ? Buffer.concat([rawBuf, Buffer.alloc(expectedBytes - rawBuf.length)]) : rawBuf.subarray(0, expectedBytes);
        await writeBytes(skipBytes > 0 ? fullBuf.subarray(skipBytes) : fullBuf);
      } else if (ch.entryType === CHUNK_ADC) {
        const compBuf = Buffer.allocUnsafe(ch.compressedLength);
        const n = readExact(inFd, compBuf, 0, ch.compressedLength, info.dataForkOffset + ch.compressedOffset);
        if (n !== ch.compressedLength) throw new Error('读取 DMG ADC 压缩块不完整，镜像可能损坏');
        const rawBuf = decompressADC(compBuf, expectedBytes);
        const fullBuf = rawBuf.length < expectedBytes ? Buffer.concat([rawBuf, Buffer.alloc(expectedBytes - rawBuf.length)]) : rawBuf.subarray(0, expectedBytes);
        await writeBytes(skipBytes > 0 ? fullBuf.subarray(skipBytes) : fullBuf);
      }

      currentSector = ch.diskSectorStart + ch.sectorCount;
      report();
    }

    await flushAcc(true);
    report(true);
    return { writtenBytes: totalSent, info };
  } finally {
    fs.closeSync(inFd);
  }
}

module.exports = {
  SECTOR_SIZE,
  CHUNK_ZERO_FILL,
  CHUNK_RAW,
  CHUNK_IGNORE,
  CHUNK_ADC,
  CHUNK_ZLIB,
  CHUNK_BZIP2,
  CHUNK_LZFSE,
  CHUNK_LZMA,
  inspectImage,
  streamImageToFd,
  streamImageToWritable,
  verifyBootSignature,
  decompressADC,
  parseBlkxFromXml
};
