import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import {
  ACCOUNT_BILLING_PROFILE_EXISTS_CODE,
  ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE,
  RedeemService,
  buildRegionLockPolicy,
  classifyUpstreamOrder,
  isExistingBillingProfileFailure
} from '../src/services/redeem-service.js';
import { PortalDb, recoverUnchargedPlanFailureCards } from '../src/store/db.js';
import { createPortalApp } from '../src/server.js';
import { mountNovncRoutes } from '../src/routes/novnc.js';
import { parseBatchCards } from '../src/utils/card.js';
import { COOKIE_NAME } from '../src/utils/admin-auth.js';
import {
  US_TAX_FREE_BILLING_ADDRESSES,
  generateBillingAddress
} from '../src/utils/address.js';
import {
  CARD_PAYMENT_INSPECTION_KIND,
  CARD_PAYMENT_INSPECTION_START_URL,
  getOrderInspectionKind,
  resolveNovncInspectionStartUrl
} from '../src/utils/novnc-inspect.js';

function createDb() {
  return {
    state: { orders: [] },
    getPlan(id) {
      return { id, enabled: true, serviceType: 'gemini' };
    },
    getRawSettings() {
      return { maxEmailFailures: 5 };
    },
    checkMemberQuota() {
      return { ok: true };
    },
    getAdminProfile() {
      return { username: 'admin' };
    }
  };
}

function createService(upstream = {}) {
  let createCalls = 0;
  const fakeUpstream = {
    async createSessionSlot() {
      createCalls += 1;
      return {
        ok: true,
        sessionId: `up-${createCalls}`,
        sessionToken: `token-${createCalls}`,
        expiresAt: Math.floor(Date.now() / 1000) + 1800
      };
    },
    async getSessionStatus() {
      return { ok: true, data: { hasSession: false } };
    },
    ...upstream
  };
  const service = new RedeemService({
    db: createDb(),
    upstream: fakeUpstream,
    telegram: {}
  });
  return {
    service,
    get createCalls() {
      return createCalls;
    }
  };
}

test('normalizes session slot expiry in seconds, ISO and missing formats', async () => {
  const { service } = createService({
    async createSessionSlot() {
      return {
        ok: true,
        sessionId: 'iso',
        sessionToken: 'token',
        expiresAt: new Date(Date.now() + 900_000).toISOString()
      };
    }
  });
  const iso = await service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  assert.equal(iso.ok, true);
  assert.ok(Math.abs(iso.slot.expiresAt - (Date.now() + 900_000)) < 1500);

  const secondsService = createService();
  const seconds = await secondsService.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  assert.ok(Math.abs(seconds.slot.expiresAt - (Date.now() + 1_800_000)) < 1500);

  const fallbackService = createService({
    async createSessionSlot() {
      return { ok: true, sessionId: 'none', sessionToken: 'token' };
    }
  });
  const fallback = await fallbackService.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  assert.ok(Math.abs(fallback.slot.expiresAt - (Date.now() + 1_800_000)) < 1500);
});

test('reuses an authorized slot unless forceNew is requested', async () => {
  const fixture = createService();
  const first = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  const stored = fixture.service.slots.get(first.slot.id);
  stored.hasSession = true;
  stored.email = 'user@example.com';

  const reused = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  assert.equal(reused.ok, true);
  assert.equal(reused.reused, true);
  assert.equal(reused.slot.id, first.slot.id);
  assert.equal(reused.slot.hasSession, true);
  assert.equal(reused.slot.email, 'user@example.com');
  assert.equal(reused.slot.sessionToken, first.slot.sessionToken);
  assert.equal(fixture.createCalls, 1);

  const renewed = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1', forceNew: true });
  assert.equal(renewed.ok, true);
  assert.notEqual(renewed.slot.id, first.slot.id);
  assert.equal(renewed.slot.sessionId, 'up-2');
  assert.equal(fixture.createCalls, 2);
});

test('expired slots are removed and never returned by status polling', async () => {
  const fixture = createService();
  const created = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  const stored = fixture.service.slots.get(created.slot.id);
  stored.expiresAt = Date.now() - 1;

  const status = await fixture.service.getSlotStatus(created.slot.id, { ownerId: 'u1' });
  assert.equal(status.ok, false);
  assert.equal(status.error, 'SLOT_EXPIRED');
  assert.equal(fixture.service.slots.has(created.slot.id), false);

  const fresh = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  const polled = await fixture.service.getSlotStatus(fresh.slot.id, { ownerId: 'u1' });
  assert.equal(polled.ok, true);
  assert.equal('sessionToken' in polled, false);
});

test('upstream expired-session responses are mapped to SLOT_EXPIRED', async () => {
  const fixture = createService({
    async getSessionStatus() {
      return { ok: false, status: 410, error: 'GONE' };
    }
  });
  const created = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  const status = await fixture.service.getSlotStatus(created.slot.id, { ownerId: 'u1' });
  assert.equal(status.ok, false);
  assert.equal(status.error, 'SLOT_EXPIRED');
  assert.equal(fixture.service.slots.has(created.slot.id), false);
});

test('submitting an expired slot fails before creating an order', async () => {
  let createOrderCalls = 0;
  const fixture = createService({
    async createOrder() {
      createOrderCalls += 1;
      throw new Error('must not be called');
    }
  });
  const created = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  fixture.service.slots.get(created.slot.id).expiresAt = Date.now() - 1;

  const result = await fixture.service.submitRedemption({
    planId: 'p1',
    slotId: created.slot.id,
    owner: { id: 'u1', role: 'member', displayName: 'User' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'SLOT_EXPIRED');
  assert.equal(createOrderCalls, 0);
});

test('submission handles an upstream session that died while polling', async () => {
  const fixture = createService({
    async getSessionStatus() {
      return { ok: false, status: 404, error: 'SESSION_NOT_FOUND' };
    }
  });
  const created = await fixture.service.createRedeemSlot({ planId: 'p1', ownerId: 'u1' });
  const stored = fixture.service.slots.get(created.slot.id);

  const result = await fixture.service.submitRedemption({
    planId: 'p1',
    slotId: created.slot.id,
    owner: { id: 'u1', role: 'member', displayName: 'User' }
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'SLOT_EXPIRED');
  assert.equal(stored.submitting, false);
});

test('authorized slots survive a service restart and tokens stay encrypted on disk', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-portal-slot-'));
  try {
    const db = new PortalDb({ dataDir });
    const rawToken = ['restart', 'secret', 'token'].join('-');
    const upstream = {
      async createSessionSlot() {
        return {
          ok: true,
          sessionId: '0123456789abcdef0123456789abcdef',
          sessionToken: rawToken,
          expiresAt: Math.floor(Date.now() / 1000) + 1800
        };
      },
      async getSessionStatus() {
        return { ok: true, session: { hasSession: true, email: 'restart@example.com' } };
      }
    };
    const first = new RedeemService({ db, upstream, telegram: {} });
    const created = await first.createRedeemSlot({ ownerId: 'u1' });
    assert.equal(created.ok, true);
    const synced = await first.getSlotStatus(created.slot.id, { ownerId: 'u1' });
    assert.equal(synced.hasSession, true);
    assert.equal(synced.email, 'restart@example.com');

    const persistedText = fs.readFileSync(path.join(dataDir, 'portal-db.json'), 'utf8');
    assert.equal(persistedText.includes(rawToken), false);
    assert.equal(persistedText.includes('upstreamSessionTokenEnc'), true);

    const restartedDb = new PortalDb({ dataDir });
    const restarted = new RedeemService({ db: restartedDb, upstream, telegram: {} });
    assert.equal(restarted.slots.has(created.slot.id), true);
    const recovered = await restarted.getSlotStatus(created.slot.id, { ownerId: 'u1' });
    assert.equal(recovered.ok, true);
    assert.equal(recovered.hasSession, true);
    assert.equal(recovered.email, 'restart@example.com');
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('expired persisted slots are not restored after restart', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-portal-expired-slot-'));
  try {
    const db = new PortalDb({ dataDir });
    const upstream = {
      async createSessionSlot() {
        return { ok: true, sessionId: 'expired-session', sessionToken: 'expired-token', expiresAt: Date.now() + 60_000 };
      }
    };
    const first = new RedeemService({ db, upstream, telegram: {} });
    const created = await first.createRedeemSlot({ ownerId: 'u1' });
    const row = db.state.sessionSlots.find((slot) => slot.id === created.slot.id);
    row.expiresAt = Date.now() - 1;
    db.save();

    const restartedDb = new PortalDb({ dataDir });
    const restarted = new RedeemService({ db: restartedDb, upstream, telegram: {} });
    assert.equal(restarted.slots.has(created.slot.id), false);
    assert.equal(restartedDb.state.sessionSlots.length, 0);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('uncharged subscription failures release the card and explain the state', () => {
  const classified = classifyUpstreamOrder({
    status: 'SUBSCRIPTION_PENDING',
    worker: {
      result: {
        subscribeError: 'PLAN_NOT_FOUND_ON_PAGE',
        subscribeDetail: '当前账号页面未找到目标订阅套餐（可能已开通该套餐、不符合套餐年付条件或当前地区不支持）'
      }
    },
    outcome: { code: 'PLAN_NOT_FOUND_ON_PAGE' }
  });
  assert.equal(classified.state, 'FAILED');
  assert.equal(classified.cardBound, true);
  assert.equal(classified.chargeSubmitted, false);
  assert.equal(classified.cardConsumed, false);
  assert.equal(classified.retryable, true);
  assert.match(classified.errorMessage, /^订阅未完成（本次未扣款，卡片保持可用）：/);

  const postBindFailed = classifyUpstreamOrder({
    status: 'FAILED',
    worker: { stage: 'SUBSCRIBE', result: { detail: '目标套餐不存在' } }
  });
  assert.equal(postBindFailed.cardBound, true);
  assert.equal(postBindFailed.cardConsumed, false);
  assert.match(postBindFailed.errorMessage, /^订阅未完成（本次未扣款，卡片保持可用）：/);

  const chargeSubmitted = classifyUpstreamOrder({
    status: 'FAILED',
    worker: { stage: 'SUBSCRIBE', result: { detail: '扣款待确认，未收到订阅生效回执' } },
    outcome: { code: 'SUBSCRIBE_UNCONFIRMED', chargeSubmitted: true }
  });
  assert.equal(chargeSubmitted.chargeSubmitted, true);
  assert.equal(chargeSubmitted.cardConsumed, true);
  assert.match(chargeSubmitted.errorMessage, /^已发起扣款但订阅未完成：/);

  const preBindFailed = classifyUpstreamOrder({
    status: 'FAILED',
    worker: { stage: 'LOGIN', error: '登录失败' }
  });
  assert.equal(preBindFailed.cardBound, false);
  assert.equal(preBindFailed.errorMessage, '登录失败');
});

test('card-pool orders always reject an account with an existing billing profile before card entry', () => {
  assert.deepEqual(
    buildRegionLockPolicy({ useExistingCard: false, pauseOnRegionLock: true }),
    { policy: 'reject', timeoutSec: undefined }
  );
  assert.deepEqual(
    buildRegionLockPolicy({ useExistingCard: false, pauseOnRegionLock: false }),
    { policy: 'reject', timeoutSec: undefined }
  );
  assert.deepEqual(
    buildRegionLockPolicy({ useExistingCard: true, pauseOnRegionLock: true }),
    { policy: 'confirm', timeoutSec: 600 }
  );
  assert.deepEqual(
    buildRegionLockPolicy({ useExistingCard: true, pauseOnRegionLock: false }),
    { policy: 'auto', timeoutSec: undefined }
  );
});

test('upstream billing-profile blocks stop without binding or consuming a card', () => {
  for (const upstreamOrder of [
    {
      status: 'FAILED',
      outcome: { code: 'REGION_LOCKED', lockedRegion: 'US' }
    },
    {
      status: 'FAILED',
      outcome: { code: 'BILLING_PROFILE_EXISTS' }
    },
    {
      status: 'FAILED',
      worker: { result: { hasBillingProfile: true } }
    }
  ]) {
    assert.equal(isExistingBillingProfileFailure(upstreamOrder), true);
    const classified = classifyUpstreamOrder(upstreamOrder);
    assert.equal(classified.state, 'FAILED');
    assert.equal(classified.errorCode, ACCOUNT_BILLING_PROFILE_EXISTS_CODE);
    assert.equal(classified.errorMessage, ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE);
    assert.equal(classified.cardBound, false);
    assert.equal(classified.chargeSubmitted, false);
    assert.equal(classified.cardConsumed, false);
  }

  const successful = classifyUpstreamOrder({
    status: 'SUBSCRIPTION_ACTIVE',
    outcome: { code: 'OK', tag: '开通成功', lockedRegion: 'US' }
  });
  assert.equal(successful.state, 'SUCCESS');
  assert.equal(isExistingBillingProfileFailure(successful), false);
  assert.equal(isExistingBillingProfileFailure({
    status: 'FAILED',
    outcome: { reason: '账号不存在付款资料' }
  }), false);
});

test('legacy region-confirm orders cannot continue with a card-pool debit', async () => {
  const order = {
    id: 'ord_region_legacy',
    upstreamOrderId: 'up_region_legacy',
    useExistingCard: false,
    lockedRegion: 'US',
    regionConfirm: { lockedRegion: 'US' },
    events: []
  };
  let upstreamCalls = 0;
  const service = new RedeemService({
    db: {
      getOrder() { return order; },
      updateOrder() { throw new Error('must not update a blocked region-confirm order'); }
    },
    upstream: {
      async submitOrderRegionConfirm() {
        upstreamCalls += 1;
        return { ok: true };
      }
    },
    telegram: {}
  });
  const result = await service.submitOrderRegionConfirm(order.id, {
    action: 'continue',
    confirmRegion: 'US'
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.error, ACCOUNT_BILLING_PROFILE_EXISTS_CODE);
  assert.equal(result.message, ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE);
  assert.equal(upstreamCalls, 0);
});

test('submission sends reject policy and displays the billing-profile block verbatim', async () => {
  let createdOrder = null;
  let finalizedCard = null;
  let createRequest = null;
  const state = { orders: [] };
  const db = {
    state,
    getRawSettings() {
      return {
        maintenanceMode: false,
        cloudLoginEnabled: false,
        allowedRegions: ['US'],
        pauseOnRegionLock: true,
        maxEmailFailures: 5,
        orderMaxConcurrent: 1,
        orderQueueGapMinSec: 0,
        orderQueueGapMaxSec: 0,
        lowCardThreshold: 0
      };
    },
    getPlan() {
      return {
        id: 'plan_ultra',
        name: 'Google AI Ultra 20X',
        enabled: true,
        serviceType: 'gemini',
        upstreamPlanId: 'GEMINI_ULTRA_20X',
        orderMode: 'new',
        cardBindMode: 'pool_card',
        allowUserCountry: true,
        defaultCountry: 'US'
      };
    },
    getCountry() {
      return { code: 'US', name: 'United States', flag: '🇺🇸', enabled: true, proxy: '' };
    },
    checkMemberQuota() { return { ok: true }; },
    acquireCardForOrder() {
      return {
        cardId: 'card_guard',
        last4: '9835',
        masked: 'MASTERCARD 558325••••9835 (07/29)',
        payload: {
          number: '5583252337589835',
          exp: '07/29',
          cvv: '123',
          holder: 'TEST USER',
          country: 'US',
          address1: '696 South West Street',
          city: 'Dover',
          region: 'DE',
          postal: '19904',
          phone: '+1-302-555-0100'
        }
      };
    },
    createOrder(order) {
      createdOrder = structuredClone(order);
      state.orders.push(createdOrder);
      return createdOrder;
    },
    updateOrder(id, updater) {
      const order = state.orders.find((item) => item.id === id);
      updater(order);
      return order;
    },
    finalizeCardUsage(cardId, result) {
      finalizedCard = { cardId, ...result };
    },
    getCardStats() { return { remainingUses: 10 }; }
  };
  const service = new RedeemService({
    db,
    upstream: {
      async createOrder(payload) {
        createRequest = payload;
        return { ok: false, error: 'BILLING_PROFILE_EXISTS', detail: '账号已有账单资料' };
      }
    },
    telegram: {
      async notifyOrderFailed() {},
      async notifyLowCard() {}
    }
  });
  service.slots.set('slot_guard', {
    id: 'slot_guard',
    ownerId: 'admin',
    planId: 'plan_ultra',
    hasSession: true,
    email: 'guardtest@gmail.com',
    expiresAt: Date.now() + 60_000,
    upstreamSessionId: 'up_session',
    upstreamSessionToken: 'up_token',
    submitting: false
  });

  const result = await service.submitRedemption({
    planId: 'plan_ultra',
    slotId: 'slot_guard',
    countryCode: 'US'
  });

  assert.equal(result.ok, false);
  assert.ok(createRequest, `submission returned before upstream create: ${JSON.stringify(result)}`);
  assert.equal(createRequest.regionLockPolicy, 'reject');
  assert.equal(createRequest.regionConfirmTimeoutSec, undefined);
  assert.equal(result.error, ACCOUNT_BILLING_PROFILE_EXISTS_CODE);
  assert.equal(result.message, ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE);
  assert.equal(createdOrder.errorCode, ACCOUNT_BILLING_PROFILE_EXISTS_CODE);
  assert.equal(createdOrder.errorMessage, ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE);
  assert.equal(finalizedCard.cardId, 'card_guard');
  assert.equal(finalizedCard.errorNote, ACCOUNT_BILLING_PROFILE_EXISTS_MESSAGE);
  assert.equal(finalizedCard.declined, false);
});

test('card verification failures expose the noVNC payment inspection preset only', () => {
  const failed = {
    status: 'FAILED',
    serviceType: 'gemini',
    errorCode: 'SUBMIT_REJECTED',
    errorMessage: '卡片验证未通过 [OR-CCSEH-24]（请核对卡片状态与线上支付权限，或更换其他卡片重试）。'
  };
  assert.equal(getOrderInspectionKind(failed), CARD_PAYMENT_INSPECTION_KIND);
  assert.equal(
    resolveNovncInspectionStartUrl({ inspect: CARD_PAYMENT_INSPECTION_KIND, order: failed }),
    CARD_PAYMENT_INSPECTION_START_URL
  );
  assert.equal(resolveNovncInspectionStartUrl({ inspect: 'card-payment', order: { ...failed, status: 'SUCCESS' } }), null);
  assert.equal(resolveNovncInspectionStartUrl({ inspect: 'card-payment', order: { ...failed, errorMessage: '提交未成功：邮编不匹配' } }), null);
  assert.equal(getOrderInspectionKind({ ...failed, serviceType: 'gpt' }), null);
  assert.equal(resolveNovncInspectionStartUrl({ inspect: 'arbitrary', order: failed }), null);
});

test('noVNC session API passes the Google Pay inspection start URL for a failed card order', async () => {
  const failedOrder = {
    id: 'ord_inspect',
    orderNo: 'GM_INSPECT_001',
    ownerId: 'usr_admin',
    status: 'FAILED',
    serviceType: 'gemini',
    errorCode: 'SUBMIT_REJECTED',
    errorMessage: '卡片验证未通过 [OR-CCSEH-24]'
  };
  let captured = null;
  const app = express();
  app.use(express.json());
  mountNovncRoutes({
    app,
    publicDir: path.resolve('public'),
    db: {
      verifySession(token) {
        return token === 'test-session' ? { id: 'usr_admin', role: 'admin' } : null;
      },
      getOrder(orderNo) {
        return orderNo === failedOrder.orderNo ? failedOrder : null;
      }
    },
    novncService: {
      configured: true,
      async getOrCreateSession(options) {
        captured = options;
        return {
          id: 'inspection-session-001',
          scope: options.scope,
          label: options.label,
          viewport: { width: 1440, height: 900 },
          createdAt: new Date().toISOString(),
          lastActivityAt: new Date().toISOString(),
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          vncPassword: 'pass'
        };
      }
    }
  });
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  try {
    const { port } = server.address();
    const response = await fetch(`http://127.0.0.1:${port}/api/public/novnc/session`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: 'cdk_admin_sid=test-session'
      },
      body: JSON.stringify({
        scope: `order:${failedOrder.orderNo}`,
        inspect: 'card-payment'
      })
    });
    assert.equal(response.status, 201);
    assert.equal(captured.startUrl, CARD_PAYMENT_INSPECTION_START_URL);
    assert.equal(captured.scope, `order:${failedOrder.orderNo}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('finalizeCardUsage only consumes a card when a charge was submitted', () => {
  const db = {
    state: {
      settings: { autoDeclineCardOnPaymentDeclined: true },
      cards: [
        {
          id: 'card_uncharged',
          status: 'active',
          inUseCount: 1,
          usedCount: 0,
          maxUses: 1,
          lastError: ''
        },
        {
          id: 'card_charged',
          status: 'active',
          inUseCount: 1,
          usedCount: 0,
          maxUses: 1,
          lastError: ''
        }
      ]
    },
    save() {}
  };
  PortalDb.prototype.finalizeCardUsage.call(db, 'card_uncharged', {
    succeeded: false,
    consumed: false,
    declined: false,
    errorNote: '订阅未完成（本次未扣款）'
  });
  const uncharged = db.state.cards[0];
  assert.equal(uncharged.inUseCount, 0);
  assert.equal(uncharged.usedCount, 0);
  assert.equal(uncharged.status, 'active');

  PortalDb.prototype.finalizeCardUsage.call(db, 'card_charged', {
    succeeded: false,
    consumed: true,
    declined: false,
    errorNote: '已发起扣款但订阅未完成'
  });
  const charged = db.state.cards[1];
  assert.equal(charged.inUseCount, 0);
  assert.equal(charged.usedCount, 1);
  assert.equal(charged.status, 'disabled');
  assert.equal(charged.lastError, '已发起扣款但订阅未完成');
});

test('startup repair restores cards disabled by the old uncharged plan-failure bug', () => {
  const state = {
    cards: [{
      id: 'card_1',
      status: 'disabled',
      inUseCount: 0,
      usedCount: 1,
      maxUses: 1,
      lastError: '卡片已绑定但订阅未完成：当前账号页面未找到目标订阅套餐',
      updatedAt: '2026-12-24T06:08:04.000Z'
    }],
    orders: [{
      id: 'ord_1',
      status: 'FAILED',
      cardId: 'card_1',
      cardDeclined: false,
      paymentAmount: null,
      errorMessage: '卡片已绑定但订阅未完成：当前账号页面未找到目标订阅套餐（可能已开通该套餐、不符合套餐年付条件或当前地区不支持）',
      finishedAt: '2026-12-24T06:08:03.000Z'
    }]
  };
  assert.equal(recoverUnchargedPlanFailureCards(state, '2026-12-24T06:20:00.000Z'), 1);
  assert.equal(state.cards[0].status, 'active');
  assert.equal(state.cards[0].usedCount, 0);
  assert.equal(state.cards[0].lastError, '');

  const manuallyChanged = structuredClone(state);
  manuallyChanged.cards[0].status = 'disabled';
  manuallyChanged.cards[0].usedCount = 1;
  manuallyChanged.cards[0].lastError = '卡片已绑定但订阅未完成：当前账号页面未找到目标订阅套餐';
  manuallyChanged.cards[0].updatedAt = '2026-12-24T06:10:00.000Z';
  assert.equal(recoverUnchargedPlanFailureCards(manuallyChanged), 0);
  assert.equal(manuallyChanged.cards[0].status, 'disabled');
});

function createPacingService(settings = {}, upstream = {}) {
  const db = {
    state: { orders: [] },
    getPlan(id) {
      return { id, enabled: true, serviceType: 'gemini' };
    },
    getCountry(code) {
      return { code, name: 'Japan', enabled: true, proxy: '' };
    },
    getRawSettings() {
      return { maxEmailFailures: 5, ...settings };
    },
    checkMemberQuota() {
      return { ok: true };
    },
    getAdminProfile() {
      return { username: 'admin' };
    }
  };
  const fakeUpstream = {
    async createSessionSlot() {
      return {
        ok: true,
        sessionId: 'up-1',
        sessionToken: 'token-1',
        expiresAt: Math.floor(Date.now() / 1000) + 1800
      };
    },
    async getSessionStatus() {
      return { ok: true, data: { hasSession: true } };
    },
    ...upstream
  };
  const service = new RedeemService({ db, upstream: fakeUpstream, telegram: {} });
  return { db, service };
}

test('low-risk pacing settings default properly and clamp out-of-range admin input', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-db-pacing-'));
  try {
    const db = new PortalDb({ dataDir: dir });
    const defaults = db.getSanitizedSettings();
    assert.equal(defaults.orderMaxConcurrent, 1);
    assert.equal(defaults.orderQueueGapMinSec, 8);
    assert.equal(defaults.orderQueueGapMaxSec, 20);
    assert.equal('accountFailureCooldownSec' in defaults, false);
    assert.equal('cardFailureCooldownSec' in defaults, false);

    const updated = db.updateSettings({
      orderMaxConcurrent: 99,
      orderQueueGapMinSec: 50,
      orderQueueGapMaxSec: 10
    });
    assert.equal(updated.orderMaxConcurrent, 4);
    assert.equal(updated.orderQueueGapMinSec, 10);
    assert.equal(updated.orderQueueGapMaxSec, 10);
    assert.equal('accountFailureCooldownSec' in updated, false);
    assert.equal('cardFailureCooldownSec' in updated, false);

    const raisedGap = db.updateSettings({ orderQueueGapMinSec: 45, orderQueueGapMaxSec: 15 });
    assert.equal(raisedGap.orderQueueGapMinSec, 15);
    assert.equal(raisedGap.orderQueueGapMaxSec, 15);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('previous account failures do not block the next order', async () => {
  const { db, service } = createPacingService({
    orderMaxConcurrent: 1,
    orderQueueGapMinSec: 0,
    orderQueueGapMaxSec: 0
  });
  db.state.orders.push({
    id: 'ord_prev',
    status: 'FAILED',
    email: 'alice@gmail.com',
    errorCode: 'SUBSCRIPTION_FAILED',
    finishedAt: new Date(Date.now() - 60_000).toISOString()
  });

  let callbackRan = false;
  const result = await service._withOrderPacing(async () => {
    callbackRan = true;
    return 'ok';
  });
  assert.equal(result, 'ok');
  assert.equal(callbackRan, true);
  assert.equal(service._accountCooldownRemaining, undefined);
});

test('order pacing gate enforces concurrency and FIFO release', async () => {
  const { service } = createPacingService();
  const single = {
    orderMaxConcurrent: 1,
    orderQueueGapMinSec: 0,
    orderQueueGapMaxSec: 0
  };

  const releaseFirst = await service._acquireOrderExecutionPermit(single);
  let secondGranted = false;
  const secondPromise = service._acquireOrderExecutionPermit(single).then((release) => {
    secondGranted = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(secondGranted, false);
  releaseFirst();
  const releaseSecond = await secondPromise;
  assert.equal(secondGranted, true);
  releaseSecond();

  const double = { ...single, orderMaxConcurrent: 2 };
  const releaseA = await service._acquireOrderExecutionPermit(double);
  const releaseB = await service._acquireOrderExecutionPermit(double);
  let thirdGranted = false;
  const thirdPromise = service._acquireOrderExecutionPermit(double).then((release) => {
    thirdGranted = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(thirdGranted, false);
  releaseA();
  const releaseC = await thirdPromise;
  assert.equal(thirdGranted, true);
  releaseB();
  releaseC();
});

test('order pacing gate spaces consecutive dispatches by the configured gap', async () => {
  const { service } = createPacingService();
  const pacing = {
    orderMaxConcurrent: 1,
    orderQueueGapMinSec: 1,
    orderQueueGapMaxSec: 1
  };
  const startedAt = Date.now();
  const releaseFirst = await service._acquireOrderExecutionPermit(pacing);
  const firstDispatchAt = Date.now();
  assert.ok(firstDispatchAt - startedAt >= 900, `first dispatch should wait ~1s, got ${firstDispatchAt - startedAt}ms`);

  let secondDispatchAt = 0;
  const secondPromise = service._acquireOrderExecutionPermit(pacing).then((release) => {
    secondDispatchAt = Date.now();
    return release;
  });
  releaseFirst();
  const releaseSecond = await secondPromise;
  assert.ok(secondDispatchAt - firstDispatchAt >= 900, `second dispatch should wait ~1s after first, got ${secondDispatchAt - firstDispatchAt}ms`);
  releaseSecond();
});

test('failed cards are immediately eligible again while manual per-card cooldown still works', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-db-card-cooldown-'));
  try {
    const db = new PortalDb({ dataDir: dir });
    const added = db.addCard({ number: '4111111111111111', exp: '12/34', cvv: '123', country: 'US' });
    assert.ok(added.card, JSON.stringify(added));

    const first = db.acquireCardForOrder({ countryCode: 'US' });
    assert.equal(first.cardId, db.state.cards[0].id);
    db.finalizeCardUsage(first.cardId, { succeeded: false, errorNote: 'test-failure' });

    const card = db.state.cards[0];
    assert.equal(card.status, 'active');
    assert.equal(card.usedCount, 0);
    assert.equal(card.inUseCount, 0);

    const retry = db.acquireCardForOrder({ countryCode: 'US' });
    assert.equal(retry.cardId, card.id);
    db.finalizeCardUsage(retry.cardId, { succeeded: false, errorNote: 'test-failure' });

    card.cooldownSec = 600;
    card.lastUsedAt = new Date().toISOString();
    const manuallyBlocked = db.acquireCardForOrder({ countryCode: 'US' });
    assert.equal(manuallyBlocked.error, 'NO_AVAILABLE_CARD');

    card.cooldownSec = 0;
    card.lastUsedAt = null;
    const acquiredAfterManualCooldown = db.acquireCardForOrder({ countryCode: 'US' });
    assert.equal(acquiredAfterManualCooldown.cardId, card.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('card fields stay out of public listings and are revealed one field at a time', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-db-card-secret-'));
  try {
    const db = new PortalDb({ dataDir: dir });
    const added = db.addCard({
      number: '4111111111111111',
      exp: '12/34',
      cvv: '123',
      holder: 'CARD TEST',
      country: 'US'
    });
    assert.ok(added.card, JSON.stringify(added));

    const publicCards = db.listCards();
    assert.equal(publicCards.length, 1);
    assert.equal('numberEnc' in publicCards[0], false);
    assert.equal('cvvEnc' in publicCards[0], false);
    assert.equal(JSON.stringify(publicCards).includes('4111111111111111'), false);

    assert.deepEqual(db.getCardField(added.card.id, 'number'), {
      field: 'number',
      value: '4111111111111111'
    });
    assert.deepEqual(db.getCardField(added.card.id, 'exp'), {
      field: 'exp',
      value: '12/34'
    });
    assert.deepEqual(db.getCardField(added.card.id, 'cvv'), {
      field: 'cvv',
      value: '123'
    });
    assert.deepEqual(db.getCardField(added.card.id, 'invalid'), { error: 'CARD_FIELD_INVALID' });
    assert.deepEqual(db.getCardField('card_missing', 'number'), { error: 'CARD_NOT_FOUND' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('bulk card deletion removes selected unique IDs and reports missing IDs', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-db-card-delete-'));
  try {
    const db = new PortalDb({ dataDir: dir });
    const first = db.addCard({ number: '4111111111111111', exp: '12/34', cvv: '123', country: 'US' });
    const second = db.addCard({ number: '4242424242424242', exp: '12/34', cvv: '456', country: 'US' });
    const third = db.addCard({ number: '4000056655665556', exp: '12/34', cvv: '789', country: 'US' });
    assert.ok(first.card && second.card && third.card);

    assert.deepEqual(db.deleteCards([]), { error: 'CARD_IDS_REQUIRED' });
    const result = db.deleteCards([
      first.card.id,
      second.card.id,
      second.card.id,
      'card_missing'
    ]);
    assert.deepEqual(result, {
      ok: true,
      deletedCount: 2,
      deletedIds: [first.card.id, second.card.id],
      missingIds: ['card_missing']
    });
    assert.deepEqual(db.listCards().map((card) => card.id), [third.card.id]);
    assert.equal(db.getCardStats().total, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('every card is permanently bound to a Delaware tax-free billing address', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-us-tax-free-address-'));
  try {
    assert.deepEqual(US_TAX_FREE_BILLING_ADDRESSES, [
      { address1: '696 South West Street', city: 'Dover', region: 'DE', postal: '19904' },
      { address1: '824 Maryland Avenue', city: 'Dover', region: 'DE', postal: '19901' }
    ]);

    const generated = generateBillingAddress('us');
    assert.equal(generated.country, 'US');
    assert.equal(generated.city, 'Dover');
    assert.equal(generated.region, 'DE');
    assert.match(generated.phone, /^\+1-302-\d{3}-\d{4}$/);
    assert.ok(US_TAX_FREE_BILLING_ADDRESSES.some((item) => (
      item.address1 === generated.address1
      && item.city === generated.city
      && item.region === generated.region
      && item.postal === generated.postal
    )));

    const db = new PortalDb({ dataDir: dir });
    const added = db.addCard({
      number: '4111111111111111',
      exp: '12/34',
      cvv: '123',
      country: 'US'
    });
    assert.ok(added.card, JSON.stringify(added));
    assert.equal(added.card.billingCountry, 'US');
    assert.equal(added.card.city, 'Dover');
    assert.equal(added.card.region, 'DE');
    const initialBinding = US_TAX_FREE_BILLING_ADDRESSES.find((item) => (
      item.address1 === added.card.address1 && item.postal === added.card.postal
    ));
    assert.ok(initialBinding, JSON.stringify(added.card));

    const acquired = db.acquireCardForOrder({ countryCode: 'US' });
    assert.ok(acquired.payload, JSON.stringify(acquired));
    assert.equal(acquired.payload.country, 'US');
    assert.equal(acquired.payload.address1, initialBinding.address1);
    assert.equal(acquired.payload.city, initialBinding.city);
    assert.equal(acquired.payload.region, initialBinding.region);
    assert.equal(acquired.payload.postal, initialBinding.postal);
    assert.match(acquired.payload.phone, /^\+1-302-\d{3}-\d{4}$/);
    db.finalizeCardUsage(acquired.cardId, { succeeded: false });

    const restartedDb = new PortalDb({ dataDir: dir });
    const restartedAcquire = restartedDb.acquireCardForOrder({ countryCode: 'US' });
    assert.equal(restartedAcquire.payload.address1, initialBinding.address1);
    assert.equal(restartedAcquire.payload.postal, initialBinding.postal);
    assert.equal(restartedAcquire.payload.phone, acquired.payload.phone);

    const preserved = restartedDb.addCard({
      number: '4242424242424242',
      exp: '12/34',
      cvv: '456',
      country: 'ANY',
      address1: '824 Maryland Avenue',
      city: 'Dover',
      region: 'Delaware',
      postal: '19901'
    });
    assert.ok(preserved.card, JSON.stringify(preserved));
    assert.equal(preserved.card.address1, '824 Maryland Avenue');
    assert.equal(preserved.card.postal, '19901');
    assert.equal(preserved.card.region, 'DE');
    assert.equal(preserved.card.billingCountry, 'US');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy and edited non-tax-free card addresses are automatically rebound', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-tax-free-rebind-'));
  try {
    const originalDb = new PortalDb({ dataDir: dir });
    const added = originalDb.addCard({
      number: '4000056655665556',
      exp: '12/34',
      cvv: '789',
      country: 'ANY'
    });
    assert.ok(added.card);

    const legacy = originalDb.state.cards[0];
    legacy.billingCountry = '';
    legacy.address1 = '123 Main Street';
    legacy.city = 'Portland';
    legacy.region = 'OR';
    legacy.postal = '97205';
    legacy.phone = '+1-503-555-0100';
    originalDb.save();

    const migratedDb = new PortalDb({ dataDir: dir });
    const migrated = migratedDb.listCards()[0];
    assert.equal(migrated.billingCountry, 'US');
    assert.equal(migrated.city, 'Dover');
    assert.equal(migrated.region, 'DE');
    assert.ok(US_TAX_FREE_BILLING_ADDRESSES.some((item) => (
      item.address1 === migrated.address1 && item.postal === migrated.postal
    )));
    assert.match(migrated.phone, /^\+1-302-\d{3}-\d{4}$/);

    const edited = migratedDb.updateCard(migrated.id, {
      address1: '999 Wrong Road',
      city: 'New York',
      region: 'NY',
      postal: '10001'
    });
    assert.ok(edited.card, JSON.stringify(edited));
    assert.equal(edited.card.billingCountry, 'US');
    assert.equal(edited.card.city, 'Dover');
    assert.equal(edited.card.region, 'DE');
    assert.ok(US_TAX_FREE_BILLING_ADDRESSES.some((item) => (
      item.address1 === edited.card.address1 && item.postal === edited.card.postal
    )));

    const acquired = migratedDb.acquireCardForOrder({ countryCode: 'JP' });
    assert.equal(acquired.payload.country, 'US');
    assert.equal(acquired.payload.address1, edited.card.address1);
    assert.equal(acquired.payload.postal, edited.card.postal);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('batch card parser supports space-delimited card number, expiry, and CVV', () => {
  const parsed = parseBatchCards([
    '5583252337582861 12/34 890',
    '4111111111111111|12/34|123|LI BAI|US|1|vip|note',
    '4242424242424242 12 34 456',
    '4242424242424242 missing-cvv'
  ].join('\n'));

  assert.equal(parsed.items.length, 3);
  assert.equal(parsed.errors.length, 1);
  assert.deepEqual(parsed.items.map((card) => ({
    number: card.number,
    exp: card.exp,
    cvv: card.cvv,
    holder: card.holder,
    country: card.country,
    groupTag: card.groupTag,
    note: card.note
  })), [
    {
      number: '5583252337582861',
      exp: '12/34',
      cvv: '890',
      holder: '',
      country: 'ANY',
      groupTag: 'default',
      note: ''
    },
    {
      number: '4111111111111111',
      exp: '12/34',
      cvv: '123',
      holder: 'LI BAI',
      country: 'US',
      groupTag: 'vip',
      note: 'note'
    },
    {
      number: '4242424242424242',
      exp: '12/34',
      cvv: '456',
      holder: '',
      country: 'ANY',
      groupTag: 'default',
      note: ''
    }
  ]);
  assert.equal(parsed.errors[0].line, 4);
});

test('member 3DS actions are recorded as user operations instead of admin operations', async () => {
  const order = {
    id: 'ord_3ds',
    upstreamOrderId: 'up_3ds',
    events: [],
    threeDs: null
  };
  let updatedOrder = null;
  const db = {
    getOrder(id) {
      return id === order.id ? order : null;
    },
    updateOrder(_id, updater) {
      updatedOrder = structuredClone(order);
      updater(updatedOrder);
      updatedOrder.events = updatedOrder.events || [];
      return updatedOrder;
    }
  };
  const service = new RedeemService({
    db,
    upstream: {
      async submitOrderThreeDsAction() {
        return { ok: true, action: { action: 'click_continue' }, threeDs: { hasScreenshot: true } };
      }
    },
    telegram: {}
  });
  service.syncOrderStatus = async () => ({ ok: true });

  const result = await service.submitOrderThreeDsAction(
    order.id,
    { action: 'click_continue' },
    { actorName: 'Alice', actorRole: 'member' }
  );
  assert.equal(result.ok, true);
  assert.equal(updatedOrder.events[0].stage, 'USER_3DS');
  assert.equal(updatedOrder.events[0].detail, '订单用户 Alice 执行人工 3DS：点击验证继续');
});

test('order deletion removes terminal orders, cleans runtime tracking, and rejects active orders', () => {
  const orders = new Map([
    ['ord_pending', { id: 'ord_pending', orderNo: 'GM_PENDING', status: 'PENDING' }],
    ['ord_submitting', { id: 'ord_submitting', orderNo: 'GM_SUBMITTING', status: 'SUBMITTING' }],
    ['ord_running', { id: 'ord_running', orderNo: 'GM_RUNNING', status: 'RUNNING' }],
    ['ord_done', { id: 'ord_done', orderNo: 'GM_DONE', status: 'SUCCESS' }]
  ]);
  const deletedIds = [];
  const db = {
    getOrder(id) {
      return orders.get(id) || null;
    },
    deleteOrder(id) {
      if (!orders.has(id)) return { error: 'ORDER_NOT_FOUND' };
      orders.delete(id);
      deletedIds.push(id);
      return { ok: true };
    }
  };
  const service = new RedeemService({ db, upstream: {}, telegram: {} });
  for (const id of ['ord_pending', 'ord_submitting', 'ord_running']) {
    const result = service.deleteOrder(id);
    assert.equal(result.status, 409);
    assert.equal(result.error, 'ORDER_IN_PROGRESS');
  }
  assert.deepEqual(deletedIds, []);

  const poller = setInterval(() => {}, 60_000);
  poller.unref?.();
  service.pollers.set('ord_done', poller);
  service._lastLookupSync.set('ord_done', Date.now());
  const result = service.deleteOrder('ord_done');
  assert.deepEqual(result, {
    ok: true,
    deletedId: 'ord_done',
    deletedOrderNo: 'GM_DONE'
  });
  assert.equal(orders.has('ord_done'), false);
  assert.equal(service.pollers.has('ord_done'), false);
  assert.equal(service._lastLookupSync.has('ord_done'), false);
  assert.equal(service.deleteOrder('ord_missing').status, 404);
});

test('batch order deletion is atomic for active orders and removes selected terminal orders', () => {
  const orders = new Map([
    ['ord_done_a', { id: 'ord_done_a', orderNo: 'GM_DONE_A', status: 'SUCCESS', stage: 'SUCCESS' }],
    ['ord_done_b', { id: 'ord_done_b', orderNo: 'GM_DONE_B', status: 'FAILED', stage: 'FAILED' }],
    ['ord_active', { id: 'ord_active', orderNo: 'GM_ACTIVE', status: 'RUNNING', stage: 'LOGIN' }]
  ]);
  const deletedIds = [];
  const db = {
    getOrder(id) {
      return orders.get(id) || null;
    },
    deleteOrders(ids) {
      const unique = [...new Set(ids)];
      const removed = [];
      const missing = [];
      for (const id of unique) {
        if (orders.delete(id)) removed.push(id);
        else missing.push(id);
      }
      deletedIds.push(...removed);
      return { ok: true, deletedCount: removed.length, deletedIds: removed, missingIds: missing };
    }
  };
  const service = new RedeemService({ db, upstream: {}, telegram: {} });

  assert.equal(service.deleteOrders([]).error, 'ORDER_IDS_REQUIRED');
  const blocked = service.deleteOrders(['ord_done_a', 'ord_active']);
  assert.equal(blocked.status, 409);
  assert.equal(blocked.error, 'ORDERS_IN_PROGRESS');
  assert.deepEqual(blocked.activeIds, ['ord_active']);
  assert.deepEqual(deletedIds, []);

  const pollerA = setInterval(() => {}, 60_000);
  const pollerB = setInterval(() => {}, 60_000);
  pollerA.unref?.();
  pollerB.unref?.();
  service.pollers.set('ord_done_a', pollerA);
  service.pollers.set('ord_done_b', pollerB);
  service._lastLookupSync.set('ord_done_a', Date.now());
  const result = service.deleteOrders(['ord_done_a', 'ord_done_b', 'ord_done_b', 'ord_missing']);
  assert.equal(result.ok, true);
  assert.equal(result.deletedCount, 2);
  assert.deepEqual(result.deletedIds, ['ord_done_a', 'ord_done_b']);
  assert.deepEqual(result.deletedOrderNos, ['GM_DONE_A', 'GM_DONE_B']);
  assert.deepEqual(result.missingIds, ['ord_missing']);
  assert.equal(service.pollers.has('ord_done_a'), false);
  assert.equal(service.pollers.has('ord_done_b'), false);
  assert.equal(service._lastLookupSync.has('ord_done_a'), false);
  assert.equal(orders.has('ord_active'), true);
});

test('logged-in members can operate their own 3DS order but cannot operate another member order', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-3ds-member-access-'));
  const originalAdminPass = process.env.ADMIN_PASS;
  delete process.env.ADMIN_PASS;
  const app = createPortalApp({ dataDir: dir });
  const db = app.portal.db;
  db.state.admin = {
    username: 'admin',
    totpEnabled: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  db.state.users = [
    { id: 'usr_alice', name: 'Alice', enabled: true, createdAt: new Date().toISOString() },
    { id: 'usr_bob', name: 'Bob', enabled: true, createdAt: new Date().toISOString() }
  ];
  db.state.orders = [{
    id: 'ord_alice_3ds',
    orderNo: 'GM20261221000001',
    ownerId: 'usr_alice',
    ownerName: 'Alice',
    status: 'RUNNING',
    stage: 'AWAITING_3DS',
    upstreamOrderId: 'up_alice_3ds',
    planName: 'Gemini Plus',
    countryCode: 'US',
    email: 'alice@example.org',
    events: [],
    createdAt: new Date().toISOString()
  }];
  db.save();

  const aliceSession = db.createSession({ userId: 'usr_alice', role: 'member' });
  const bobSession = db.createSession({ userId: 'usr_bob', role: 'member' });
  let capturedActor = null;
  app.portal.redeemService.getOrderThreeDs = async (id) => ({
    ok: true,
    order: db.getOrder(id),
    upstreamStatus: 'AWAITING_3DS',
    threeDs: { prompt: 'Enter OTP' }
  });
  app.portal.redeemService.submitOrderThreeDsAction = async (id, payload, actor) => {
    capturedActor = actor;
    return {
      ok: true,
      order: db.getOrder(id),
      action: payload.action,
      threeDs: { hasScreenshot: true }
    };
  };

  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;
  const orderPath = '/api/public/orders/GM20261221000001/3ds';
  const headersFor = (session) => ({
    Cookie: `cdk_admin_sid=${session.token}`,
    'Content-Type': 'application/json'
  });
  try {
    const ownStatus = await fetch(`${base}${orderPath}`, { headers: headersFor(aliceSession) });
    assert.equal(ownStatus.status, 200);
    assert.equal((await ownStatus.json()).canOperate, true);

    const ownAction = await fetch(`${base}${orderPath}/action`, {
      method: 'POST',
      headers: headersFor(aliceSession),
      body: JSON.stringify({ action: 'submit_code', code: '123456' })
    });
    assert.equal(ownAction.status, 200);
    assert.deepEqual(capturedActor, { actorName: 'Alice', actorRole: 'member' });

    const otherStatus = await fetch(`${base}${orderPath}`, { headers: headersFor(bobSession) });
    assert.equal(otherStatus.status, 404);
    const otherAction = await fetch(`${base}${orderPath}/action`, {
      method: 'POST',
      headers: headersFor(bobSession),
      body: JSON.stringify({ action: 'continue' })
    });
    assert.equal(otherAction.status, 404);

    const anonymousStatus = await fetch(`${base}${orderPath}`);
    assert.equal(anonymousStatus.status, 401);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (originalAdminPass === undefined) delete process.env.ADMIN_PASS;
    else process.env.ADMIN_PASS = originalAdminPass;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('database change subscriptions notify listeners and support unsubscribe', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-db-change-events-'));
  try {
    const db = new PortalDb({ dataDir: dir });
    const events = [];
    const unsubscribe = db.subscribeChanges((event) => events.push(event));

    db.updateSettings({ siteName: '实时同步测试' });
    assert.equal(events.length, 1);
    assert.ok(events[0].seq >= 1);
    assert.ok(Number.isFinite(Date.parse(events[0].at)));

    unsubscribe();
    db.updateSettings({ siteName: '取消订阅后不再通知' });
    assert.equal(events.length, 1);
    assert.equal(db.getSanitizedSettings().siteName, '取消订阅后不再通知');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('admin event stream requires admin auth and publishes database changes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portal-admin-events-'));
  const app = createPortalApp({ dataDir: dir });
  const db = app.portal.db;
  db.state.admin = {
    username: 'admin',
    totpEnabled: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };
  db.state.users = [{
    id: 'usr_live_test',
    name: 'Live Test Member',
    enabled: true,
    createdAt: new Date().toISOString()
  }];
  db.save();

  const server = await new Promise((resolve) => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const controller = new AbortController();
  let reader = null;
  try {
    const anonymous = await fetch(`${base}/api/admin/events`);
    assert.equal(anonymous.status, 401);
    await anonymous.body?.cancel();

    const session = db.createSession({ userId: 'admin', role: 'admin' });
    const memberSession = db.createSession({ userId: 'usr_live_test', role: 'member' });
    const memberResponse = await fetch(`${base}/api/admin/events`, {
      headers: { Cookie: `${COOKIE_NAME}=${memberSession.token}` }
    });
    assert.equal(memberResponse.status, 403);
    await memberResponse.body?.cancel();

    // Let setup/session writes flush while there are no streaming clients, so the
    // changed event asserted below can only come from updateSettings().
    await new Promise((resolve) => setTimeout(resolve, 180));

    const response = await fetch(`${base}/api/admin/events`, {
      headers: { Cookie: `${COOKIE_NAME}=${session.token}` },
      signal: controller.signal
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') || '', /^text\/event-stream/);
    assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform');

    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    async function nextDataEvent(timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const sep = buffer.indexOf('\n\n');
        if (sep >= 0) {
          const block = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          const data = block
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim())
            .join('\n');
          if (data) return JSON.parse(data);
          continue;
        }

        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error('Timed out waiting for SSE event');
        let timer = null;
        const timeout = new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Timed out waiting for SSE event')), remaining);
        });
        let chunk;
        try {
          chunk = await Promise.race([reader.read(), timeout]);
        } finally {
          clearTimeout(timer);
        }
        if (chunk.done) throw new Error('SSE stream closed unexpectedly');
        buffer += decoder.decode(chunk.value, { stream: true });
      }
    }

    const ready = await nextDataEvent();
    assert.equal(ready.type, 'ready');

    db.updateSettings({ siteName: '实时推送测试' });
    const changed = await nextDataEvent();
    assert.equal(changed.type, 'changed');
    assert.ok(changed.seq >= 1);
    assert.ok(Number.isFinite(Date.parse(changed.at)));
    assert.equal(db.getSanitizedSettings().siteName, '实时推送测试');
  } finally {
    controller.abort();
    if (reader) await reader.cancel().catch(() => {});
    app.locals.unsubscribeAdminLiveChanges?.();
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections?.();
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
