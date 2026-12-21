import zlib from 'node:zlib';
import { readZipEntries } from './extension-zip.js';
import { validateCardInput } from './card.js';

const MAX_SHEET_BYTES = 10 * 1024 * 1024;
const MAX_SHEET_ROWS = 5000;

function decodeXmlEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, ent) => {
    if (ent === 'amp') return '&';
    if (ent === 'lt') return '<';
    if (ent === 'gt') return '>';
    if (ent === 'quot') return '"';
    if (ent === 'apos') return "'";
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      const cp = parseInt(ent.slice(2), 16);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    }
    if (ent.startsWith('#')) {
      const cp = parseInt(ent.slice(1), 10);
      return Number.isFinite(cp) ? String.fromCodePoint(cp) : '';
    }
    return '';
  });
}

function colLettersToIndex(letters) {
  let idx = 0;
  const up = String(letters || '').toUpperCase();
  for (let i = 0; i < up.length; i += 1) {
    idx = idx * 26 + (up.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

function inflateZipEntry(entry) {
  if (entry.method === 0) return Buffer.from(entry.compressedData);
  if (entry.method === 8) return zlib.inflateRawSync(entry.compressedData);
  throw new Error(`UNSUPPORTED_ZIP_METHOD_${entry.method}`);
}

function parseSharedStringsXml(xml) {
  const out = [];
  for (const siMatch of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
    const inner = siMatch[1];
    const parts = [];
    for (const tMatch of inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
      parts.push(decodeXmlEntities(tMatch[1]));
    }
    out.push(parts.join(''));
  }
  return out;
}

function resolveFirstWorksheetPath(entries) {
  const byName = new Map(entries.map((e) => [e.name.replace(/^\/+/, ''), e]));
  const wbEntry = byName.get('xl/workbook.xml');
  const relsEntry = byName.get('xl/_rels/workbook.xml.rels');
  if (wbEntry && relsEntry) {
    try {
      const wbXml = inflateZipEntry(wbEntry).toString('utf8');
      const relsXml = inflateZipEntry(relsEntry).toString('utf8');
      const sheetMatch = wbXml.match(/<sheet\b[^>]*\br:id="([^"]+)"/i);
      if (sheetMatch) {
        const rid = sheetMatch[1];
        for (const rel of relsXml.matchAll(/<Relationship\b([^>]+)\/?>/gi)) {
          const attrs = rel[1];
          const idM = attrs.match(/\bId="([^"]+)"/i);
          const targetM = attrs.match(/\bTarget="([^"]+)"/i);
          if (idM && targetM && idM[1] === rid) {
            const target = targetM[1].replace(/^\/+/, '');
            const full = target.startsWith('xl/') ? target : `xl/${target}`;
            if (byName.has(full)) return full;
          }
        }
      }
    } catch { /* fallback below */ }
  }
  const sheets = entries
    .map((e) => e.name.replace(/^\/+/, ''))
    .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(n))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return sheets[0] || '';
}

function parseXlsxRows(buffer) {
  const entries = readZipEntries(buffer);
  const byName = new Map(entries.map((e) => [e.name.replace(/^\/+/, ''), e]));
  const sheetPath = resolveFirstWorksheetPath(entries);
  if (!sheetPath || !byName.has(sheetPath)) {
    throw new Error('XLSX_WORKSHEET_NOT_FOUND');
  }

  let sharedStrings = [];
  if (byName.has('xl/sharedStrings.xml')) {
    sharedStrings = parseSharedStringsXml(inflateZipEntry(byName.get('xl/sharedStrings.xml')).toString('utf8'));
  }

  const sheetXml = inflateZipEntry(byName.get(sheetPath)).toString('utf8');
  const rows = [];
  for (const rowMatch of sheetXml.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/g)) {
    if (rows.length >= MAX_SHEET_ROWS) break;
    const rowAttrs = rowMatch[1];
    const rowInner = rowMatch[2];
    const rowNumMatch = rowAttrs.match(/\br="(\d+)"/);
    const rowNumber = rowNumMatch ? Number(rowNumMatch[1]) : (rows.length + 1);
    const cells = [];
    let seqCol = 0;

    for (const cellMatch of rowInner.matchAll(/<c\b([^>]*)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cellMatch[1];
      const inner = cellMatch[2] || '';
      const refM = attrs.match(/\br="([A-Za-z]+)\d+"/);
      const colIdx = refM ? colLettersToIndex(refM[1]) : seqCol;
      seqCol = colIdx + 1;

      const typeM = attrs.match(/\bt="([^"]+)"/);
      const cellType = typeM ? typeM[1] : '';
      let val = '';

      if (cellType === 's') {
        const vM = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const sIdx = vM ? Number(vM[1].trim()) : -1;
        val = sIdx >= 0 && sIdx < sharedStrings.length ? sharedStrings[sIdx] : '';
      } else if (cellType === 'inlineStr') {
        const tParts = [];
        for (const tM of inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) {
          tParts.push(decodeXmlEntities(tM[1]));
        }
        val = tParts.join('');
      } else {
        const vM = inner.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        val = vM ? decodeXmlEntities(vM[1]) : '';
      }

      while (cells.length <= colIdx) cells.push('');
      cells[colIdx] = String(val || '').trim();
    }

    if (cells.some((c) => c !== '')) {
      rows.push({ rowNumber, cells });
    }
  }
  return rows;
}

function parseDelimitedLine(line, delimiter) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"') {
        if (line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      out.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function parseCsvRows(buffer) {
  let text = buffer.toString('utf8').replace(/^\uFEFF/, '');
  const rawLines = text.split(/\r?\n/);
  const firstNonEmpty = rawLines.find((l) => l.trim().length > 0) || '';
  const candidates = ['\t', ',', ';', '|'];
  let delimiter = ',';
  let bestCount = 0;
  for (const sep of candidates) {
    const cnt = firstNonEmpty.split(sep).length - 1;
    if (cnt > bestCount) {
      bestCount = cnt;
      delimiter = sep;
    }
  }
  const rows = [];
  for (let i = 0; i < rawLines.length && rows.length < MAX_SHEET_ROWS; i += 1) {
    const line = rawLines[i];
    if (!line.trim()) continue;
    const cells = parseDelimitedLine(line, delimiter);
    if (cells.some((c) => c !== '')) {
      rows.push({ rowNumber: i + 1, cells });
    }
  }
  return rows;
}

function normalizeHeader(cell) {
  return String(cell || '')
    .toLowerCase()
    .replace(/[\s_\-()（）[\]【】:/\\]+/g, '')
    .trim();
}

function isCardNumberHeader(norm) {
  if (!norm) return false;
  if (/状态|币种|余额|时间|日期|别名|分组|备注|安全码|校验|cvv|cvc|csc|exp|valid/.test(norm)) return false;
  return /^(?:卡号|银行卡号|虚拟卡号|信用卡号|借记卡号|cardnumber|cardno|cardnum|pan|card)$/.test(norm)
    || norm.includes('卡号')
    || norm.includes('cardnumber')
    || norm.includes('cardno');
}

function isExpiryHeader(norm) {
  if (!norm) return false;
  if (/开卡|创建|更新|激活|注册|open|create|update/.test(norm)) return false;
  return /^(?:过期时间|有效期|有效日期|到期时间|到期日|到期年月|失效时间|失效日期|expiredate|expirydate|expirationdate|expiration|expiry|expire|expdate|validthru|validuntil|mmyy|exp)$/.test(norm)
    || norm.includes('过期时间')
    || norm.includes('有效期')
    || norm.includes('到期日')
    || norm.includes('到期时间')
    || norm.includes('expiry')
    || norm.includes('expiration')
    || norm.includes('validthru');
}

function isExpMonthHeader(norm) {
  return /^(?:有效月|过期月|到期月|月份|expmonth|expirymonth|month|mm)$/.test(norm);
}

function isExpYearHeader(norm) {
  return /^(?:有效年|过期年|到期年|年份|expyear|expiryyear|year|yy|yyyy)$/.test(norm);
}

function isCvvHeader(norm) {
  if (!norm) return false;
  return /^(?:cvv|cvv2|cvc|cvc2|csc|安全码|卡安全码|校验码|背面码|securitycode|seccode)$/.test(norm)
    || norm.includes('cvv')
    || norm.includes('cvc')
    || norm.includes('安全码');
}

function detectColumnsFromHeader(rows) {
  const limit = Math.min(rows.length, 5);
  for (let r = 0; r < limit; r += 1) {
    const cells = rows[r].cells;
    let numberIdx = -1;
    let expIdx = -1;
    let expMonthIdx = -1;
    let expYearIdx = -1;
    let cvvIdx = -1;

    for (let c = 0; c < cells.length; c += 1) {
      const norm = normalizeHeader(cells[c]);
      if (numberIdx < 0 && isCardNumberHeader(norm)) numberIdx = c;
      else if (expIdx < 0 && isExpiryHeader(norm)) expIdx = c;
      else if (cvvIdx < 0 && isCvvHeader(norm)) cvvIdx = c;
      else if (expMonthIdx < 0 && isExpMonthHeader(norm)) expMonthIdx = c;
      else if (expYearIdx < 0 && isExpYearHeader(norm)) expYearIdx = c;
    }

    const hasExp = expIdx >= 0 || (expMonthIdx >= 0 && expYearIdx >= 0);
    if (numberIdx >= 0 && hasExp && cvvIdx >= 0) {
      return {
        headerRowIndex: r,
        numberIdx,
        expIdx,
        expMonthIdx,
        expYearIdx,
        cvvIdx,
        detectedColumns: {
          number: cells[numberIdx] || `列 ${numberIdx + 1}`,
          exp: expIdx >= 0
            ? (cells[expIdx] || `列 ${expIdx + 1}`)
            : `${cells[expMonthIdx] || ''} / ${cells[expYearIdx] || ''}`,
          cvv: cells[cvvIdx] || `列 ${cvvIdx + 1}`
        }
      };
    }
  }
  return null;
}

function detectColumnsHeaderless(rows) {
  const first = rows[0]?.cells || [];
  let numberIdx = -1;
  let expIdx = -1;
  let cvvIdx = -1;
  for (let c = 0; c < first.length; c += 1) {
    const raw = String(first[c] || '').trim();
    const digits = raw.replace(/[\s-]/g, '');
    if (numberIdx < 0 && /^\d{12,19}$/.test(digits)) {
      numberIdx = c;
    } else if (expIdx < 0 && (/^\d{1,2}[/\-.]\d{2,4}$/.test(raw) || /^\d{4}[/\-.]\d{1,2}(?:[/\-.]\d{1,2})?$/.test(raw))) {
      expIdx = c;
    } else if (cvvIdx < 0 && /^\d{3,4}$/.test(raw)) {
      cvvIdx = c;
    }
  }
  if (numberIdx >= 0 && expIdx >= 0 && cvvIdx >= 0) {
    return {
      headerRowIndex: -1,
      numberIdx,
      expIdx,
      expMonthIdx: -1,
      expYearIdx: -1,
      cvvIdx,
      detectedColumns: {
        number: `第 ${numberIdx + 1} 列`,
        exp: `第 ${expIdx + 1} 列`,
        cvv: `第 ${cvvIdx + 1} 列`
      }
    };
  }
  return null;
}

function normalizeSheetExpiry(rawVal, monthVal = '', yearVal = '') {
  if (monthVal || yearVal) {
    const mm = String(monthVal || '').replace(/\D/g, '').padStart(2, '0');
    const yyRaw = String(yearVal || '').replace(/\D/g, '');
    const yy = yyRaw.length === 4 ? yyRaw.slice(2) : yyRaw.padStart(2, '0');
    if (mm && yy) return `${mm}/${yy}`;
  }
  const raw = String(rawVal || '').trim();
  if (!raw) return '';

  // YYYY-MM-DD / YYYY/MM/DD / YYYY-MM / YYYY/MM
  const ymd = raw.match(/^(\d{4})[/\-.](\d{1,2})(?:[/\-.]\d{1,2})?(?:\s.*)?$/);
  if (ymd) {
    return `${ymd[2].padStart(2, '0')}/${ymd[1].slice(2)}`;
  }

  // MM/YY, M/YY, MM/YYYY, MM-YY, MM.YY
  const my = raw.match(/^(\d{1,2})[/\-.](\d{2}|\d{4})$/);
  if (my) {
    const yy = my[2].length === 4 ? my[2].slice(2) : my[2];
    return `${my[1].padStart(2, '0')}/${yy}`;
  }

  // Excel serial date number (e.g. 47360 -> 2029-08-30)
  if (/^\d{5}(?:\.\d+)?$/.test(raw)) {
    const serial = Number(raw);
    if (serial >= 36526 && serial <= 73050) {
      const ms = Date.UTC(1899, 11, 30) + Math.round(serial) * 86400 * 1000;
      const dt = new Date(ms);
      const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
      const yy = String(dt.getUTCFullYear()).slice(2);
      return `${mm}/${yy}`;
    }
  }

  return raw;
}

function normalizeSheetCvv(rawVal) {
  const cleaned = String(rawVal || '').trim().replace(/\D/g, '');
  // 若 Excel 将 3 位数字安全码的前导 0 去掉（如 042 -> 42），补回 3 位
  if (cleaned.length > 0 && cleaned.length < 3) {
    return cleaned.padStart(3, '0');
  }
  return cleaned;
}

function isZipBuffer(buf) {
  return Buffer.isBuffer(buf)
    && buf.length >= 22
    && buf[0] === 0x50
    && buf[1] === 0x4b
    && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07);
}

/**
 * 解析上传的卡池表格（支持 .xlsx / .csv / .tsv / .txt），仅提取：卡号、有效期、安全码（CVV）。
 */
export function parseCardSpreadsheet(buffer, filename = '') {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return { ok: false, status: 400, error: 'EMPTY_FILE', message: '上传的表格文件为空' };
  }
  if (buffer.length > MAX_SHEET_BYTES) {
    return { ok: false, status: 413, error: 'FILE_TOO_LARGE', message: '表格文件超出 10MB 上限' };
  }

  const lowerName = String(filename || '').toLowerCase();
  if (lowerName.endsWith('.xls') && !isZipBuffer(buffer)) {
    return {
      ok: false,
      status: 400,
      error: 'LEGACY_XLS_UNSUPPORTED',
      message: '暂不支持旧版二进制 .xls，请另存为 .xlsx 或 .csv 后上传'
    };
  }

  let rows;
  try {
    rows = isZipBuffer(buffer) ? parseXlsxRows(buffer) : parseCsvRows(buffer);
  } catch (err) {
    return {
      ok: false,
      status: 400,
      error: 'SHEET_PARSE_FAILED',
      message: `表格解析失败：${err?.message || '文件格式损坏或不支持'}`
    };
  }

  if (!rows.length) {
    return { ok: false, status: 400, error: 'SHEET_EMPTY', message: '表格中未读取到任何数据行' };
  }

  const mapping = detectColumnsFromHeader(rows) || detectColumnsHeaderless(rows);
  if (!mapping) {
    const sampleHeaders = (rows[0]?.cells || []).filter(Boolean).slice(0, 10).join('、') || '无';
    return {
      ok: false,
      status: 400,
      error: 'COLUMNS_NOT_FOUND',
      message: `未自动识别到「卡号 / 有效期(过期时间) / 安全码(CVV)」列（首行列名：${sampleHeaders}）`
    };
  }

  const dataRows = rows.slice(mapping.headerRowIndex + 1);
  const lines = [];
  const items = [];
  const errors = [];

  for (const row of dataRows) {
    const rawNumber = String(row.cells[mapping.numberIdx] || '').trim();
    const rawExp = mapping.expIdx >= 0 ? String(row.cells[mapping.expIdx] || '').trim() : '';
    const rawMonth = mapping.expMonthIdx >= 0 ? String(row.cells[mapping.expMonthIdx] || '').trim() : '';
    const rawYear = mapping.expYearIdx >= 0 ? String(row.cells[mapping.expYearIdx] || '').trim() : '';
    const rawCvv = String(row.cells[mapping.cvvIdx] || '').trim();

    if (!rawNumber && !rawExp && !rawCvv) continue;

    if (/e\+\d+$/i.test(rawNumber)) {
      errors.push({
        line: row.rowNumber,
        raw: rawNumber,
        errors: ['卡号在表格中被转成科学计数法，请将卡号列设为文本格式']
      });
      continue;
    }

    const exp = normalizeSheetExpiry(rawExp, rawMonth, rawYear);
    const cvv = normalizeSheetCvv(rawCvv);
    const checked = validateCardInput({
      number: rawNumber,
      exp,
      cvv,
      maxUses: 1
    });

    if (!checked.ok) {
      const digits = rawNumber.replace(/\D/g, '');
      errors.push({
        line: row.rowNumber,
        raw: digits ? `${digits.slice(0, 6)}****` : '(空)',
        errors: checked.errors
      });
    } else {
      items.push({
        number: checked.card.number,
        exp: checked.card.exp,
        cvv: checked.card.cvv
      });
      lines.push(`${checked.card.number}|${checked.card.exp}|${checked.card.cvv}`);
    }
  }

  return {
    ok: true,
    filename: String(filename || 'cards.xlsx'),
    totalRows: dataRows.length,
    validCount: lines.length,
    errorCount: errors.length,
    detectedColumns: mapping.detectedColumns,
    lines,
    items,
    errors: errors.slice(0, 50)
  };
}
