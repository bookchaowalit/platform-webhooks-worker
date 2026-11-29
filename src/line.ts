// LINE OA sales bot for hooks.bookchaowalit.com/line (Messaging API webhook).
// A customer who adds the OA, taps the rich menu or types a price word gets the same offers and
// live Stripe Payment Links as agency.bookchaowalit.com/pricing (read from /offers.json, so LINE
// never drifts from the web). Paying happens on Stripe; the existing stripe-relay then sends the
// owner's 💰 ping and feeds revenue. Each link carries client_reference_id=line_<userId> so a
// checkout session can be traced back to the LINE chat it came from.

export const LINE_REPLY_URL = 'https://api.line.me/v2/bot/message/reply';
export const DEFAULT_OFFERS_URL = 'https://agency.bookchaowalit.com/offers.json';
export const PRICING_URL = 'https://agency.bookchaowalit.com/pricing/';
export const ACK_EVERY_SECONDS = 24 * 60 * 60;
const OFFERS_TIMEOUT_MS = 5_000;
const REPLY_TIMEOUT_MS = 10_000;

const encoder = new TextEncoder();

export interface LineBucket {
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string } }): Promise<unknown>;
  head?(key: string): Promise<{ uploaded?: Date } | null>;
}

export interface LineEnv {
  HOOKS_BUCKET: LineBucket;
  LINE_CHANNEL_SECRET?: string;
  LINE_CHANNEL_ACCESS_TOKEN?: string;
  LINE_OFFERS_URL?: string;
}

export interface BuildOffer {
  id: string;
  name: string;
  thaiName: string;
  summary: string;
  fromThb: number;
  toThb: number;
  depositThb: number;
  depositUrl: string;
  maintenanceThb: number;
  maintenanceUrl: string;
}

export interface SeoPlan {
  id: string;
  name: string;
  detail: string;
  thb: number;
  monthly: boolean;
  thbUrl: string;
}

export interface OffersDoc {
  version: number;
  pricing_url?: string;
  build_offers: BuildOffer[];
  seo_plans: SeoPlan[];
}

interface LineSource { type: string; userId?: string }
export interface LineEvent {
  type: string;
  webhookEventId?: string;
  timestamp?: number;
  replyToken?: string;
  source?: LineSource;
  message?: { type: string; text?: string };
  postback?: { data?: string };
}

// --- signature -------------------------------------------------------------------------------

function toBase64(buffer: ArrayBuffer): string {
  let s = '';
  for (const b of new Uint8Array(buffer)) s += String.fromCharCode(b);
  return btoa(s);
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export async function computeLineSignature(secret: string, rawBody: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return toBase64(await crypto.subtle.sign('HMAC', key, encoder.encode(rawBody)));
}

export async function verifyLineSignature(header: string | null, rawBody: string, secret: string): Promise<boolean> {
  if (!header) return false;
  return timingSafeEqual(header.trim(), await computeLineSignature(secret, rawBody));
}

// --- what the customer asked for ---------------------------------------------------------------

const PRICE_WORDS = ['ราคา', 'แพ็กเกจ', 'แพคเกจ', 'แพ็คเกจ', 'ค่าใช้จ่าย', 'เท่าไหร่', 'เท่าไร', 'สนใจ', 'ซื้อ', 'สั่ง',
  'จ่าย', 'มัดจำ', 'บริการ', 'price', 'pricing', 'package', 'buy', 'offer'];

export type Intent = 'offers' | 'other' | 'ignore';

export function intentOf(event: LineEvent): Intent {
  if (event.source?.type !== 'user' || !event.replyToken) return 'ignore'; // groups/rooms: stay quiet
  if (event.type === 'follow') return 'offers';
  if (event.type === 'postback') return event.postback?.data === 'offers' ? 'offers' : 'other';
  if (event.type !== 'message') return 'ignore';
  if (event.message?.type !== 'text') return 'other';
  const text = (event.message.text ?? '').toLowerCase();
  return PRICE_WORDS.some((w) => text.includes(w)) ? 'offers' : 'other';
}

// --- messages ----------------------------------------------------------------------------------

const thb = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const formatThb = (n: number) => `฿${thb.format(n)}`;

/** Stripe Payment Links accept client_reference_id (letters, digits, - and _ only, ≤200 chars). */
export function withReference(url: string, userId: string | undefined): string {
  if (!userId || !/^U[0-9a-f]{32}$/.test(userId)) return url;
  const u = new URL(url);
  u.searchParams.set('client_reference_id', `line_${userId}`);
  return u.toString();
}

const text = (t: string, size = 'sm', extra: Record<string, unknown> = {}) =>
  ({ type: 'text', text: t, size, wrap: true, ...extra });
const button = (label: string, uri: string, style: 'primary' | 'link' = 'primary') =>
  ({ type: 'button', style, height: 'sm', action: { type: 'uri', label, uri } });

function buildBubble(o: BuildOffer, userId: string | undefined, pricing: string) {
  return {
    type: 'bubble',
    size: 'kilo',
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm',
      contents: [
        text(o.thaiName, 'md', { weight: 'bold' }),
        text(o.summary, 'xs', { color: '#555555' }),
        text(`เริ่มต้น ${formatThb(o.fromThb)} (สูงสุดราว ${formatThb(o.toThb)} ตามขอบเขต)`, 'sm', { weight: 'bold' }),
        text(`มัดจำ 50% ของราคาเริ่มต้น ${formatThb(o.depositThb)} · ดูแลรายเดือน ${formatThb(o.maintenanceThb)}`, 'xs', { color: '#555555' }),
      ],
    },
    footer: {
      type: 'box', layout: 'vertical', spacing: 'sm',
      contents: [
        button(`จ่ายมัดจำ ${formatThb(o.depositThb)}`, withReference(o.depositUrl, userId)),
        button('ดูรายละเอียดและเงื่อนไข', pricing, 'link'),
      ],
    },
  };
}

function seoBubble(plans: SeoPlan[], userId: string | undefined, pricing: string) {
  return {
    type: 'bubble',
    size: 'kilo',
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm',
      contents: [
        text('รายงาน SEO จาก Search Console', 'md', { weight: 'bold' }),
        ...plans.map((p) => text(`${p.name}: ${formatThb(p.thb)}${p.monthly ? ' / เดือน' : ''}`, 'sm')),
      ],
    },
    footer: {
      type: 'box', layout: 'vertical', spacing: 'sm',
      contents: [
        ...plans.map((p) => button(`${p.name} ${formatThb(p.thb)}`.slice(0, 40), withReference(p.thbUrl, userId))),
        button('ดูรายละเอียดและเงื่อนไข', pricing, 'link'),
      ],
    },
  };
}

export function offersMessages(doc: OffersDoc, userId: string | undefined) {
  const pricing = doc.pricing_url ?? PRICING_URL;
  const bubbles = [
    ...doc.build_offers.map((o) => buildBubble(o, userId, pricing)),
    ...(doc.seo_plans.length ? [seoBubble(doc.seo_plans, userId, pricing)] : []),
  ].slice(0, 12); // LINE carousel limit
  return [
    { type: 'text', text: 'แพ็กเกจและราคาครับ 👇 กดจ่ายมัดจำได้เลย (บัตร / PromptPay) หรือพิมพ์คำถามทิ้งไว้ ทีมงานจะตอบในแชตนี้ภายใน 2 วันทำการ' },
    { type: 'flex', altText: 'แพ็กเกจและราคา', contents: { type: 'carousel', contents: bubbles } },
  ];
}

export function fallbackOffersMessages() {
  return [{ type: 'text', text: `ดูแพ็กเกจ ราคา และปุ่มชำระเงินได้ที่ ${PRICING_URL}` }];
}

export function ackMessages() {
  return [{
    type: 'text',
    text: 'ได้รับข้อความแล้วครับ ทีมงานจะตอบกลับในแชตนี้ภายใน 2 วันทำการ',
    quickReply: { items: [{ type: 'action', action: { type: 'postback', label: 'ดูแพ็กเกจและราคา', data: 'offers', displayText: 'ดูแพ็กเกจและราคา' } }] },
  }];
}

// --- I/O ---------------------------------------------------------------------------------------

export function isOffersDoc(v: unknown): v is OffersDoc {
  const d = v as OffersDoc;
  return !!d && d.version === 1 && Array.isArray(d.build_offers) && Array.isArray(d.seo_plans)
    && d.build_offers.every((o) => typeof o?.depositUrl === 'string' && o.depositUrl.startsWith('https://buy.stripe.com/'))
    && d.seo_plans.every((p) => typeof p?.thbUrl === 'string' && p.thbUrl.startsWith('https://buy.stripe.com/'));
}

export async function loadOffers(env: LineEnv, fetcher: typeof fetch = fetch): Promise<OffersDoc | null> {
  try {
    const res = await fetcher(env.LINE_OFFERS_URL ?? DEFAULT_OFFERS_URL, {
      signal: AbortSignal.timeout(OFFERS_TIMEOUT_MS),
      // Cloudflare edge cache: a price change on the site reaches LINE within 5 minutes.
      cf: { cacheTtl: 300, cacheEverything: true },
    } as RequestInit);
    if (!res.ok) return null;
    const doc: unknown = await res.json();
    return isOffersDoc(doc) ? doc : null;
  } catch {
    return null;
  }
}

async function reply(env: LineEnv, replyToken: string, messages: unknown[], fetcher: typeof fetch): Promise<boolean> {
  try {
    const res = await fetcher(LINE_REPLY_URL, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ replyToken, messages }),
      signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
    });
    if (!res.ok) console.warn('line: reply failed', res.status);
    return res.ok;
  } catch {
    console.warn('line: reply error');
    return false;
  }
}

const ackKey = (userId: string) => `control/line/acked/${userId}`;

/** Acknowledge free text at most once a day per customer, so a live conversation is not spammed. */
async function shouldAck(env: LineEnv, userId: string | undefined, nowMs: number): Promise<boolean> {
  if (!userId || !env.HOOKS_BUCKET.head) return true;
  try {
    const marker = await env.HOOKS_BUCKET.head(ackKey(userId));
    if (marker?.uploaded && nowMs - marker.uploaded.getTime() < ACK_EVERY_SECONDS * 1000) return false;
  } catch {
    return true;
  }
  return true;
}

export async function respond(event: LineEvent, env: LineEnv, fetcher: typeof fetch = fetch, nowMs = Date.now()): Promise<void> {
  const intent = intentOf(event);
  if (intent === 'ignore' || !event.replyToken) return;
  const userId = event.source?.userId;
  if (intent === 'offers') {
    const doc = await loadOffers(env, fetcher);
    await reply(env, event.replyToken, doc ? offersMessages(doc, userId) : fallbackOffersMessages(), fetcher);
    return;
  }
  if (!(await shouldAck(env, userId, nowMs))) return;
  if ((await reply(env, event.replyToken, ackMessages(), fetcher)) && userId) {
    await env.HOOKS_BUCKET.put(ackKey(userId), '', { httpMetadata: { contentType: 'text/plain' } }).catch(() => undefined);
  }
}

export function lineObjectKey(events: LineEvent[], rawBody: string, nowMs: number): Promise<string> | string {
  const first = events[0];
  const d = new Date(first?.timestamp ?? nowMs);
  const day = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
  const id = first?.webhookEventId;
  if (id && /^[0-9A-Za-z]+$/.test(id)) return `bronze/line/${day}/${id}.json`;
  return crypto.subtle.digest('SHA-256', encoder.encode(rawBody)).then((h) =>
    `bronze/line/${day}/sha256-${Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, '0')).join('')}.json`);
}
