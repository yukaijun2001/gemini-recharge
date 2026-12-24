const BRANDS = [
  { brand: 'visa', pattern: /^4\d{12}(\d{3})?$/ },
  { brand: 'mastercard', pattern: /^(5[1-5]\d{14}|2(2[2-9]\d{12}|[3-6]\d{13}|7[01]\d{12}|720\d{12}))$/ },
  { brand: 'amex', pattern: /^3[47]\d{13}$/ },
  { brand: 'jcb', pattern: /^(35\d{14}|2131\d{11}|1800\d{11})$/ },
  { brand: 'discover', pattern: /^(6011\d{12}|65\d{14}|64[4-9]\d{13})$/ },
  { brand: 'unionpay', pattern: /^62\d{14,17}$/ },
  { brand: 'diners', pattern: /^(30[0-5]\d{11}|36\d{12}|38\d{12}|39[0135]\d{11})$/ }
];

export function normalizeCardNumber(value) {
  return String(value || '').replace(/[\s-]/g, '');
}

export function luhnValid(digits) {
  if (!/^\d{12,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    let digit = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

export function detectBrand(digits) {
  for (const entry of BRANDS) {
    if (entry.pattern.test(digits)) return entry.brand;
  }
  return 'unknown';
}

export function parseExpiry(raw) {
  const text = String(raw || '').trim().replace(/\s/g, '');
  let month = '';
  let year = '';
  const slash = text.match(/^(\d{1,2})[/\-.](\d{2}|\d{4})$/);
  if (slash) {
    month = slash[1].padStart(2, '0');
    year = slash[2].length === 2 ? `20${slash[2]}` : slash[2];
  } else if (/^\d{4}$/.test(text)) {
    month = text.slice(0, 2);
    year = `20${text.slice(2)}`;
  } else if (/^\d{6}$/.test(text)) {
    month = text.slice(0, 2);
    year = `20${text.slice(4)}`;
  }
  const m = Number(month);
  const y = Number(year);
  if (!m || m < 1 || m > 12 || !y || y < 2000 || y > 2100) return null;
  const endOfMonth = new Date(Date.UTC(y, m, 1) - 1);
  return {
    mm: month,
    yy: year.slice(2),
    year,
    exp: `${month}/${year.slice(2)}`,
    expired: endOfMonth.getTime() < Date.now()
  };
}

export function validateCardInput(input) {
  const number = normalizeCardNumber(input?.number);
  const cvv = String(input?.cvv || '').replace(/\D/g, '');
  const expiry = parseExpiry(input?.exp);
  const brand = detectBrand(number);
  const errors = [];

  if (!number) errors.push('卡号不能为空');
  else if (!luhnValid(number)) errors.push('卡号未通过 Luhn 校验');
  else if (brand === 'unknown') errors.push(`BIN ${number.slice(0, 6)} 不属于已知卡组织`);

  if (!expiry) errors.push('有效期格式错误（应为 MM/YY，如 08/29）');
  else if (expiry.expired) errors.push(`卡片已过期（${expiry.exp}）`);

  const expectedCvv = brand === 'amex' ? 4 : 3;
  if (cvv.length !== expectedCvv) errors.push(`CVV 需为 ${expectedCvv} 位`);

  const country = String(input?.country || 'ANY').trim().toUpperCase() || 'ANY';
  if (country !== 'ANY' && !/^[A-Z]{2}$/.test(country)) {
    errors.push('国家代码需为两位字母（如 JP/US）或 ANY');
  }

  return {
    ok: errors.length === 0,
    errors,
    card: {
      number,
      cvv,
      exp: expiry ? expiry.exp : '',
      brand,
      bin: number.slice(0, 6),
      last4: number.slice(-4),
      holder: String(input?.holder || '').trim(),
      country,
      address1: String(input?.address1 || '').trim(),
      address2: String(input?.address2 || '').trim(),
      city: String(input?.city || '').trim(),
      region: String(input?.region || '').trim(),
      postal: String(input?.postal || '').trim(),
      phone: String(input?.phone || '').trim(),
      groupTag: String(input?.groupTag || 'default').trim() || 'default',
      // 一卡一用：卡池中每张卡固定仅可用 1 次，用过 1 次后自动禁用
      maxUses: 1,
      cooldownSec: Math.max(0, Math.min(86400, Number(input?.cooldownSec || 0))),
      note: String(input?.note || '').trim()
    }
  };
}

/**
 * 解析批量导入文本：
 * 每行支持：卡号|MM/YY|CVV|持卡人|国家|最大次数|分组|备注
 * 也支持：卡号 MM/YY CVV（空格分隔）、卡号|MM|YY|CVV|... 或逗号 / 制表符分隔
 */
export function parseBatchCards(rawText, defaults = {}) {
  const lines = String(rawText || '').split(/\r?\n/);
  const items = [];
  const errors = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx].trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const parts = /[|,\t]/.test(line)
      ? line.split(/[|,\t]+/).map((s) => s.trim())
      : line.split(/\s+/);
    let number = parts[0] || '';
    let exp = parts[1] || '';
    let cvv = parts[2] || '';
    let restStart = 3;

    // 兼容 卡号|MM|YY|CVV 格式
    if (/^\d{1,2}$/.test(parts[1] || '') && /^\d{2,4}$/.test(parts[2] || '') && /^\d{3,4}$/.test(parts[3] || '')) {
      exp = `${parts[1].padStart(2, '0')}/${parts[2].slice(-2)}`;
      cvv = parts[3];
      restStart = 4;
    }

    const holder = parts[restStart] || defaults.holder || '';
    const country = (parts[restStart + 1] || defaults.country || 'ANY').toUpperCase();
    // 保留旧导入列位兼容性（第 6 列为旧次数列），统一固定为一卡一用（1 次）
    const maxUses = 1;
    const groupTag = parts[restStart + 3] || defaults.groupTag || 'default';
    const note = parts[restStart + 4] || defaults.note || '';

    const checked = validateCardInput({
      number,
      exp,
      cvv,
      holder,
      country,
      maxUses,
      groupTag,
      cooldownSec: defaults.cooldownSec || 0,
      note
    });
    if (!checked.ok) {
      errors.push({ line: idx + 1, raw: `${number.slice(0, 6)}****`, errors: checked.errors });
    } else {
      items.push(checked.card);
    }
  }
  return { items, errors };
}

export function maskCardSummary(card) {
  return `${String(card.brand || 'CARD').toUpperCase()} ${card.bin || '******'}••••${card.last4 || '****'} (${card.exp || '--/--'})`;
}
