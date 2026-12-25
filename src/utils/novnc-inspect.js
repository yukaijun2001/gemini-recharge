const CARD_VERIFICATION_FAILURE_RE = /(?:OR-CCSEH-24|卡片验证未通过|卡片验证失败|card\s+verification\s+(?:failed|declined|rejected))/i;

export const CARD_PAYMENT_INSPECTION_KIND = 'card-payment';
export const CARD_PAYMENT_INSPECTION_START_URL = 'https://pay.google.com/';

// 仅对 Google 卡片验证失败订单开放支付资料检查入口。
export function getOrderInspectionKind(order) {
  if (!order || String(order.status || '').toUpperCase() !== 'FAILED') return null;
  if (String(order.serviceType || 'gemini') === 'gpt') return null;
  const hay = `${order.errorCode || ''} ${order.errorMessage || ''} ${order.stageLabel || ''}`;
  return CARD_VERIFICATION_FAILURE_RE.test(hay) ? CARD_PAYMENT_INSPECTION_KIND : null;
}

export function resolveNovncInspectionStartUrl({ inspect, order } = {}) {
  const kind = String(inspect || '').trim();
  if (!kind || kind !== CARD_PAYMENT_INSPECTION_KIND) return null;
  return getOrderInspectionKind(order) === CARD_PAYMENT_INSPECTION_KIND
    ? CARD_PAYMENT_INSPECTION_START_URL
    : null;
}
