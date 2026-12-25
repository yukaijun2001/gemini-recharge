const $ = (id) => document.getElementById(id);

const state = {
  config: null,
  user: null,
  allPlans: [],
  countries: [],
  selectedPlan: null,
  activePlanGroup: '',
  selectedCountry: '',
  slot: null,
  sessionEmail: null,
  activeOrder: null,
  recentOrders: [],
  orderPollTimer: null,
  slotPollTimer: null,
  slotTtlTimer: null,
  slotExpiresAt: 0,
  slotExpired: false,
  slotRecovering: false,
  slotAllocationSeq: 0,
  extConnected: false,
  extInfo: null,
  extPending: new Map(),
  activeAuthMode: 'ext',
  cloudLogin: null,
  activeCloudSession: null,
  cloudWs: null,
  cloudCountdownTimer: null,
  cloudLoginExpiresAt: 0
};

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtTime(iso) {
  if (!iso) return '-';
  try { return new Date(iso).toLocaleString('zh-CN', { hour12: false }); } catch { return iso; }
}

function fmtDuration(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '-';
  const sec = Math.max(0, Math.round(Number(ms) / 1000));
  if (sec < 60) return `${sec} 秒`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return s ? `${m} 分 ${s} 秒` : `${m} 分`;
}

function orderDurationText(order) {
  let ms = order?.durationMs;
  if ((ms === null || ms === undefined) && order?.createdAt) {
    const start = new Date(order.createdAt).getTime();
    const end = ['SUCCESS', 'FAILED', 'CANCELLED'].includes(order.status) && (order.finishedAt || order.updatedAt)
      ? new Date(order.finishedAt || order.updatedAt).getTime()
      : Date.now();
    if (Number.isFinite(start) && Number.isFinite(end)) ms = Math.max(0, end - start);
  }
  const text = fmtDuration(ms);
  return ['PENDING', 'SUBMITTING', 'RUNNING'].includes(order?.status) ? `已用时 ${text}` : text;
}

function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('toast-root').appendChild(el);
  setTimeout(() => el.remove(), 3800);
}

// 低风控节奏开启后提交请求会先进入排队窗口，超过 1.5 秒仍未返回则提示正在排队，避免误以为卡住。
function hintQueuedSubmit(btn, normalLabel) {
  const timer = setTimeout(() => {
    if (btn.disabled) btn.textContent = '正在安全节奏队列中排队，请稍候…';
  }, 1500);
  return () => {
    clearTimeout(timer);
    btn.disabled = false;
    btn.textContent = normalLabel;
  };
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    const nextTarget = encodeURIComponent(location.pathname || '/gemini');
    location.replace(`/admin?next=${nextTarget}`);
    throw new Error(data.message || '请先登录后再使用');
  }
  if (!res.ok) {
    const err = new Error(data.message || data.error || `请求失败 (${res.status})`);
    err.status = res.status;
    err.code = data.error || '';
    throw err;
  }
  return data;
}

// ---------- Extension Bridge (KC-GPAY-HH) ----------
window.addEventListener('message', (e) => {
  if (e.source !== window || e.data?.source !== 'gp-platform-ext') return;
  if (e.data.type === 'GP_EXT_READY') {
    markExtConnected(e.data.payload);
  }
  const resolver = state.extPending.get(e.data.requestId);
  if (resolver) {
    state.extPending.delete(e.data.requestId);
    resolver(e.data.payload);
  }
});

function callExt(type, payload = {}, timeout = 8000) {
  return new Promise((resolve) => {
    const requestId = `req_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const t = setTimeout(() => { state.extPending.delete(requestId); resolve(null); }, timeout);
    state.extPending.set(requestId, (res) => { clearTimeout(t); resolve(res); });
    window.postMessage({ source: 'gp-platform-page', type, requestId, payload }, location.origin);
  });
}

function markExtConnected(info) {
  state.extConnected = true;
  state.extInfo = info || {};
  $('ext-badge').classList.add('connected');
  $('ext-badge-text').textContent = `已连接扩展${info?.version ? ` v${info.version}` : ''}`;
  if ($('ext-card-title')) {
    $('ext-card-title').textContent = `已连接浏览器插件${info?.name ? ` (${info.name})` : ''} · 请点开插件推送账号`;
    $('ext-card-desc').textContent = '请点击浏览器右上角扩展图标，选择要充值的 Google 账号并点击「推送选中账号」，推送后本页自动进入就绪状态。';
  }
}

async function detectExtension() {
  const pong = await callExt('GP_EXT_PING', {}, 1500);
  if (pong?.installed) {
    markExtConnected(pong);
  } else if (!state.extConnected) {
    $('ext-badge-text').textContent = '未检测到插件';
    $('ext-card-title').textContent = '请安装并使用浏览器插件推送登录态';
    $('ext-card-desc').textContent = state.config?.settings?.extensionOnlyAuth === false
      ? '请先下载安装配套插件，登录目标 Google 账号后打开浏览器右上角扩展点击「推送选中账号」；或切换右侧「手动粘贴 Cookie」导入。'
      : (state.user?.role === 'admin'
        ? '请先点击右上角「下载插件」安装本站适配版插件并刷新页面；若已安装上游原版插件但仍提示未检测到，请在「管理后台 → 环境与 2FA」上传该 .zip 后从本站重新下载并加载。'
        : '请先点击右上角「下载插件」安装本站适配版浏览器插件并刷新页面，登录 Google 账号后点开扩展点击「推送选中账号」。');
  }
}

async function scanExtAccounts() {
  if (!state.extConnected) await detectExtension();
  if (!state.extConnected) {
    toast(
      state.config?.settings?.extensionOnlyAuth === false
        ? '未检测到扩展，请安装插件或改用手动粘贴 Cookie'
        : '未检测到浏览器插件，请先下载安装并启用配套插件后重试',
      'bad'
    );
    return;
  }
  const scan = await callExt('GP_EXT_SCAN', {}, 10000);
  const accounts = scan?.accounts || [];
  const box = $('ext-accounts-list');
  box.classList.remove('hidden');
  if (!accounts.length) {
    box.innerHTML = '<div class="account-item"><span class="muted">未在当前浏览器检测到已登录的 Google 账号，请先登录 Google 后点击「重新扫描账号」。</span></div>';
    return;
  }
  box.innerHTML = accounts.map((acc) => {
    const email = typeof acc === 'string' ? acc : (acc.email || acc.name || '');
    return `<div class="account-item">
      <div>
        <strong class="mono">${esc(email)}</strong>
        <div class="muted" style="font-size:12px;">浏览器已登录账号</div>
      </div>
      <button class="btn btn-primary btn-sm" data-sync-email="${esc(email)}" type="button">一键授权此账号</button>
    </div>`;
  }).join('');
}

// ---------- UI Navigation & Stepper ----------
function switchView(view) {
  document.querySelectorAll('.nav-tab').forEach((b) => {
    const active = b.dataset.view === view;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  ['redeem', 'lookup', 'guide'].forEach((v) => $(`view-${v}`).classList.toggle('hidden', v !== view));
  if (view === 'lookup') {
    loadRecentOrders();
  }
}

function setStep(stepNum) {
  if (stepNum !== 2) {
    stopSlotPolling();
    stopSlotTtlTimer();
    $('session-slot-ttl')?.classList.add('hidden');
  }
  [1, 2, 3].forEach((n) => {
    const el = document.querySelector(`.step[data-step="${n}"]`);
    el.classList.toggle('active', n === stepNum);
    el.classList.toggle('done', n < stepNum);
    $(`panel-step-${n}`).classList.toggle('hidden', n !== stepNum);
  });
  if (stepNum !== 2 && location.search) {
    try { history.replaceState(null, '', location.pathname); } catch { /* ignore */ }
  }
  window.LeiBoxUI?.syncAllGlassTabs?.();
}

// ---------- Render Helpers ----------
function getSupportContactInfo() {
  const raw = String(state.config?.settings?.supportContact || '').trim();
  if (!raw) return null;
  const href = /^https?:\/\//i.test(raw) ? raw : `https://t.me/${raw.replace(/^@/, '')}`;
  return { raw, href };
}

function renderOrderCard(order) {
  const isAwaitingLogin = Boolean(order.awaitingLogin || (order.status === 'RUNNING' && order.stage === 'AWAITING_LOGIN'));
  const isAwaiting3ds = Boolean(order.awaiting3ds || (order.status === 'RUNNING' && order.stage === 'AWAITING_3DS'));
  const isAwaitingRegion = Boolean(order.awaitingRegionConfirm || (order.status === 'RUNNING' && order.stage === 'AWAITING_REGION_CONFIRM'));
  const is3dsFailed = Boolean(order.status === 'FAILED' && (order.threeDsSupportRequired || /3DS/i.test(`${order.errorCode || ''} ${order.errorMessage || ''}`)));
  const isCardVerificationFailure = Boolean(order.status === 'FAILED' && order.inspectionKind === 'card-payment');
  const needsInspectionActions = is3dsFailed || isCardVerificationFailure;
  const canReopenCloud = Boolean(isAwaitingLogin && state.activeCloudSession?.orderNo === order.orderNo && state.activeCloudSession?.wsPath);
  const statusMap = {
    PENDING: { cls: 'pill-warn', text: '排队等待', pct: 20 },
    SUBMITTING: { cls: 'pill-warn', text: '提交中', pct: 30 },
    RUNNING: isAwaitingLogin
      ? { cls: 'pill-warn', text: '等待云端登录 Google 账号', pct: 38 }
      : isAwaitingRegion
        ? { cls: 'pill-warn', text: `支付锁区 (${order.lockedRegion || '待确认'}) · 等待管理员审批`, pct: 55 }
        : isAwaiting3ds
          ? { cls: 'pill-warn', text: '等待人工 3DS 验证', pct: 80 }
          : { cls: 'pill-accent', text: '自动开通中', pct: 65 },
    SUCCESS: { cls: 'pill-ok', text: '开通成功', pct: 100 },
    FAILED: { cls: 'pill-bad', text: '开通失败', pct: 100 },
    CANCELLED: { cls: 'pill-bad', text: '已取消', pct: 100 }
  };
  const meta = statusMap[order.status] || { cls: 'pill-accent', text: order.status, pct: 50 };
  const support = getSupportContactInfo();
  const eventsHtml = (order.events || []).map((ev) => `
    <div class="tl-item">
      <span class="tl-time">${esc(fmtTime(ev.at))}</span>
      <strong>${esc(ev.detail || ev.stage)}</strong>
    </div>
  `).join('');

  const barCls = order.status === 'FAILED' ? 'is-failed' : order.status === 'SUCCESS' ? 'is-success' : '';

  return `
    <div class="order-status-card">
      <div class="order-head">
        <div class="order-head-left">
          <span class="pill ${meta.cls}">${esc(meta.text)}</span>
          <strong class="order-stage-title">${esc(order.stageLabel || meta.text)}</strong>
        </div>
        <span class="muted mono">订单号：${esc(order.orderNo)}</span>
      </div>

      <div class="progress-bar-wrap">
        <div class="progress-bar-fill ${barCls}" style="width:${meta.pct}%;"></div>
      </div>

      <div class="order-grid">
        ${order.cdkCode ? `<div class="order-cell"><span>历史 CDK</span><strong class="mono">${esc(order.cdkCode)}</strong></div>` : ''}
        <div class="order-cell"><span>订阅套餐</span><strong>${esc(order.planName)}</strong></div>
        <div class="order-cell"><span>${order.serviceType === 'gpt' ? 'ChatGPT 账号' : 'Google 账号'}</span><strong class="mono">${esc(order.email || '同步中')}</strong></div>
        <div class="order-cell"><span>开通地区</span><strong>${esc(order.countryName || order.countryCode)}${order.lockedRegion ? `（支付锁区：${esc(order.lockedRegion)}）` : ''}</strong></div>
        ${order.boundCardLast4 ? `<div class="order-cell"><span>绑定卡尾号</span><strong class="mono">•••• ${esc(order.boundCardLast4)}</strong></div>` : ''}
        <div class="order-cell"><span>执行用时</span><strong class="tabular-nums">${esc(orderDurationText(order))}</strong></div>
      </div>

      ${isAwaitingLogin ? `
        <div class="notice-bar is-warn" style="margin-bottom:12px;">
          <div class="three-ds-support-head">
            <span class="notice-tag">等待云端免插件登录</span>
            <strong>请在云端隔离登录窗口中自行输入您的 Google 账号与密码完成登录</strong>
          </div>
          <div>密码仅直接提交至 Google 官方页面，平台不存储您的账号密码；完成登录后将继续开通订阅流程。</div>
          <div class="three-ds-support-actions">
            ${canReopenCloud ? `<button class="btn btn-primary btn-sm" type="button" data-reopen-cloud-login="1">打开 / 继续云端登录窗口</button>` : '<span class="muted">如不小心关闭了当前页面导致窗口断开，可稍后重新发起开通</span>'}
            <a class="btn btn-secondary btn-sm" href="/novnc?scope=${encodeURIComponent(`order:${order.orderNo}`)}" target="_blank" rel="noopener">打开人工验证工作台</a>
          </div>
        </div>
      ` : ''}

      ${isAwaitingRegion ? `
        <div class="notice-bar is-warn" style="margin-bottom:12px;">
          <div class="three-ds-support-head">
            <span class="notice-tag">支付锁区卡单 · ${esc(order.lockedRegion || '已锁区')}</span>
            <strong>检测到您的 Google 账号支付资料已锁定在 ${esc(order.lockedRegion || '其他地区')}，已通知管理员审核是否继续付款</strong>
          </div>
          <div>${esc(order.regionConfirmNotice || `当前账号仅允许在锁定地区 ${order.lockedRegion || ''} 继续提交订阅，订单已暂存卡单等待管理员确认是否继续执行付款，页面将自动更新结果。`)}</div>
          <div class="three-ds-support-actions">
            <button class="btn btn-secondary btn-sm" type="button" data-copy-text="${esc(order.orderNo)}">复制订单号 (${esc(order.orderNo)})</button>
            ${support ? `<a class="btn btn-primary btn-sm" href="${esc(support.href)}" target="_blank" rel="noopener">联系客服确认 (${esc(support.raw)})</a>` : '<span class="muted">请等待管理员后台审批，或联系客服加速处理</span>'}
          </div>
        </div>
      ` : ''}

      ${isAwaiting3ds ? `
        <div class="notice-bar is-warn" style="margin-bottom:12px;">
          <div class="three-ds-support-head">
            <span class="notice-tag">需人工 3DS 验证</span>
            <strong>发卡行触发 3DS 安全验证，请直接打开人工验证工作台完成操作</strong>
          </div>
          <div>${esc(order.threeDsNotice || '点击下方“打开人工验证工作台”，按画面提示完成发卡行验证；完成后系统会自动继续订阅付款，本页面将实时更新结果。')}</div>
          <div class="three-ds-support-actions">
            <a class="btn btn-primary btn-sm" href="/novnc?scope=${encodeURIComponent(`order:${order.orderNo}`)}" target="_blank" rel="noopener">打开人工验证工作台</a>
            <button class="btn btn-secondary btn-sm" type="button" data-copy-text="${esc(order.orderNo)}">复制订单号 (${esc(order.orderNo)})</button>
            ${support ? `<a class="btn btn-ghost btn-sm" href="${esc(support.href)}" target="_blank" rel="noopener">需要协助？联系客服 (${esc(support.raw)})</a>` : ''}
          </div>
        </div>
      ` : ''}

      ${order.status === 'FAILED' ? `
        <div class="notice-bar is-danger ${order.errorCode === 'REGION_LOCKED' || needsInspectionActions ? 'is-warn-tag' : ''}" style="margin-bottom:12px;${needsInspectionActions ? 'flex-direction:column;align-items:flex-start;gap:8px;' : ''}">
          <div class="three-ds-support-head">
            <span class="notice-tag">${order.errorCode === 'REGION_LOCKED' ? `锁区拦截${order.lockedRegion ? ` (${esc(order.lockedRegion)})` : ''}` : (is3dsFailed ? '3DS 验证未完成' : (isCardVerificationFailure ? '卡片验证失败' : '失败原因'))}</span>
            <span>${esc((order.errorMessage || order.stageLabel || order.errorCode || '执行异常').replace(/[（(]\s*不退(?:还)?次数\s*[）)]/g, '').trim())}</span>
          </div>
          ${isCardVerificationFailure ? '<div class="muted" style="font-size:12px;">打开后会进入独立 noVNC 浏览器，不会连接上游原订单画面；请在浏览器内登录同一 Google 账号，查看 Google Pay 的付款资料和活动记录。</div>' : ''}
          ${needsInspectionActions ? `
            <div class="three-ds-support-actions">
              <a class="btn btn-primary btn-sm" href="/novnc?scope=${encodeURIComponent(`order:${order.orderNo}`)}${isCardVerificationFailure ? '&inspect=card-payment' : ''}" target="_blank" rel="noopener">${isCardVerificationFailure ? '打开 noVNC 浏览器检查' : '打开人工验证工作台'}</a>
              <button class="btn btn-secondary btn-sm" type="button" data-copy-text="${esc(order.orderNo)}">复制订单号 (${esc(order.orderNo)})</button>
              ${support ? `<a class="btn btn-ghost btn-sm" href="${esc(support.href)}" target="_blank" rel="noopener">需要协助？联系客服 (${esc(support.raw)})</a>` : ''}
            </div>
          ` : ''}
        </div>
      ` : ''}

      ${order.status === 'SUCCESS' ? `
        <div class="notice-bar is-success" style="margin-bottom:12px;">
          <span class="notice-tag">开通完成</span>
          ${order.serviceType === 'gpt'
            ? '<span>ChatGPT 订阅已成功激活！请前往 <a href="https://chatgpt.com" target="_blank" rel="noopener">chatgpt.com</a> 刷新确认会员权益。</span>'
            : `<span>Google AI 订阅已成功激活${order.autoRenewCancelled ? '（已自动取消次月订阅，到期不会自动扣费）' : ''}！请前往 <a href="https://gemini.google.com" target="_blank" rel="noopener">gemini.google.com</a> 或 <a href="https://one.google.com" target="_blank" rel="noopener">one.google.com</a> 刷新确认会员权益。</span>`
          }
        </div>
      ` : ''}

      <div class="timeline">${eventsHtml || '<div class="muted">等待执行事件...</div>'}</div>
    </div>
  `;
}

// ---------- Flow Actions ----------
function renderCurrentUserUi(user) {
  state.user = user || null;
  const isAdmin = Boolean(user && (user.role === 'admin' || user.isAdmin));
  document.querySelectorAll('[data-admin-only]').forEach((el) => {
    el.classList.toggle('hidden', !isAdmin);
  });
  document.querySelectorAll('[data-member-only]').forEach((el) => {
    el.classList.toggle('hidden', isAdmin);
  });
  if (!user) return;

  const nameEl = $('portal-user-name');
  const roleEl = $('portal-user-role');
  const badgeEl = $('portal-user-badge');
  const quotaBox = $('portal-quota-box');
  const quotaPill = $('portal-quota-pill');

  if (nameEl) nameEl.textContent = user.displayName || user.username || user.name || 'user';
  if (roleEl) {
    roleEl.textContent = isAdmin ? '管理员' : '成员直用';
    roleEl.className = isAdmin ? 'pill pill-ok' : 'pill pill-info';
  }
  badgeEl?.classList.remove('hidden');

  if (isAdmin) {
    quotaBox?.classList.add('hidden');
    if (quotaPill) {
      quotaPill.textContent = '管理员不限次';
      quotaPill.className = 'pill pill-ok';
      quotaPill.classList.remove('hidden');
    }
    return;
  }

  const parts = [];
  if (Number(user.quotaTotal || 0) > 0) {
    const used = Number(user.usage?.consumedTotal || 0);
    const rem = Math.max(0, Number(user.remainingTotal ?? (user.quotaTotal - used)));
    parts.push(`剩余累计 ${rem}/${user.quotaTotal} 次`);
  } else {
    parts.push(`累计已用 ${Number(user.usage?.successTotal || 0)} 次（不限）`);
  }
  if (Number(user.quotaDaily || 0) > 0) {
    const remDaily = Math.max(0, Number(user.remainingDaily ?? (user.quotaDaily - Number(user.usage?.consumedToday || 0))));
    parts.push(`今日剩 ${remDaily}/${user.quotaDaily} 次`);
  }
  const summary = parts.join(' · ');
  if (quotaBox) {
    quotaBox.textContent = summary;
    quotaBox.classList.remove('hidden');
  }
  if (quotaPill) {
    quotaPill.textContent = summary;
    const exhausted = (Number(user.quotaTotal || 0) > 0 && Number(user.remainingTotal || 0) <= 0)
      || (Number(user.quotaDaily || 0) > 0 && Number(user.remainingDaily || 0) <= 0);
    quotaPill.className = exhausted ? 'pill pill-bad' : 'pill pill-info';
    quotaPill.classList.remove('hidden');
  }
}

async function refreshUserQuotaQuietly() {
  try {
    const res = await api('/api/admin/auth/me');
    if (res.user) renderCurrentUserUi(res.user);
  } catch { /* ignore */ }
}

async function loadPublicConfig() {
  try {
    const data = await api('/api/public/config');
    state.config = data;
    state.countries = data.countries || [];
    const s = data.settings || {};
    document.title = s.siteName || 'Google AI 个人订阅开通台';
    $('site-name').textContent = s.siteName || 'Google AI 个人订阅开通台';
    if ($('mobile-site-name')) $('mobile-site-name').textContent = s.siteName || 'Google AI 个人开通台';
    $('site-subtitle').textContent = s.siteSubtitle || '';
    $('footer-copy').textContent = `${s.siteName || 'Google AI 个人订阅开通台'} · 个人直用自动开通工作台`;

    renderCurrentUserUi(data.user || data.admin || null);

    if (s.announcement) {
      $('announcement-text').textContent = s.announcement;
      $('announcement-bar').classList.remove('hidden');
    }
    if (s.extensionDownloadUrl) {
      const isLocalExt = Boolean(s.extensionDownloadIsLocal) || String(s.extensionDownloadUrl).startsWith('/');
      const dlName = s.extensionDownloadFilename || 'kc-gpay-hh-extension.zip';
      for (const el of [$('ext-download-btn'), $('side-ext-download-btn')]) {
        if (!el) continue;
        el.href = s.extensionDownloadUrl;
        if (isLocalExt) {
          el.removeAttribute('target');
          el.setAttribute('download', dlName);
          el.title = '直接下载本站托管的浏览器插件 (.zip)';
        } else {
          el.setAttribute('target', '_blank');
          el.setAttribute('rel', 'noopener noreferrer');
          el.removeAttribute('download');
          el.title = '打开上游工作台下载预配置插件 (.zip)';
        }
        el.classList.remove('hidden');
      }
    }
    if (s.supportContact) {
      $('support-link').href = s.supportContact.startsWith('http') ? s.supportContact : `https://t.me/${s.supportContact.replace(/^@/, '')}`;
      $('support-link').classList.remove('hidden');
    }
    if (s.maintenanceMode) {
      $('maintenance-text').textContent = s.maintenanceMessage || '系统维护中，请稍后再试。';
      $('maintenance-banner').classList.remove('hidden');
    }

    const extOnly = s.extensionOnlyAuth !== false;
    state.cloudLogin = data.cloudLogin || { enabled: false, onlineNodes: 0, freeLoginSlots: 0 };
    const cloudVisible = Boolean(state.cloudLogin?.enabled);
    const tabsWrap = document.querySelector('.auth-mode-tabs');
    const cloudTab = document.querySelector('.auth-tab[data-auth-mode="cloud"]');
    const cookieTab = document.querySelector('.auth-tab[data-auth-mode="cookie"]');
    if (cloudTab) cloudTab.classList.toggle('hidden', !cloudVisible);
    if (cookieTab) cookieTab.classList.toggle('hidden', extOnly);
    const visibleTabCount = 1 + (cloudVisible ? 1 : 0) + (extOnly ? 0 : 1);
    if (tabsWrap) tabsWrap.classList.toggle('is-single', visibleTabCount <= 1);
    if ((state.activeAuthMode === 'cookie' && extOnly) || (state.activeAuthMode === 'cloud' && !cloudVisible)) {
      switchAuthMode('ext');
    } else {
      switchAuthMode(state.activeAuthMode || 'ext');
    }
    if (extOnly && !state.extConnected && $('ext-card-desc')) {
      $('ext-card-desc').textContent = cloudVisible
        ? '请先点击右上角下载安装配套浏览器插件，登录目标 Google 账号后打开浏览器右上角扩展点击「推送选中账号」；也可切换到「云端免插件直登」在手机或任意浏览器直接登录。'
        : '请先点击右上角下载安装配套浏览器插件，登录目标 Google 账号后打开浏览器右上角扩展，选中账号并点击「推送选中账号」。';
    }
    renderCloudLoginUi();

    const plans = data.plans || [];
    state.allPlans = plans;
    renderPlanGroups(plans);
    if (plans.length > 0) {
      const preferred = (state.selectedPlan && plans.find((p) => p.id === state.selectedPlan.id))
        || plans.find((p) => getPlanGroupKey(p) === state.activePlanGroup)
        || plans[0];
      selectPlan(preferred.id, { keepStep: true });
    } else {
      state.selectedPlan = null;
      $('selected-plan-box')?.classList.add('hidden');
      $('empty-plan-notice')?.classList.remove('hidden');
    }
  } catch (err) {
    toast(err.message, 'bad');
  }
}

function getPlanGroupKey(p) {
  if ((p?.serviceType || 'gemini') === 'gpt') return 'gpt';
  if (p?.orderMode && p.orderMode !== 'new') return 'gemini_upgrade';
  return 'gemini_new';
}

function renderPlanGroups(plans) {
  const groupsDef = [
    { key: 'gemini_new', label: 'Gemini 新购' },
    { key: 'gemini_upgrade', label: 'Gemini 升级' },
    { key: 'gpt', label: 'ChatGPT 订阅' }
  ];
  const buckets = new Map();
  for (const g of groupsDef) buckets.set(g.key, []);
  for (const p of plans || []) {
    const key = getPlanGroupKey(p);
    buckets.get(key)?.push(p);
  }
  const activeGroups = groupsDef.filter((g) => (buckets.get(g.key) || []).length > 0);
  const tabsEl = $('plans-group-tabs');
  if (!activeGroups.length) {
    tabsEl?.classList.add('hidden');
    $('plans-strip').innerHTML = '';
    return;
  }
  if (!state.activePlanGroup || !activeGroups.some((g) => g.key === state.activePlanGroup)) {
    state.activePlanGroup = activeGroups[0].key;
  }
  if (tabsEl) {
    if (activeGroups.length > 1) {
      tabsEl.classList.remove('hidden');
      tabsEl.innerHTML = activeGroups.map((g) => {
        const count = buckets.get(g.key).length;
        const isActive = g.key === state.activePlanGroup;
        return `<button class="plan-group-tab ${isActive ? 'active' : ''}" type="button" role="tab" aria-selected="${isActive ? 'true' : 'false'}" data-plan-group="${esc(g.key)}">
          <span>${esc(g.label)}</span>
          <span class="plan-group-count">${count}</span>
        </button>`;
      }).join('');
    } else {
      tabsEl.classList.add('hidden');
    }
  }
  const visiblePlans = buckets.get(state.activePlanGroup) || [];
  $('plans-strip').innerHTML = visiblePlans.map((p) => {
    const selected = state.selectedPlan?.id === p.id;
    const isGpt = (p.serviceType || 'gemini') === 'gpt';
    const serviceLabel = isGpt ? 'ChatGPT' : (p.orderMode && p.orderMode !== 'new' ? 'Gemini 升级' : 'Google AI');
    const metricText = p.displayPrice || p.storage || (isGpt ? 'Plus / Pro' : 'AI Plan');
    const subText = p.displayPrice && p.storage ? p.storage : describePlanMode(p);
    const chipText = selected ? '已选中当前套餐' : (p.badge || (isGpt ? 'Session 直通' : '一键开通'));
    return `
    <button class="plan-mini ${selected ? 'is-selected' : ''}" type="button" data-select-plan="${esc(p.id)}" aria-pressed="${selected ? 'true' : 'false'}">
      <div class="plan-mini-stage">
        <div class="plan-stage-top">
          <span class="plan-stage-service">${esc(serviceLabel)}</span>
          ${selected ? '<span class="pill pill-ok">已选中</span>' : (p.defaultCountry ? `<span class="pill mono">${esc(p.defaultCountry)}</span>` : '')}
        </div>
        <div class="plan-stage-center">
          <div class="plan-stage-metric">${esc(metricText)}</div>
          <div class="plan-stage-sub">${esc(subText)}</div>
        </div>
        <div class="plan-stage-top" style="justify-content:center;">
          <span class="plan-stage-chip">${esc(chipText)}</span>
        </div>
      </div>
      <div class="plan-mini-caption">
        <div class="plan-mini-top">
          <h3>${esc(p.name)}</h3>
          ${p.badge && !selected ? `<span class="pill">${esc(p.badge)}</span>` : ''}
        </div>
        <p>${esc(p.description || '')}</p>
      </div>
    </button>
  `;
  }).join('');
  window.LeiBoxUI?.syncAllGlassTabs?.();
}

function describePlanMode(plan) {
  if ((plan?.serviceType || 'gemini') === 'gpt') {
    return `ChatGPT 直通${plan.defaultCurrency ? ` · ${plan.defaultCurrency}` : ''}`;
  }
  const modeMap = { new: '新购开通', upgrade_annual: '同套餐升级年付', upgrade_ultra: '升级 Ultra' };
  const bindMap = { pool_card: '卡池绑卡', existing_card: '账号已有卡', auto: '已有卡/新绑卡自选' };
  return `${modeMap[plan?.orderMode || 'new'] || '新购开通'} · ${bindMap[plan?.cardBindMode || 'pool_card'] || '卡池绑卡'}`;
}

function selectPlan(planId, { keepStep = false } = {}) {
  const plan = (state.allPlans || []).find((p) => p.id === planId);
  if (!plan) return;
  state.selectedPlan = plan;
  state.activePlanGroup = getPlanGroupKey(plan);
  $('empty-plan-notice')?.classList.add('hidden');
  $('selected-plan-box')?.classList.remove('hidden');
  $('v-plan-name').textContent = plan.name;
  $('v-plan-id').textContent = plan.upstreamPlanId || plan.id;
  $('v-plan-desc').textContent = plan.description || '点击下方按钮进入账号授权与自动开通流程。';
  $('v-plan-storage').textContent = plan.storage || plan.displayPrice || '-';
  $('v-plan-mode').textContent = describePlanMode(plan);
  if (plan.badge) {
    $('v-plan-badge').textContent = plan.badge;
    $('v-plan-badge').classList.remove('hidden');
  } else {
    $('v-plan-badge').classList.add('hidden');
  }

  const countries = state.countries || [];
  state.selectedCountry = plan.defaultCountry || countries[0]?.code || (plan.serviceType === 'gpt' ? 'PH' : 'JP');
  if (plan.allowUserCountry && countries.length > 0) {
    $('v-country-select').classList.remove('hidden');
    $('v-country-locked').classList.add('hidden');
    $('v-country-select').innerHTML = countries.map((c) => `
      <option value="${esc(c.code)}" ${c.code === state.selectedCountry ? 'selected' : ''}>
        ${esc(c.flag || '')} ${esc(c.name)} (${esc(c.code)})
      </option>
    `).join('');
  } else {
    const matched = countries.find((c) => c.code === state.selectedCountry);
    $('v-country-select').classList.add('hidden');
    $('v-country-locked').classList.remove('hidden');
    $('v-country-locked').textContent = matched ? `${matched.flag || ''} ${matched.name} (${matched.code})` : state.selectedCountry;
  }
  $('btn-to-step-2').textContent = plan.serviceType === 'gpt'
    ? '下一步：粘贴 ChatGPT Session →'
    : '下一步：授权 Google 账号 →';
  renderPlanGroups(state.allPlans);
  if (!keepStep) {
    resetSlotUi();
    setStep(1);
  }
}

async function enterStep2({ forceNew = false } = {}) {
  if (!state.selectedPlan) {
    toast('请先选择要开通的订阅套餐', 'bad');
    return;
  }
  if (!$('v-country-select').classList.contains('hidden')) {
    state.selectedCountry = $('v-country-select').value;
  }
  const plan = state.selectedPlan;
  const isGpt = plan.serviceType === 'gpt';
  $('s2-plan').textContent = plan.name;
  $('s2-country').textContent = state.selectedCountry;

  if (isGpt) {
    resetSlotUi();
    $('gemini-upgrade-box')?.classList.add('hidden');
    $('gemini-auth-wrap')?.classList.add('hidden');
    $('gpt-auth-wrap')?.classList.remove('hidden');
    setStep(2);
    return;
  }

  $('gpt-auth-wrap')?.classList.add('hidden');
  $('gemini-auth-wrap')?.classList.remove('hidden');

  // 配置 Gemini 升级套餐卡片（已有卡 / 未绑卡）
  const isUpgrade = plan.orderMode && plan.orderMode !== 'new';
  const upgradeBox = $('gemini-upgrade-box');
  if (upgradeBox) {
    upgradeBox.classList.toggle('hidden', !isUpgrade);
    if (isUpgrade) {
      const bindMode = plan.cardBindMode || 'auto';
      const modeName = plan.orderMode === 'upgrade_annual' ? '同套餐升级年付' : '升级 Ultra';
      $('upgrade-mode-title').textContent = bindMode === 'existing_card'
        ? `${modeName} · 账号已有卡模式`
        : bindMode === 'pool_card'
          ? `${modeName} · 系统自动绑卡模式`
          : `${modeName} · 请选择账号是否已绑卡`;
      $('upgrade-bind-choice').classList.toggle('hidden', bindMode !== 'auto');
      if (bindMode === 'existing_card') {
        $('upgrade-mode-existing').checked = true;
      } else if (bindMode === 'pool_card') {
        $('upgrade-mode-pool').checked = true;
      } else {
        $('upgrade-mode-existing').checked = true;
      }
      syncUpgradeCardUi();
    }
  }

  const btn = $('btn-to-step-2');
  btn.disabled = true;
  btn.textContent = '正在分配专属会话位...';
  const allocationSeq = ++state.slotAllocationSeq;
  try {
    const res = await api('/api/public/session/slot', {
      method: 'POST',
      body: JSON.stringify({ planId: plan.id, ...(forceNew ? { forceNew: true } : {}) })
    });
    if (allocationSeq !== state.slotAllocationSeq) return;
    applySlotAllocation(res.slot);

    if (state.cloudLogin?.enabled) {
      refreshCloudLoginStatus();
    }
    setStep(2);
  } catch (err) {
    if (allocationSeq !== state.slotAllocationSeq) return;
    if (state.cloudLogin?.enabled) {
      // 即使上游会话位暂时不可用，仍允许切换到云端免插件直登模式
      resetSlotUi();
      switchAuthMode('cloud');
      refreshCloudLoginStatus();
      setStep(2);
      toast(`插件会话位分配失败，已切换至云端免插件直登（${err.message}）`, 'bad');
    } else {
      toast(err.message, 'bad');
    }
  } finally {
    btn.disabled = false;
    btn.textContent = '下一步：授权 Google 账号 →';
  }
}

function switchAuthMode(mode) {
  const extOnly = state.config?.settings?.extensionOnlyAuth !== false;
  const cloudVisible = Boolean(state.cloudLogin?.enabled);
  let next = mode || 'ext';
  if (next === 'cookie' && extOnly) next = 'ext';
  if (next === 'cloud' && !cloudVisible) next = 'ext';
  state.activeAuthMode = next;
  document.querySelectorAll('.auth-tab').forEach((b) => {
    const active = b.dataset.authMode === next;
    b.classList.toggle('active', active);
    b.setAttribute('aria-selected', active ? 'true' : 'false');
  });
  $('auth-panel-ext')?.classList.toggle('hidden', next !== 'ext');
  $('auth-panel-cloud')?.classList.toggle('hidden', next !== 'cloud');
  $('auth-panel-cookie')?.classList.toggle('hidden', next !== 'cookie');
  const readyBar = $('session-ready-bar');
  if (readyBar) {
    readyBar.classList.toggle('hidden', next === 'cloud' || !state.sessionEmail);
  }
}

function renderCloudLoginUi() {
  const st = state.cloudLogin || {};
  const pill = $('cloud-login-pill');
  const btn = $('btn-submit-cloud-redeem');
  if (!pill || !btn) return;
  if (!st.enabled) {
    pill.className = 'pill pill-bad';
    pill.textContent = '暂未开启';
    btn.disabled = true;
    return;
  }
  const onlineNodes = Number(st.onlineNodes || 0);
  const freeSlots = Number(st.freeLoginSlots || 0);
  if (onlineNodes <= 0) {
    pill.className = 'pill pill-bad';
    pill.textContent = '暂无在线协议节点';
    btn.disabled = true;
  } else if (freeSlots <= 0) {
    pill.className = 'pill pill-warn';
    pill.textContent = `节点繁忙（${onlineNodes} 节点在线，稍后重试）`;
    btn.disabled = true;
  } else {
    pill.className = 'pill pill-ok';
    pill.textContent = `节点在线可用 · 剩余 ${freeSlots} 个登录位`;
    btn.disabled = false;
  }
}

async function refreshCloudLoginStatus({ notify = false } = {}) {
  try {
    const data = await api('/api/public/cloud-login/status');
    const st = data?.cloudLogin || data || { enabled: false, onlineNodes: 0, freeLoginSlots: 0 };
    state.cloudLogin = st;
    const cloudVisible = Boolean(st?.enabled);
    const cloudTab = document.querySelector('.auth-tab[data-auth-mode="cloud"]');
    if (cloudTab) cloudTab.classList.toggle('hidden', !cloudVisible);
    const extOnly = state.config?.settings?.extensionOnlyAuth !== false;
    const tabsWrap = document.querySelector('.auth-mode-tabs');
    if (tabsWrap) tabsWrap.classList.toggle('is-single', (1 + (cloudVisible ? 1 : 0) + (extOnly ? 0 : 1)) <= 1);
    renderCloudLoginUi();
    if (notify) toast('已刷新云端登录节点状态', 'ok');
  } catch (err) {
    if (notify) toast(err.message, 'bad');
  }
}

function resolveUpgradeOptions() {
  const plan = state.selectedPlan || {};
  const isUpgrade = plan.orderMode && plan.orderMode !== 'new';
  let useExistingCard;
  let cardLast4;
  if (isUpgrade) {
    if (plan.cardBindMode === 'existing_card') useExistingCard = true;
    else if (plan.cardBindMode === 'pool_card') useExistingCard = false;
    else useExistingCard = Boolean($('upgrade-mode-existing')?.checked);
    if (useExistingCard) {
      const rawLast4 = ($('upgrade-card-last4')?.value || '').trim();
      if (rawLast4 && !/^\d{4}$/.test(rawLast4)) {
        return { error: '已绑卡尾号必须为 4 位数字（或留空自动识别）' };
      }
      if (rawLast4) cardLast4 = rawLast4;
    }
  }
  return { useExistingCard, cardLast4 };
}

function closeCloudLoginModal({ disconnect = true, clearSession = false } = {}) {
  const modal = $('cloud-login-modal');
  if (modal) modal.classList.add('hidden');
  if (state.cloudCountdownTimer) {
    clearInterval(state.cloudCountdownTimer);
    state.cloudCountdownTimer = null;
  }
  if (disconnect && state.cloudWs) {
    try { state.cloudWs.close(1000, 'ui_closed'); } catch { /* ignore */ }
    state.cloudWs = null;
  }
  if (clearSession) {
    state.activeCloudSession = null;
  }
}

function sendCloudInput(payload) {
  if (!state.cloudWs || state.cloudWs.readyState !== WebSocket.OPEN) return;
  try { state.cloudWs.send(JSON.stringify(payload)); } catch { /* ignore */ }
}

function openCloudLoginModal(session) {
  const modal = $('cloud-login-modal');
  const canvas = $('cloud-login-canvas');
  const loading = $('cloud-login-loading');
  if (!modal || !canvas || !session?.wsPath) return;

  closeCloudLoginModal({ disconnect: true });
  modal.classList.remove('hidden');
  if (loading) {
    loading.classList.remove('hidden');
    loading.textContent = '正在连接云端隔离浏览器并加载 Google 登录页…';
  }
  if ($('cloud-login-hint')) {
    $('cloud-login-hint').textContent = '请直接点击下方画面并自行输入 Google 账号与密码完成登录，平台不存储您的密码。';
  }
  if ($('btn-cloud-open-novnc')) {
    const scope = session?.orderNo ? `order:${session.orderNo}` : 'workspace';
    $('btn-cloud-open-novnc').href = `/novnc?scope=${encodeURIComponent(scope)}`;
  }

  const timeoutSec = Number(session.timeoutSec || 180);
  state.cloudLoginExpiresAt = Number(session.expiresAt || 0) || (Date.now() + timeoutSec * 1000);
  const updateCountdown = () => {
    const left = Math.max(0, Math.ceil((state.cloudLoginExpiresAt - Date.now()) / 1000));
    const el = $('cloud-login-countdown');
    if (el) {
      el.textContent = `剩余 ${left}s`;
      el.className = `pill ${left <= 30 ? 'pill-bad' : 'pill-warn'}`;
    }
  };
  updateCountdown();
  state.cloudCountdownTimer = setInterval(updateCountdown, 1000);

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const fullUrl = `${proto}//${location.host}${session.wsPath}`;
  const ws = new WebSocket(fullUrl);
  state.cloudWs = ws;
  const ctx = canvas.getContext('2d');

  ws.addEventListener('open', () => {
    canvas.focus();
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === 'connected') {
      if (msg.expiresAt) state.cloudLoginExpiresAt = Number(msg.expiresAt);
      if (msg.message && $('cloud-login-hint')) $('cloud-login-hint').textContent = msg.message;
      return;
    }
    if (msg.type === 'login_status') {
      if (msg.message && $('cloud-login-hint')) $('cloud-login-hint').textContent = msg.message;
      return;
    }
    if (msg.type === 'frame' && msg.data) {
      if (loading) loading.classList.add('hidden');
      const img = new Image();
      img.onload = () => {
        if (msg.width && msg.height && (canvas.width !== msg.width || canvas.height !== msg.height)) {
          canvas.width = msg.width;
          canvas.height = msg.height;
        }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      };
      img.src = `data:image/jpeg;base64,${msg.data}`;
      return;
    }
    if (msg.type === 'login_done') {
      closeCloudLoginModal({ disconnect: true, clearSession: true });
      toast(msg.message || `账号 ${msg.email || ''} 登录成功，正在继续开通订阅流程`, 'ok');
      refreshActiveOrderNow();
      return;
    }
    if (msg.type === 'login_timeout' || msg.type === 'cancelled' || msg.type === 'error' || msg.type === 'login_ended' || msg.type === 'job_ended') {
      closeCloudLoginModal({ disconnect: true, clearSession: true });
      if (msg.message) toast(msg.message, msg.type === 'login_ended' ? 'ok' : 'bad');
      refreshActiveOrderNow();
    }
  });

  ws.addEventListener('close', () => {
    if (state.cloudWs === ws) {
      state.cloudWs = null;
    }
  });
}

function bindCloudCanvasEvents() {
  const canvas = $('cloud-login-canvas');
  if (!canvas || canvas.dataset.bound) return;
  canvas.dataset.bound = '1';

  const toCoords = (clientX, clientY) => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    return {
      x: Math.round((clientX - rect.left) * scaleX),
      y: Math.round((clientY - rect.top) * scaleY)
    };
  };

  let lastMoveTs = 0;
  canvas.addEventListener('mousemove', (ev) => {
    const t = Date.now();
    if (t - lastMoveTs < 45) return;
    lastMoveTs = t;
    const { x, y } = toCoords(ev.clientX, ev.clientY);
    sendCloudInput({ type: 'mouse', action: 'move', x, y });
  });
  canvas.addEventListener('mousedown', (ev) => {
    ev.preventDefault();
    canvas.focus();
    const { x, y } = toCoords(ev.clientX, ev.clientY);
    const button = ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left';
    sendCloudInput({ type: 'mouse', action: 'down', x, y, button, clickCount: ev.detail || 1 });
  });
  canvas.addEventListener('mouseup', (ev) => {
    ev.preventDefault();
    const { x, y } = toCoords(ev.clientX, ev.clientY);
    const button = ev.button === 2 ? 'right' : ev.button === 1 ? 'middle' : 'left';
    sendCloudInput({ type: 'mouse', action: 'up', x, y, button, clickCount: ev.detail || 1 });
  });
  canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    const { x, y } = toCoords(ev.clientX, ev.clientY);
    sendCloudInput({ type: 'wheel', x, y, deltaX: ev.deltaX, deltaY: ev.deltaY });
  }, { passive: false });
  canvas.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'v') return;
    ev.preventDefault();
    const modifiers = (ev.altKey ? 1 : 0) | (ev.ctrlKey ? 2 : 0) | (ev.metaKey ? 4 : 0) | (ev.shiftKey ? 8 : 0);
    sendCloudInput({ type: 'key', action: 'down', key: ev.key, modifiers });
  });
  canvas.addEventListener('keyup', (ev) => {
    ev.preventDefault();
    const modifiers = (ev.altKey ? 1 : 0) | (ev.ctrlKey ? 2 : 0) | (ev.metaKey ? 4 : 0) | (ev.shiftKey ? 8 : 0);
    sendCloudInput({ type: 'key', action: 'up', key: ev.key, modifiers });
  });
  canvas.addEventListener('paste', (ev) => {
    ev.preventDefault();
    const txt = ev.clipboardData?.getData('text') || '';
    if (txt) sendCloudInput({ type: 'paste', text: txt });
  });

  $('btn-cloud-login-refresh')?.addEventListener('click', () => sendCloudInput({ type: 'refresh' }));
  $('btn-cloud-login-hide')?.addEventListener('click', () => {
    $('cloud-login-modal')?.classList.add('hidden');
    toast('登录窗口已最小化，可点击订单卡片中的「打开 / 继续云端登录窗口」恢复', 'ok');
  });
  const sendMobileText = () => {
    const inp = $('cloud-login-text-input');
    const txt = inp?.value || '';
    if (!txt) return;
    sendCloudInput({ type: 'text', text: txt });
    inp.value = '';
    canvas.focus();
  };
  $('btn-cloud-login-send-text')?.addEventListener('click', sendMobileText);
  $('cloud-login-text-input')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      sendMobileText();
    }
  });
  $('btn-cloud-login-enter')?.addEventListener('click', () => {
    sendCloudInput({ type: 'key', action: 'down', key: 'Enter', modifiers: 0 });
    sendCloudInput({ type: 'key', action: 'up', key: 'Enter', modifiers: 0 });
    canvas.focus();
  });
}

async function handleSubmitCloudRedeem() {
  if (!state.selectedPlan) return;
  const upg = resolveUpgradeOptions();
  if (upg.error) return toast(upg.error, 'bad');
  const btn = $('btn-submit-cloud-redeem');
  btn.disabled = true;
  btn.textContent = '正在调度云端隔离登录环境…';
  const finishBtn = hintQueuedSubmit(btn, '立即开启云端登录并开通订阅');
  try {
    const res = await api('/api/public/redeem', {
      method: 'POST',
      body: JSON.stringify({
        planId: state.selectedPlan.id,
        authMode: 'cloud_login',
        countryCode: state.selectedCountry,
        ...(upg.useExistingCard !== undefined ? { useExistingCard: upg.useExistingCard } : {}),
        ...(upg.cardLast4 ? { cardLast4: upg.cardLast4 } : {})
      })
    });
    if (res.cloudLogin?.wsPath) {
      state.activeCloudSession = {
        orderNo: res.order.orderNo,
        wsPath: res.cloudLogin.wsPath,
        timeoutSec: res.cloudLogin.timeoutSec,
        expiresAt: res.cloudLogin.expiresAt
      };
    }
    toast('云端登录会话已开启，请在弹出窗口中输入 Google 账号与密码', 'ok');
    showLiveOrder(res.order);
    if (state.activeCloudSession) {
      openCloudLoginModal(state.activeCloudSession);
    }
  } catch (err) {
    toast(err.message, 'bad');
    refreshCloudLoginStatus();
  } finally {
    finishBtn();
  }
}

async function refreshActiveOrderNow() {
  if (!state.activeOrder?.orderNo) return;
  try {
    const res = await api(`/api/public/orders/lookup?q=${encodeURIComponent(state.activeOrder.orderNo)}`);
    state.activeOrder = res.order;
    const stillLogin = Boolean(res.order?.awaitingLogin || (res.order?.status === 'RUNNING' && res.order?.stage === 'AWAITING_LOGIN'));
    if (!stillLogin && state.activeCloudSession?.orderNo === res.order.orderNo) {
      closeCloudLoginModal({ disconnect: true, clearSession: true });
    }
    $('live-order-box').innerHTML = renderOrderCard(res.order);
    if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(res.order.status)) {
      stopOrderPolling();
    }
  } catch { /* ignore transient */ }
}

function syncUpgradeCardUi() {
  const plan = state.selectedPlan;
  if (!plan || plan.orderMode === 'new') return;
  const useExisting = plan.cardBindMode === 'existing_card'
    || (plan.cardBindMode !== 'pool_card' && $('upgrade-mode-existing')?.checked);
  $('upgrade-last4-wrap')?.classList.toggle('hidden', !useExisting);
}

function stopSlotPolling() {
  if (state.slotPollTimer) {
    clearInterval(state.slotPollTimer);
    state.slotPollTimer = null;
  }
}

function stopSlotTtlTimer() {
  if (state.slotTtlTimer) {
    clearInterval(state.slotTtlTimer);
    state.slotTtlTimer = null;
  }
}

function isSlotExpiredError(err) {
  return Boolean(err) && (err.status === 410 || err.code === 'SLOT_EXPIRED');
}

function resetSlotUi() {
  state.slotAllocationSeq += 1;
  stopSlotPolling();
  stopSlotTtlTimer();
  state.slot = null;
  state.slotExpiresAt = 0;
  state.slotExpired = false;
  state.sessionEmail = null;
  $('session-ready-bar')?.classList.add('hidden');
  $('session-expired-bar')?.classList.add('hidden');
  $('session-slot-ttl')?.classList.add('hidden');
}

function applySlotAllocation(slot) {
  stopSlotPolling();
  stopSlotTtlTimer();
  state.slot = slot;
  const hasRemaining = Number.isFinite(Number(slot?.remainingSec));
  const remainSec = hasRemaining
    ? Math.max(0, Number(slot.remainingSec))
    : Math.max(0, Math.round((Number(slot?.expiresAt || 0) - Date.now()) / 1000));
  state.slotExpiresAt = Date.now() + remainSec * 1000;
  state.slotExpired = false;
  state.sessionEmail = null;
  $('session-ready-bar')?.classList.add('hidden');
  $('session-expired-bar')?.classList.add('hidden');
  if (slot?.sessionId && slot?.sessionToken) {
    // 把本次专属会话位写入当前兑换站地址栏，方便在扩展弹窗点击推送时自动匹配并回焦本站（不暴露上游地址）
    try {
      history.replaceState(null, '', `${location.pathname}?s=${encodeURIComponent(slot.sessionId)}&t=${encodeURIComponent(slot.sessionToken)}`);
    } catch { /* ignore */ }
    startSlotPolling();
    startSlotTtlTimer();
    if (slot.hasSession) markSessionReady(slot.email || '已同步 Google 会话', { silent: true });
  } else {
    $('session-slot-ttl')?.classList.add('hidden');
  }
}

function refreshSlotRemaining(payload) {
  if (payload && Number.isFinite(Number(payload.remainingSec))) {
    state.slotExpiresAt = Date.now() + Math.max(0, Number(payload.remainingSec)) * 1000;
  }
  renderSlotTtl();
}

function renderSlotTtl() {
  const el = $('session-slot-ttl');
  if (!el) return;
  if (!state.slot || state.slotExpired || !state.slotExpiresAt) {
    el.classList.add('hidden');
    return;
  }
  const leftSec = Math.max(0, Math.ceil((state.slotExpiresAt - Date.now()) / 1000));
  el.classList.remove('hidden');
  el.className = `pill ${leftSec <= 120 ? 'pill-warn' : 'pill-muted'}`;
  el.textContent = `会话位剩余 ${String(Math.floor(leftSec / 60)).padStart(2, '0')}:${String(leftSec % 60).padStart(2, '0')}`;
  if (leftSec <= 0) handleSlotExpired();
}

function startSlotTtlTimer() {
  stopSlotTtlTimer();
  renderSlotTtl();
  state.slotTtlTimer = setInterval(renderSlotTtl, 1000);
}

function handleSlotExpired(slotId = state.slot?.id) {
  if (!state.slot || !slotId || state.slot.id !== slotId || state.slotExpired) return;
  if ($('panel-step-2')?.classList.contains('hidden')) return;
  state.slotExpired = true;
  stopSlotPolling();
  stopSlotTtlTimer();
  state.sessionEmail = null;
  $('session-ready-bar')?.classList.add('hidden');
  $('session-slot-ttl')?.classList.add('hidden');
  $('session-expired-bar')?.classList.remove('hidden');
  toast('授权会话已过期（会话位有效期 30 分钟），请重新推送 Google 账号', 'bad');
}

async function reallocateSlot({ quiet = false } = {}) {
  if (state.slotRecovering) return false;
  state.slotRecovering = true;
  try {
    await enterStep2({ forceNew: true });
    const ok = Boolean(state.slot && !state.slotExpired);
    if (ok && !quiet) toast('已分配新的会话位，请用插件重新推送 Google 账号后再提交', 'ok');
    return ok;
  } finally {
    state.slotRecovering = false;
  }
}

function startSlotPolling() {
  stopSlotPolling();
  const polledSlotId = state.slot?.id;
  const pollOnce = async () => {
    if (!state.slot || state.slot.id !== polledSlotId || state.slotExpired) return;
    try {
      const res = await api(`/api/public/session/${encodeURIComponent(polledSlotId)}`);
      if (!state.slot || state.slot.id !== polledSlotId || state.slotExpired) return;
      refreshSlotRemaining(res);
      if (res.hasSession && !state.sessionEmail) {
        markSessionReady(res.email || '已同步 Google 会话');
      }
    } catch (err) {
      if (state.slot?.id === polledSlotId && isSlotExpiredError(err)) handleSlotExpired(polledSlotId);
      /* 其他网络抖动忽略，下一轮重试 */
    }
  };
  state.slotPollTimer = setInterval(pollOnce, 2500);
  // 从扩展弹窗推送完切回本标签页时立即查一次，零延迟感知授权成功
  if (!window.__gpFocusPollBound) {
    window.__gpFocusPollBound = true;
    window.addEventListener('focus', () => {
      if (state.slot && !state.slotExpired && !$('panel-step-2')?.classList.contains('hidden')) {
        const slotId = state.slot.id;
        api(`/api/public/session/${encodeURIComponent(slotId)}`)
          .then((res) => {
            if (!state.slot || state.slot.id !== slotId || state.slotExpired) return;
            refreshSlotRemaining(res);
            if (res?.hasSession && !state.sessionEmail) markSessionReady(res.email || '已同步 Google 会话');
          })
          .catch((err) => {
            if (state.slot?.id === slotId && isSlotExpiredError(err)) handleSlotExpired(slotId);
          });
      }
    });
  }
}

function markSessionReady(email, { silent = false } = {}) {
  state.sessionEmail = email;
  $('ready-email').textContent = email;
  $('session-ready-bar').classList.remove('hidden');
  $('session-expired-bar')?.classList.add('hidden');
  if (!silent) toast(`账号 ${email} 授权成功！点击「立即开通订阅」继续`, 'ok');
}

async function handleExtSync(email, btn) {
  if (!state.slot) return toast('会话位未初始化', 'bad');
  const slotId = state.slot.id;
  btn.disabled = true;
  btn.textContent = '授权推送中...';
  try {
    const pushed = await callExt('GP_EXT_SYNC_SLOT', {
      sessionId: state.slot.sessionId,
      sessionToken: state.slot.sessionToken,
      endpoint: '',
      email
    }, 25000);
    if (pushed?.ok) {
      const st = await api(`/api/public/session/${encodeURIComponent(slotId)}`);
      if (!state.slot || state.slot.id !== slotId) return;
      refreshSlotRemaining(st);
      if (st.hasSession) {
        markSessionReady(st.email || email);
      } else {
        markSessionReady(email);
      }
    } else {
      toast(
        pushed?.message || pushed?.error || (
          state.config?.settings?.extensionOnlyAuth === false
            ? '扩展推送失败，请重试或改用手动粘贴 Cookie'
            : '浏览器插件推送失败，请刷新页面或重新点击扩展推送重试'
        ),
        'bad'
      );
    }
  } catch (err) {
    if (state.slot?.id === slotId && isSlotExpiredError(err)) handleSlotExpired(slotId);
    else toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = '一键授权此账号';
  }
}

async function handleManualCookies() {
  if (!state.slot) return toast('会话位未初始化', 'bad');
  const slotId = state.slot.id;
  const email = $('manual-email').value.trim();
  const rawCookies = $('manual-cookies').value.trim();
  if (!rawCookies) return toast('请粘贴 Google Cookie 内容', 'bad');
  const btn = $('btn-push-manual-cookies');
  btn.disabled = true;
  btn.textContent = '校验并绑定中...';
  try {
    const res = await api(`/api/public/session/${encodeURIComponent(slotId)}/cookies`, {
      method: 'POST',
      body: JSON.stringify({ email, rawCookies })
    });
    if (!state.slot || state.slot.id !== slotId) return;
    refreshSlotRemaining(res);
    markSessionReady(res.email);
  } catch (err) {
    if (state.slot?.id === slotId && isSlotExpiredError(err)) handleSlotExpired(slotId);
    else toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = '校验并绑定账号会话';
  }
}

async function handleSubmitRedeem() {
  if (!state.selectedPlan || !state.slot) return;
  const slotId = state.slot.id;
  const plan = state.selectedPlan;
  const isUpgrade = plan.orderMode && plan.orderMode !== 'new';
  let useExistingCard;
  let cardLast4;
  if (isUpgrade) {
    if (plan.cardBindMode === 'existing_card') useExistingCard = true;
    else if (plan.cardBindMode === 'pool_card') useExistingCard = false;
    else useExistingCard = Boolean($('upgrade-mode-existing')?.checked);
    if (useExistingCard) {
      const rawLast4 = ($('upgrade-card-last4')?.value || '').trim();
      if (rawLast4 && !/^\d{4}$/.test(rawLast4)) {
        return toast('已绑卡尾号必须为 4 位数字（或留空自动识别）', 'bad');
      }
      if (rawLast4) cardLast4 = rawLast4;
    }
  }
  const btn = $('btn-submit-redeem');
  btn.disabled = true;
  btn.textContent = useExistingCard ? '正在提交已有卡升级任务...' : '正在调度卡池并提交开通...';
  const finishBtn = hintQueuedSubmit(btn, '立即开通订阅');
  try {
    const res = await api('/api/public/redeem', {
      method: 'POST',
      body: JSON.stringify({
        planId: plan.id,
        slotId,
        countryCode: state.selectedCountry,
        ...(useExistingCard !== undefined ? { useExistingCard } : {}),
        ...(cardLast4 ? { cardLast4 } : {})
      })
    });
    toast('订单已提交，正在为您自动开通订阅', 'ok');
    showLiveOrder(res.order);
  } catch (err) {
    if (state.slot?.id === slotId && isSlotExpiredError(err)) {
      handleSlotExpired(slotId);
      // 用户此刻有明确提交意图：立即换一个新会话位，只需再用插件推送一次账号即可重新提交
      await reallocateSlot();
    } else {
      toast(err.message, 'bad');
    }
  } finally {
    finishBtn();
  }
}

async function handleSubmitGptRedeem() {
  if (!state.selectedPlan) return;
  const raw = ($('gpt-session-input')?.value || '').trim();
  if (!raw) return toast('请先粘贴 ChatGPT Session JSON', 'bad');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return toast('Session 不是有效的 JSON 格式，请从 chatgpt.com/api/auth/session 复制完整内容', 'bad');
  }
  if (!parsed || typeof parsed !== 'object' || (!parsed.accessToken && !parsed.sessionToken)) {
    return toast('Session JSON 缺少 accessToken 或 sessionToken', 'bad');
  }
  const btn = $('btn-submit-gpt-redeem');
  btn.disabled = true;
  btn.textContent = '正在调度卡池并提交 ChatGPT 订阅...';
  const finishBtn = hintQueuedSubmit(btn, '立即开通 ChatGPT 订阅');
  try {
    const res = await api('/api/public/redeem', {
      method: 'POST',
      body: JSON.stringify({
        planId: state.selectedPlan.id,
        countryCode: state.selectedCountry,
        gptSession: parsed
      })
    });
    toast('ChatGPT 订单已提交，正在为您自动开通', 'ok');
    showLiveOrder(res.order);
  } catch (err) {
    toast(err.message, 'bad');
  } finally {
    finishBtn();
  }
}

function stopOrderPolling() {
  if (state.orderPollTimer) {
    clearInterval(state.orderPollTimer);
    state.orderPollTimer = null;
  }
}

function showLiveOrder(order) {
  stopSlotPolling();
  stopSlotTtlTimer();
  state.slot = null;
  state.slotExpired = true;
  state.sessionEmail = null;
  $('session-slot-ttl')?.classList.add('hidden');
  $('session-expired-bar')?.classList.add('hidden');
  $('session-ready-bar')?.classList.add('hidden');
  state.activeOrder = order;
  setStep(3);
  $('live-order-box').innerHTML = renderOrderCard(order);
  refreshUserQuotaQuietly();
  if (['PENDING', 'SUBMITTING', 'RUNNING'].includes(order.status)) {
    startOrderPolling(order.orderNo);
  } else {
    stopOrderPolling();
  }
}

function startOrderPolling(orderNo) {
  stopOrderPolling();
  state.orderPollTimer = setInterval(async () => {
    try {
      const res = await api(`/api/public/orders/lookup?q=${encodeURIComponent(orderNo)}`);
      state.activeOrder = res.order;
      const stillLogin = Boolean(res.order?.awaitingLogin || (res.order?.status === 'RUNNING' && res.order?.stage === 'AWAITING_LOGIN'));
      if (!stillLogin && state.activeCloudSession?.orderNo === res.order.orderNo) {
        closeCloudLoginModal({ disconnect: true, clearSession: true });
      }
      $('live-order-box').innerHTML = renderOrderCard(res.order);
      if (['SUCCESS', 'FAILED', 'CANCELLED'].includes(res.order.status)) {
        stopOrderPolling();
        refreshUserQuotaQuietly();
        toast(res.order.status === 'SUCCESS' ? '恭喜，订阅已成功激活！' : '订单执行结束，请查看状态详情', res.order.status === 'SUCCESS' ? 'ok' : 'bad');
      }
    } catch { /* ignore transient */ }
  }, 3000);
}

async function handleLookup() {
  const q = $('lookup-input').value.trim();
  if (!q) return toast('请输入订单号', 'bad');
  const btn = $('btn-lookup');
  btn.disabled = true;
  btn.textContent = '查询中...';
  try {
    const res = await api(`/api/public/orders/lookup?q=${encodeURIComponent(q)}`);
    $('lookup-result').classList.remove('hidden');
    $('lookup-result').innerHTML = renderOrderCard(res.order);
  } catch (err) {
    $('lookup-result').classList.add('hidden');
    toast(err.message, 'bad');
  } finally {
    btn.disabled = false;
    btn.textContent = '立即查询';
  }
}

async function loadRecentOrders() {
  const box = $('recent-orders-list');
  if (!box) return;
  try {
    const res = await api('/api/public/orders/recent');
    const list = res.orders || [];
    state.recentOrders = list;
    if (!list.length) {
      box.innerHTML = '<div class="muted">暂无个人订单记录</div>';
      return;
    }
    const pillMap = {
      SUCCESS: ['pill-ok', '成功'],
      FAILED: ['pill-bad', '失败'],
      CANCELLED: ['pill-bad', '已取消'],
      RUNNING: ['pill-accent', '进行中'],
      SUBMITTING: ['pill-warn', '提交中']
    };
    box.innerHTML = list.map((o) => {
      const [cls, txt] = pillMap[o.status] || ['pill-warn', o.status];
      return `<button class="recent-order-row" type="button" data-open-order="${esc(o.orderNo)}">
        <div class="recent-order-main">
          <span class="pill ${cls}">${esc(txt)}</span>
          <strong class="mono">${esc(o.orderNo)}</strong>
          <span>${esc(o.planName)}</span>
        </div>
        <div class="recent-order-sub muted">
          <span class="mono">${esc(o.email || '-')}</span>
          <span>${esc(o.countryCode || '-')}</span>
          <span>${esc(fmtTime(o.createdAt))}</span>
        </div>
      </button>`;
    }).join('');
  } catch (err) {
    box.innerHTML = `<div class="muted">${esc(err.message)}</div>`;
  }
}

// ---------- Events ----------
document.querySelectorAll('.nav-tab').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

document.querySelectorAll('.auth-tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    switchAuthMode(btn.dataset.authMode);
    if (btn.dataset.authMode === 'cloud') {
      refreshCloudLoginStatus();
    }
  });
});

const PORTAL_THEME_MODES = ['auto', 'light', 'dark'];
const PORTAL_THEME_SVGS = {
  auto: '<svg class="icon-svg" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 3v18"/><path d="M12 3a9 9 0 0 1 0 18" fill="currentColor" stroke="none" opacity="0.28"/></svg>',
  light: '<svg class="icon-svg" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/></svg>',
  dark: '<svg class="icon-svg" width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>'
};
const PORTAL_THEME_TITLES = { auto: '主题：跟随系统（点击切换）', light: '主题：浅色（点击切换）', dark: '主题：深色（点击切换）' };
const portalDarkMq = window.matchMedia('(prefers-color-scheme: dark)');

function applyPortalTheme(mode) {
  const safe = PORTAL_THEME_MODES.includes(mode) ? mode : 'auto';
  const resolved = safe === 'auto' ? (portalDarkMq.matches ? 'dark' : 'light') : safe;
  document.documentElement.dataset.theme = resolved;
  document.querySelectorAll('[data-theme-toggle], #theme-toggle').forEach((btn) => {
    btn.innerHTML = PORTAL_THEME_SVGS[safe];
    btn.title = PORTAL_THEME_TITLES[safe];
  });
}

portalDarkMq.addEventListener?.('change', () => {
  if ((localStorage.getItem('portal_theme') || 'auto') === 'auto') {
    applyPortalTheme('auto');
  }
});

function cyclePortalTheme() {
  const cur = localStorage.getItem('portal_theme') || 'auto';
  const next = PORTAL_THEME_MODES[(PORTAL_THEME_MODES.indexOf(cur) + 1) % PORTAL_THEME_MODES.length];
  localStorage.setItem('portal_theme', next);
  applyPortalTheme(next);
}

document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
  btn.addEventListener('click', cyclePortalTheme);
});

document.querySelectorAll('[data-portal-logout]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    await fetch('/api/admin/auth/logout', { method: 'POST', credentials: 'same-origin' }).catch(() => {});
    location.replace('/admin');
  });
});
$('btn-to-step-2').addEventListener('click', enterStep2);
$('btn-back-step-1').addEventListener('click', () => { stopSlotPolling(); setStep(1); });
$('btn-check-ext-slot')?.addEventListener('click', async () => {
  if (!state.slot) return toast('会话位未初始化', 'bad');
  const slotId = state.slot.id;
  try {
    const res = await api(`/api/public/session/${encodeURIComponent(slotId)}`);
    if (!state.slot || state.slot.id !== slotId) return;
    refreshSlotRemaining(res);
    if (res.hasSession) {
      markSessionReady(res.email || '已同步 Google 会话');
    } else {
      toast('暂未收到插件推送，请点开浏览器右上角扩展点击「推送选中账号」', 'bad');
    }
  } catch (err) {
    if (state.slot?.id === slotId && isSlotExpiredError(err)) handleSlotExpired(slotId);
    else toast(err.message, 'bad');
  }
});
$('btn-realloc-slot')?.addEventListener('click', async () => {
  if (state.slotRecovering) return;
  await reallocateSlot();
});
$('btn-push-manual-cookies').addEventListener('click', handleManualCookies);
$('btn-submit-redeem').addEventListener('click', handleSubmitRedeem);
$('btn-submit-cloud-redeem')?.addEventListener('click', handleSubmitCloudRedeem);
$('btn-refresh-cloud-login')?.addEventListener('click', () => refreshCloudLoginStatus({ notify: true }));
$('btn-submit-gpt-redeem')?.addEventListener('click', handleSubmitGptRedeem);
$('upgrade-mode-existing')?.addEventListener('change', syncUpgradeCardUi);
$('upgrade-mode-pool')?.addEventListener('change', syncUpgradeCardUi);
$('gpt-session-input')?.addEventListener('input', () => {
  const raw = ($('gpt-session-input')?.value || '').trim();
  const preview = $('gpt-session-preview');
  if (!preview) return;
  if (!raw) {
    preview.textContent = '请粘贴包含 accessToken 或 sessionToken 的完整 JSON 对象。';
    return;
  }
  try {
    const obj = JSON.parse(raw);
    const email = obj?.user?.email || obj?.email || '';
    const hasTok = Boolean(obj?.accessToken || obj?.sessionToken);
    if (hasTok) {
      preview.textContent = `已识别有效 Session${email ? ` · 账号：${email}` : ''}`;
    } else {
      preview.textContent = 'JSON 格式正确，但缺少 accessToken 或 sessionToken。';
    }
  } catch {
    preview.textContent = 'JSON 格式尚未完整，请确认复制了完整内容。';
  }
});
$('btn-refresh-order').addEventListener('click', async () => {
  if (!state.activeOrder) return;
  try {
    const res = await api(`/api/public/orders/lookup?q=${encodeURIComponent(state.activeOrder.orderNo)}`);
    showLiveOrder(res.order);
    toast('已刷新最新状态', 'ok');
  } catch (err) {
    toast(err.message, 'bad');
  }
});
$('btn-new-redeem').addEventListener('click', () => {
  stopOrderPolling();
  resetSlotUi();
  closeCloudLoginModal({ disconnect: true, clearSession: true });
  state.activeOrder = null;
  setStep(1);
});
$('btn-lookup').addEventListener('click', handleLookup);
$('lookup-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') handleLookup(); });
$('btn-refresh-recent-orders')?.addEventListener('click', loadRecentOrders);

document.addEventListener('click', (e) => {
  const selectPlanBtn = e.target.closest('[data-select-plan]');
  if (selectPlanBtn) {
    selectPlan(selectPlanBtn.dataset.selectPlan);
    return;
  }
  const groupBtn = e.target.closest('[data-plan-group]');
  if (groupBtn) {
    state.activePlanGroup = groupBtn.dataset.planGroup;
    const firstInGroup = (state.allPlans || []).find((p) => getPlanGroupKey(p) === state.activePlanGroup);
    if (firstInGroup) {
      selectPlan(firstInGroup.id, { keepStep: true });
    } else if (Array.isArray(state.allPlans)) {
      renderPlanGroups(state.allPlans);
    }
    return;
  }
  const openOrderBtn = e.target.closest('[data-open-order]');
  if (openOrderBtn) {
    $('lookup-input').value = openOrderBtn.dataset.openOrder;
    handleLookup();
    return;
  }
  const reopenCloudBtn = e.target.closest('[data-reopen-cloud-login]');
  if (reopenCloudBtn) {
    if (state.activeCloudSession?.wsPath) {
      openCloudLoginModal(state.activeCloudSession);
    } else {
      toast('云端登录会话已失效或已结束', 'bad');
    }
    return;
  }
  const syncBtn = e.target.closest('[data-sync-email]');
  if (syncBtn) handleExtSync(syncBtn.dataset.syncEmail, syncBtn);
  const copyBtn = e.target.closest('[data-copy]');
  if (copyBtn) {
    const text = $(copyBtn.dataset.copy)?.textContent || '';
    navigator.clipboard?.writeText(text).then(() => toast('已复制到剪贴板', 'ok'));
  }
  const copyTextBtn = e.target.closest('[data-copy-text]');
  if (copyTextBtn) {
    const text = copyTextBtn.dataset.copyText || '';
    navigator.clipboard?.writeText(text).then(() => toast(`已复制：${text}`, 'ok'));
  }
});

// Init
(() => {
  applyPortalTheme(localStorage.getItem('portal_theme') || 'auto');
  bindCloudCanvasEvents();
  loadPublicConfig();
  detectExtension();
})();
