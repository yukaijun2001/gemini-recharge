import { inspectUpstreamUrl, loopbackAllowed, parseOriginAllowlist, safeUpstreamRequest } from '../utils/safe-url.js';

const TG_BOT_TOKEN_RE = /^[0-9]{5,16}:[A-Za-z0-9_-]{8,64}$/;
const TG_CHAT_RE = /^(?:-?\d{1,20}|@[A-Za-z][A-Za-z0-9_]{3,31})$/;

export const TG_URL_CODES = {
  blocked: 'TG_API_BLOCKED',
  invalid: 'TG_API_INVALID',
  redirect: 'TG_REDIRECT_BLOCKED',
  unreachable: 'TG_UNREACHABLE',
  tooLarge: 'TG_RESPONSE_TOO_LARGE',
  blockedMessage: 'Telegram API 地址未通过安全校验（仅允许受控 HTTPS 接口，禁止内网和未授权域名）',
  invalidMessage: 'Telegram API 地址格式无效',
  redirectMessage: 'Telegram API 返回了重定向，已拒绝跟随',
  unreachableMessage: '无法连接 Telegram',
  timeoutMessage: '无法连接 Telegram（超时）',
  tooLargeMessage: 'Telegram 响应超出大小限制'
};

export function allowedTelegramOrigins(allowlist = []) {
  const configured = parseOriginAllowlist(allowlist);
  // When no allowlist is configured in the admin UI, allow any
  // public HTTPS Telegram-compatible endpoint. safe-url still rejects
  // loopback, private, link-local and metadata addresses and validates DNS at
  // request time. An explicit UI allowlist switches back to strict mode.
  if (configured.length === 0) return new Set();
  const origins = new Set(['https://api.telegram.org', ...configured]);
  return origins;
}

export function normalizeBotToken(raw) {
  const token = String(raw ?? '').trim();
  return TG_BOT_TOKEN_RE.test(token) ? token : '';
}

export function inspectTelegramApiBase(raw, { allowLoopback = false, allowlist = [] } = {}) {
  return inspectUpstreamUrl(String(raw || 'https://api.telegram.org').trim(), {
    allowLoopback,
    allowedOrigins: allowedTelegramOrigins(allowlist),
    codes: TG_URL_CODES
  });
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export class TelegramNotifier {
  constructor({ db }) {
    this.db = db;
  }

  async sendRaw({
    botToken,
    chatId,
    threadId = '',
    apiBase = 'https://api.telegram.org',
    text,
    event = 'custom',
    allowLoopback = undefined,
    allowlist = undefined
  }) {
    const rawSettings = this.db?.getRawSettings?.() || {};
    const effLoopback = allowLoopback !== undefined ? Boolean(allowLoopback) : loopbackAllowed(rawSettings);
    const effAllowlist = allowlist !== undefined ? allowlist : (rawSettings.tgApiBaseAllowlist || []);
    const allowedOrigins = allowedTelegramOrigins(effAllowlist);
    const token = normalizeBotToken(botToken);
    const checked = inspectTelegramApiBase(apiBase || 'https://api.telegram.org', {
      allowLoopback: effLoopback,
      allowlist: effAllowlist
    });
    const targets = String(chatId || '').split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
    if (!String(botToken || '').trim() || targets.length === 0) {
      return { ok: false, error: 'TG_NOT_CONFIGURED', message: 'Telegram 机器人或 Chat ID 未配置' };
    }
    if (!token) {
      return { ok: false, error: 'TG_BOT_TOKEN_INVALID', message: 'Telegram Bot Token 格式无效' };
    }
    if (!checked.ok) {
      return { ok: false, error: checked.error, message: checked.message };
    }
    if (targets.some((target) => !TG_CHAT_RE.test(target))) {
      return { ok: false, error: 'TG_CHAT_INVALID', message: 'Telegram Chat ID 格式无效' };
    }
    const encoded = encodeURIComponent(token);
    if (encoded.includes('%2F') || encoded.includes('%5C') || encoded.includes('%2E') || encoded.includes('%3F')) {
      return { ok: false, error: 'TG_BOT_TOKEN_INVALID', message: 'Telegram Bot Token 格式无效' };
    }
    const requestPath = `/bot${token}/sendMessage`;
    let built;
    try {
      built = new URL(requestPath, checked.origin);
    } catch {
      return { ok: false, error: 'TG_BOT_TOKEN_INVALID', message: 'Telegram Bot Token 格式无效' };
    }
    if (built.origin !== checked.origin || built.pathname !== requestPath || built.search || requestPath.includes('..')) {
      return { ok: false, error: 'TG_API_BLOCKED', message: TG_URL_CODES.blockedMessage };
    }
    const results = [];
    for (const target of targets) {
      const payload = {
        chat_id: target,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true
      };
      if (threadId && /^\d+$/.test(String(threadId).trim())) {
        payload.message_thread_id = Number(threadId);
      }
      const res = await safeUpstreamRequest(checked.origin, requestPath, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
        timeoutMs: 12000,
        allowLoopback: effLoopback,
        allowedOrigins,
        codes: TG_URL_CODES
      });
      if (res.text == null) {
        results.push({ target, ok: false, error: res.message || '无法连接 Telegram' });
        continue;
      }
      let data = {};
      try {
        data = res.text ? JSON.parse(res.text) : {};
      } catch {
        data = {};
      }
      const ok = Boolean(res.ok && data.ok);
      const description = typeof data.description === 'string' ? data.description.replace(/\s+/g, ' ').trim().slice(0, 180) : '';
      results.push({ target, ok, error: ok ? null : (description || `HTTP ${res.status}`) });
    }
    const allOk = results.length > 0 && results.every((r) => r.ok);
    this.db.appendTgLog({
      event,
      ok: allOk,
      targets: targets.join(','),
      error: allOk ? '' : results.filter((r) => !r.ok).map((r) => `${r.target}: ${r.error}`).join('; '),
      preview: String(text ?? '').replace(/<[^>]+>/g, '').slice(0, 140)
    });
    return { ok: allOk, results };
  }

  async notify(eventKey, lines) {
    const settings = this.db.getRawSettings();
    if (!settings.tgEnabled || !settings.tgBotToken || !settings.tgChatId) return { skipped: true };
    if (eventKey && settings.tgEvents && settings.tgEvents[eventKey] === false) return { skipped: true };
    const header = `<b>[${escapeHtml(settings.siteName || 'Gemini CDK')}]</b>`;
    const body = [header, ...lines].join('\n');
    return this.sendRaw({
      botToken: settings.tgBotToken,
      chatId: settings.tgChatId,
      threadId: settings.tgThreadId,
      apiBase: settings.tgApiBase,
      text: body,
      event: eventKey || 'notify'
    });
  }

  _formatOrderMeta(order) {
    const svc = order.serviceType === 'gpt' ? 'ChatGPT' : 'Gemini';
    const modeMap = { new: '新购', upgrade_annual: '升级年付', upgrade_ultra: '升级Ultra' };
    const mode = order.serviceType === 'gpt'
      ? '新购'
      : `${modeMap[order.orderMode] || '新购'} · ${order.useExistingCard ? '已有卡' : '新绑卡'}`;
    const last4 = order.boundCardLast4 ? ` · 绑定尾号 <code>${escapeHtml(order.boundCardLast4)}</code>` : '';
    return { svc, mode, last4 };
  }

  notifyOrderCreated(order) {
    const { svc, mode, last4 } = this._formatOrderMeta(order);
    const lines = [
      `🆕 <b>收到新的 ${svc} 订阅开通订单</b>`,
      `订单号：<code>${escapeHtml(order.orderNo)}</code>`,
      `套餐：${escapeHtml(order.planName)} (${escapeHtml(order.upstreamPlanId)}) · ${escapeHtml(mode)}`,
      `账号：<code>${escapeHtml(order.email || '待确认')}</code>`,
      `地区：${escapeHtml(order.countryCode)} · 卡片：<code>${escapeHtml(order.cardMasked || '-')}</code>${last4}`
    ];
    if (order.ownerName) lines.splice(2, 0, `成员：<code>${escapeHtml(order.ownerName)}</code>`);
    if (order.cdkCode) lines.splice(2, 0, `CDK：<code>${escapeHtml(order.cdkCode)}</code>`);
    return this.notify('orderCreated', lines);
  }

  notifyOrderSuccess(order) {
    const { svc, mode, last4 } = this._formatOrderMeta(order);
    const lines = [
      `✅ <b>${svc} 订阅开通成功</b>`,
      `订单号：<code>${escapeHtml(order.orderNo)}</code>`,
      `套餐：${escapeHtml(order.planName)} · ${escapeHtml(mode)}`,
      `账号：<code>${escapeHtml(order.email || '-')}</code>`,
      `地区：${escapeHtml(order.countryCode)} · 卡片：<code>${escapeHtml(order.cardMasked || '-')}</code>${last4}`
    ];
    if (order.ownerName) lines.splice(2, 0, `成员：<code>${escapeHtml(order.ownerName)}</code>`);
    if (order.cdkCode) lines.splice(2, 0, `CDK：<code>${escapeHtml(order.cdkCode)}</code>`);
    return this.notify('orderSuccess', lines);
  }

  notifyOrderFailed(order) {
    const { svc, mode, last4 } = this._formatOrderMeta(order);
    const lines = [
      `❌ <b>${svc} 订阅开通订单执行失败</b>`,
      `订单号：<code>${escapeHtml(order.orderNo)}</code>`,
      `套餐：${escapeHtml(order.planName)} · ${escapeHtml(mode)}`,
      `账号：<code>${escapeHtml(order.email || '-')}</code>`,
      `地区：${escapeHtml(order.countryCode)} · 卡片：<code>${escapeHtml(order.cardMasked || '-')}</code>${last4}${order.cardDeclined ? ' ⚠️ <b>已标记拒付停用</b>' : ''}`,
      `原因：${escapeHtml(order.errorMessage || order.errorCode || '未知错误')}`
    ];
    if (order.ownerName) lines.splice(2, 0, `成员：<code>${escapeHtml(order.ownerName)}</code>`);
    if (order.cdkCode) {
      lines.splice(2, 0, `CDK：<code>${escapeHtml(order.cdkCode)}</code>（${order.cdkRefunded ? '已退回' : '未退回'}）`);
    }
    return this.notify('orderFailed', lines);
  }

  notifyOrderThreeDs(order) {
    const lines = [
      '🔐 <b>发卡行触发 3DS 安全验证（需人工处理）</b>',
      `订单号：<code>${escapeHtml(order.orderNo)}</code>`,
      `套餐：${escapeHtml(order.planName)}`,
      `账号：<code>${escapeHtml(order.email || '-')}</code>`,
      `地区：${escapeHtml(order.countryCode)} · 卡片：<code>${escapeHtml(order.cardMasked || '-')}</code>`,
      '请尽快登录管理后台「开通订单」点击【人工 3DS 验证】完成发卡行验证并继续订阅付款。'
    ];
    if (order.ownerName) lines.splice(2, 0, `成员：<code>${escapeHtml(order.ownerName)}</code>`);
    if (order.cdkCode) lines.splice(2, 0, `CDK：<code>${escapeHtml(order.cdkCode)}</code>`);
    return this.notify('orderThreeDs', lines);
  }

  notifyOrderRegionLock(order) {
    const locked = order.lockedRegion || order.regionConfirm?.lockedRegion || '未知';
    const lines = [
      '🌍 <b>订阅订单遇到支付锁区（已卡单待审批）</b>',
      `订单号：<code>${escapeHtml(order.orderNo)}</code>`,
      `套餐：${escapeHtml(order.planName)}`,
      `账号：<code>${escapeHtml(order.email || '-')}</code>`,
      `下单地区：<b>${escapeHtml(order.countryCode)}</b> → 实际支付锁区：<b>${escapeHtml(locked)}</b>`,
      `卡片：<code>${escapeHtml(order.cardMasked || '-')}</code>`,
      `该账号仅允许在锁定地区 <b>${escapeHtml(locked)}</b> 提交订阅付款，请登录管理后台「开通订单」点击【锁区审批】选择继续执行或取消订单。`
    ];
    if (order.ownerName) lines.splice(2, 0, `成员：<code>${escapeHtml(order.ownerName)}</code>`);
    if (order.cdkCode) lines.splice(2, 0, `CDK：<code>${escapeHtml(order.cdkCode)}</code>`);
    return this.notify('orderRegionLock', lines);
  }

  notifyLowCard(stats, threshold) {
    return this.notify('lowCard', [
      '⚠️ <b>卡池余量告警</b>',
      `当前可用卡片：<b>${stats.active}</b> 张，总剩余可用次数：<b>${stats.remainingUses}</b> 次（阈值 ≤ ${threshold}）`,
      '请及时前往后台「卡池管理」补充新卡。'
    ]);
  }

  notifyLowCdk(unusedCount, threshold) {
    return this.notify('lowCdk', [
      '⚠️ <b>CDK 库存告警</b>',
      `当前未使用有效 CDK 仅剩：<b>${unusedCount}</b> 个（阈值 ≤ ${threshold}）`,
      '请及时前往后台「CDK 管理」批量生成。'
    ]);
  }

  notifyAdminLogin({ username, ip, ua, via2fa }) {
    return this.notify('adminLogin', [
      '🔐 <b>后台管理员登录通知</b>',
      `账号：<code>${escapeHtml(username)}</code>`,
      `2FA 校验：${via2fa ? '✅ 已通过 TOTP/恢复码' : '未启用'}`,
      `来源 IP：<code>${escapeHtml(ip || 'unknown')}</code>`,
      `客户端：${escapeHtml(String(ua || '').slice(0, 100))}`
    ]);
  }
}
