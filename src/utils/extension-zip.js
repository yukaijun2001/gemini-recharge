import zlib from 'node:zlib';

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function findEocdOffset(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) return -1;
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (
      buf[i] === 0x50
      && buf[i + 1] === 0x4b
      && buf[i + 2] === 0x05
      && buf[i + 3] === 0x06
    ) {
      const commentLen = buf.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buf.length) return i;
    }
  }
  return -1;
}

export function readZipEntries(buf) {
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset < 0) throw new Error('ZIP_EOCD_NOT_FOUND');
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > eocdOffset) throw new Error('ZIP_CD_OUT_OF_BOUNDS');

  const entries = [];
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > cdOffset + cdSize || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error('ZIP_CD_CORRUPT');
    }
    const versionMadeBy = buf.readUInt16LE(pos + 4);
    const versionNeeded = buf.readUInt16LE(pos + 6);
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const modTime = buf.readUInt16LE(pos + 12);
    const modDate = buf.readUInt16LE(pos + 14);
    const entryCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const intAttr = buf.readUInt16LE(pos + 36);
    const extAttr = buf.readUInt32LE(pos + 38);
    const localOffset = buf.readUInt32LE(pos + 42);

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('ZIP_LOCAL_HEADER_CORRUPT');
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buf.length) throw new Error('ZIP_DATA_OUT_OF_BOUNDS');

    const compressedData = buf.subarray(dataStart, dataEnd);
    entries.push({
      name,
      versionMadeBy,
      versionNeeded,
      flags,
      method,
      modTime,
      modDate,
      crc32: entryCrc,
      compSize,
      uncompSize,
      intAttr,
      extAttr,
      compressedData,
      rawBuffer: null
    });
  }
  return entries;
}

function inflateEntry(entry) {
  if (entry.rawBuffer) return entry.rawBuffer;
  if (entry.method === 0) return Buffer.from(entry.compressedData);
  if (entry.method === 8) return zlib.inflateRawSync(entry.compressedData);
  throw new Error(`ZIP_UNSUPPORTED_METHOD_${entry.method}`);
}

export function writeZipEntries(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    let method = entry.method;
    let compBuf = entry.compressedData;
    let entryCrc = entry.crc32;
    let uncompSize = entry.uncompSize;
    const flags = (entry.flags & ~0x0008) | 0x0800; // clear data-descriptor bit, set UTF-8 flag

    if (entry.rawBuffer) {
      const raw = entry.rawBuffer;
      entryCrc = crc32(raw);
      uncompSize = raw.length;
      if (raw.length > 64) {
        const deflated = zlib.deflateRawSync(raw, { level: 6 });
        if (deflated.length < raw.length) {
          method = 8;
          compBuf = deflated;
        } else {
          method = 0;
          compBuf = raw;
        }
      } else {
        method = 0;
        compBuf = raw;
      }
    }

    const versionNeeded = Math.max(20, entry.versionNeeded || 20);
    const versionMadeBy = entry.versionMadeBy || 0x0314;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(versionNeeded, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(entry.modTime || 0, 10);
    lfh.writeUInt16LE(entry.modDate || 0, 12);
    lfh.writeUInt32LE(entryCrc >>> 0, 14);
    lfh.writeUInt32LE(compBuf.length >>> 0, 18);
    lfh.writeUInt32LE(uncompSize >>> 0, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compBuf);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(versionMadeBy, 4);
    cdh.writeUInt16LE(versionNeeded, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(entry.modTime || 0, 12);
    cdh.writeUInt16LE(entry.modDate || 0, 14);
    cdh.writeUInt32LE(entryCrc >>> 0, 16);
    cdh.writeUInt32LE(compBuf.length >>> 0, 20);
    cdh.writeUInt32LE(uncompSize >>> 0, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(entry.intAttr || 0, 36);
    cdh.writeUInt32LE(entry.extAttr || 0, 38);
    cdh.writeUInt32LE(offset >>> 0, 42);

    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function normalizeOrigin(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin;
  } catch {
    return '';
  }
}

function originToChromePatterns(origin) {
  const out = [];
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return out;
    // Chrome MV3 match patterns forbid explicit ports in host_permissions and reject IPv6 literals
    if (!u.hostname || u.hostname.startsWith('[')) return out;
    out.push(`${u.protocol}//${u.hostname}/*`);
    if (u.protocol === 'http:' && u.hostname !== 'localhost' && !/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname)) {
      out.push(`https://${u.hostname}/*`);
    }
  } catch { /* ignore */ }
  return out;
}

function mergeUnique(list, additions) {
  const seen = new Set();
  const out = [];
  for (const item of [...(Array.isArray(list) ? list : []), ...additions]) {
    const clean = String(item || '').trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

const PORT_SAFE_TAB_QUERY_HELPER = `
async function __portalQueryTabsByOrigin(targetOrigin) {
  let pattern = \`\${targetOrigin}/*\`;
  try {
    const u = new URL(targetOrigin);
    if (u.hostname && !u.hostname.startsWith('[')) {
      pattern = \`\${u.protocol}//\${u.hostname}/*\`;
    }
  } catch { /* ignore */ }
  let list = [];
  try {
    list = await chrome.tabs.query({ url: pattern });
  } catch {
    try { list = await chrome.tabs.query({}); } catch { list = []; }
  }
  return list.filter((t) => {
    try { return new URL(t?.url || '').origin === targetOrigin; } catch { return false; }
  });
}
`;

function patchWorkerSource(text) {
  if (!text || text.includes('__portalQueryTabsByOrigin')) return { text, changed: false };
  const p1 = 'await chrome.tabs.query({ url: `${onlyOrigin}/*` })';
  const p2 = 'await chrome.tabs.query({ url: `${origin}/*` })';
  let next = text;
  let changed = false;
  if (next.includes(p1)) {
    next = next.replace(p1, 'await __portalQueryTabsByOrigin(onlyOrigin)');
    changed = true;
  }
  if (next.includes(p2)) {
    next = next.replace(p2, 'await __portalQueryTabsByOrigin(origin)');
    changed = true;
  }
  if (!changed) return { text, changed: false };
  return { text: `${next}\n${PORT_SAFE_TAB_QUERY_HELPER}`, changed: true };
}

/**
 * 动态适配上传的 KC-GPAY-HH 插件压缩包，自动放行当前部署站点的域名/IP 与端口（含 :10007）。
 * 若压缩包不含标准 Chrome manifest.json，则原样返回。
 */
export function adaptExtensionZipBuffer(zipBuffer, { portalOrigin = '', extraOrigins = [], upstreamUrl = '' } = {}) {
  const primaryOrigin = normalizeOrigin(portalOrigin);
  const cleanUpstream = normalizeOrigin(upstreamUrl);
  const allOrigins = [
    primaryOrigin,
    ...(Array.isArray(extraOrigins) ? extraOrigins.map(normalizeOrigin) : []),
    cleanUpstream,
    'http://127.0.0.1',
    'http://localhost'
  ].filter(Boolean);

  if (!primaryOrigin && !allOrigins.length) {
    return { buffer: zipBuffer, adapted: false, origins: [] };
  }

  let entries;
  try {
    entries = readZipEntries(zipBuffer);
  } catch {
    return { buffer: zipBuffer, adapted: false, origins: [] };
  }

  const manifestEntry = entries.find((e) => /(?:^|\/)manifest\.json$/i.test(e.name));
  if (!manifestEntry) {
    return { buffer: zipBuffer, adapted: false, origins: [] };
  }

  const patterns = [];
  for (const origin of allOrigins) {
    patterns.push(...originToChromePatterns(origin));
  }
  const uniquePatterns = mergeUnique([], patterns);
  if (!uniquePatterns.length) {
    return { buffer: zipBuffer, adapted: false, origins: [] };
  }

  let modified = false;

  // 1. Patch manifest.json: inject portal host patterns into host_permissions & content_scripts.matches
  try {
    const manifest = JSON.parse(inflateEntry(manifestEntry).toString('utf8'));
    if (manifest && typeof manifest === 'object' && Array.isArray(manifest.content_scripts)) {
      manifest.host_permissions = mergeUnique(manifest.host_permissions, uniquePatterns);
      for (const cs of manifest.content_scripts) {
        if (cs && Array.isArray(cs.matches)) {
          cs.matches = mergeUnique(cs.matches, uniquePatterns);
        }
      }
      manifestEntry.rawBuffer = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      modified = true;
    }
  } catch {
    return { buffer: zipBuffer, adapted: false, origins: [] };
  }

  // 2. Patch config.js: set rechargeUrl to current portal origin while preserving upstream serverUrl
  const configEntry = entries.find((e) => /(?:^|\/)config\.js$/i.test(e.name));
  if (configEntry && primaryOrigin) {
    try {
      const cfgText = inflateEntry(configEntry).toString('utf8');
      const m = cfgText.match(/self\.EXTENSION_CONFIG\s*=\s*(\{[\s\S]*?\})\s*;?/);
      if (m) {
        const cfg = JSON.parse(m[1]);
        if (cleanUpstream) cfg.serverUrl = cleanUpstream;
        cfg.rechargeUrl = primaryOrigin;
        cfg.updateUrl = `${primaryOrigin}/api/public/extension/download`;
        cfg.autoMatch = true;
        const patchedCfg = `// Auto-adapted for ${primaryOrigin}\nself.EXTENSION_CONFIG = ${JSON.stringify(cfg, null, 2)};\n`;
        configEntry.rawBuffer = Buffer.from(patchedCfg, 'utf8');
        modified = true;
      }
    } catch { /* keep original config.js if format differs */ }
  }

  // 3. Patch worker.js: fix chrome.tabs.query port matching for non-standard ports like :10007
  const workerEntry = entries.find((e) => /(?:^|\/)worker\.js$/i.test(e.name));
  if (workerEntry) {
    try {
      const workerText = inflateEntry(workerEntry).toString('utf8');
      const res = patchWorkerSource(workerText);
      if (res.changed) {
        workerEntry.rawBuffer = Buffer.from(res.text, 'utf8');
        modified = true;
      }
    } catch { /* ignore */ }
  }

  if (!modified) {
    return { buffer: zipBuffer, adapted: false, origins: [] };
  }

  try {
    const outBuffer = writeZipEntries(entries);
    return { buffer: outBuffer, adapted: true, origins: allOrigins, patterns: uniquePatterns };
  } catch {
    return { buffer: zipBuffer, adapted: false, origins: [] };
  }
}
