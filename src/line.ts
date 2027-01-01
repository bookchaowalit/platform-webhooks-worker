// LINE OA sales bot for hooks.bookchaowalit.com/line (Messaging API webhook).
// A customer who adds the OA, taps the rich menu or types a price word gets the same offers and
// live Stripe Payment Links as agency.bookchaowalit.com/pricing (read from /offers.json, so LINE
// never drifts from the web). Paying happens on Stripe; the existing stripe-relay then sends the
// owner's 💰 ping and feeds revenue. Each link carries client_reference_id=line_<ref>, a random
// reference mapped to the LINE user in R2 (control/line/refs/<ref>), so a checkout session can be
// traced back to its chat without putting the LINE user id in a link that may be shared.

export const LINE_REPLY_URL = 'https://api.line.me/v2/bot/message/reply';
export const DEFAULT_OFFERS_URL = 'https://agency.bookchaowalit.com/offers.json';
export const PRICING_URL = 'https://agency.bookchaowalit.com/pricing/';
export const ACK_EVERY_SECONDS = 24 * 60 * 60;
const OFFERS_TIMEOUT_MS = 5_000;
const REPLY_TIMEOUT_MS = 10_000;

const encoder = new TextEncoder();

export interface LineBucket {
  /** With onlyIf.etagDoesNotMatch '*', R2 writes only when the key is absent and returns null otherwise. */
  put(key: string, value: string, options?: { httpMetadata?: { contentType?: string }; onlyIf?: { etagDoesNotMatch?: string } }): Promise<unknown>;
  head?(key: string): Promise<{ uploaded?: Date } | null>;
}

export interface LineEnv {
  /** Separate R2 bucket (solo-empire-line): chat data never shares a bucket with the Stripe relay's token. */
  LINE_BUCKET?: LineBucket;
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

export async function computeLineSignature(secret: string, rawBody: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const data = typeof rawBody === 'string' ? encoder.encode(rawBody) : new Uint8Array(rawBody);
  return toBase64(await crypto.subtle.sign('HMAC', key, data));
}

export async function verifyLineSignature(header: string | null, rawBody: string | Uint8Array, secret: string): Promise<boolean> {
  if (!header) return false;
  return timingSafeEqual(header.trim(), await computeLineSignature(secret, rawBody));
}

// --- what the customer asked for ---------------------------------------------------------------

// The catalog (with payment links) goes out only on the follow event, the rich-menu / quick-reply
// postback `offers`, or a message that is exactly one of these short commands (what the rich menu sends).
// Free text is never read for intent: "ราคา" inside a project description or "ชำระไปเมื่อวาน" after a
// payment must reach a person, not trigger a fresh payment link. Such text gets the acknowledgement,
// which carries the "ดูแพ็กเกจและราคา" quick reply.
export const CATALOG_COMMANDS = ['ดูราคา', 'ราคา', 'ขอดูราคา', 'แพ็กเกจ', 'ดูแพ็กเกจ', 'ดูแพ็กเกจและราคา', 'แพ็กเกจและราคา',
  'price', 'prices', 'pricing', 'packages'];
const normalize = (t: string) => t.normalize('NFC').toLowerCase().replace(/[\s.!?,ๆ]+/g, '').replace(/(ครับ|ค่ะ|คะ|นะ|จ้า)$/u, '');
const COMMAND_SET = new Set(CATALOG_COMMANDS.map(normalize));
/** True when a whole message is one of the short catalog commands (shared with the Telegram bot). */
export const isCatalogCommand = (t: string) => COMMAND_SET.has(normalize(t));

export const QUOTE_PREFIX = 'ขอใบเสนอราคา';
/** After a quote request, free text is the project description: no catalog, no auto replies, for this long. */
export const QUOTING_SECONDS = 7 * 24 * 60 * 60;

export type Intent = 'offers' | 'quote' | 'other' | 'ignore';

export function intentOf(event: LineEvent): Intent {
  if (event.source?.type !== 'user' || !event.replyToken) return 'ignore'; // groups/rooms: stay quiet
  if (event.type === 'follow') return 'offers';
  if (event.type === 'postback') return event.postback?.data === 'offers' ? 'offers' : 'other';
  if (event.type !== 'message') return 'ignore';
  if (event.message?.type !== 'text') return 'other';
  const text = (event.message.text ?? '').trim();
  if (text.startsWith(QUOTE_PREFIX)) return 'quote';
  return isCatalogCommand(text) ? 'offers' : 'other';
}

// --- messages ----------------------------------------------------------------------------------

const thb = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
export const formatThb = (n: number) => `฿${thb.format(n)}`;

/** Stripe Payment Links accept client_reference_id (letters, digits, - and _ only, ≤200 chars). */
export function withReference(url: string, ref: string | undefined, channel: 'line' | 'tg' = 'line'): string {
  if (!ref || !/^[0-9a-f]{32}$/.test(ref)) return url;
  const u = new URL(url);
  u.searchParams.set('client_reference_id', `${channel}_${ref}`);
  return u.toString();
}

export function newReference(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

export const refKey = (ref: string) => `control/line/refs/${ref}`;

const text = (t: string, size = 'sm', extra: Record<string, unknown> = {}) =>
  ({ type: 'text', text: t, size, wrap: true, ...extra });
const button = (label: string, uri: string, style: 'primary' | 'link' = 'primary') =>
  ({ type: 'button', style, height: 'sm', action: { type: 'uri', label, uri } });
const say = (label: string, message: string) =>
  ({ type: 'button', style: 'primary', height: 'sm', action: { type: 'message', label, text: message } });

function buildBubble(o: BuildOffer, ref: string | undefined, pricing: string) {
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
        // Build work is quoted first (terms: the deposit starts work after the quote is agreed).
        say('ขอใบเสนอราคา', `${QUOTE_PREFIX}: ${o.thaiName}`.slice(0, 300)),
        button(`ตกลงใบเสนอราคาแล้ว: จ่ายมัดจำ ${formatThb(o.depositThb)}`.slice(0, 40), withReference(o.depositUrl, ref), 'link'),
        button('ดูรายละเอียดและเงื่อนไข', pricing, 'link'),
      ],
    },
  };
}

function seoBubble(plans: SeoPlan[], ref: string | undefined, pricing: string) {
  return {
    type: 'bubble',
    size: 'kilo',
    body: {
      type: 'box', layout: 'vertical', spacing: 'sm',
      contents: [
        text('รายงาน SEO จาก Search Console', 'md', { weight: 'bold' }),
        ...plans.map((p) => text(`${p.name}: ${formatThb(p.thb)}${p.monthly ? ' / เดือน (บัตรเท่านั้น)' : ' (บัตร / PromptPay)'}`, 'sm')),
      ],
    },
    footer: {
      type: 'box', layout: 'vertical', spacing: 'sm',
      contents: [
        ...plans.map((p) => button(`${p.name} ${formatThb(p.thb)}`.slice(0, 40), withReference(p.thbUrl, ref))),
        button('ดูรายละเอียดและเงื่อนไข', pricing, 'link'),
      ],
    },
  };
}

/** LINE limits a carousel to 12 bubbles and 50 KB; above that the bot sends the plain /pricing link. */
export const MAX_CAROUSEL_BYTES = 45_000;

export function offersMessages(doc: OffersDoc, ref: string | undefined) {
  // The details button always points at our own /pricing, never at a URL taken from the feed.
  const pricing = PRICING_URL;
  const bubbles = [
    ...doc.build_offers.map((o) => buildBubble(o, ref, pricing)),
    ...(doc.seo_plans.length ? [seoBubble(doc.seo_plans, ref, pricing)] : []),
  ];
  if (bubbles.length === 0 || bubbles.length > 12
      || encoder.encode(JSON.stringify(bubbles)).byteLength > MAX_CAROUSEL_BYTES) return fallbackOffersMessages();
  return [
    { type: 'text', text: 'แพ็กเกจและราคาครับ 👇\nงานระบบ: กด "ขอใบเสนอราคา" แล้วเล่างานที่อยากได้ ทีมงานจะคุยขอบเขตและส่งใบเสนอราคาในแชตนี้ภายใน 2 วันทำการ มัดจำ 50% จ่ายหลังตกลงใบเสนอราคาแล้ว\nรายงาน SEO: ราคาคงที่ จ่ายได้ทันที (แบบครั้งเดียว: บัตร / PromptPay · แบบรายเดือน: บัตรเท่านั้น)' },
    { type: 'flex', altText: 'แพ็กเกจและราคา', contents: { type: 'carousel', contents: bubbles } },
  ];
}

export function fallbackOffersMessages() {
  return [{ type: 'text', text: `ดูแพ็กเกจ ราคา และปุ่มชำระเงินได้ที่ ${PRICING_URL}` }];
}

export function quoteMessages() {
  return [{ type: 'text', text: 'รับเรื่องขอใบเสนอราคาแล้วครับ ช่วยเล่าสั้น ๆ ว่าธุรกิจทำอะไร อยากให้ระบบช่วยงานไหน และอยากเริ่มใช้เมื่อไร ทีมงานจะคุยขอบเขตและส่งใบเสนอราคาในแชตนี้ภายใน 2 วันทำการ' }];
}

export function ackMessages() {
  return [{
    type: 'text',
    text: 'ได้รับข้อความแล้วครับ ทีมงานจะตอบกลับในแชตนี้ภายใน 2 วันทำการ',
    quickReply: { items: [{ type: 'action', action: { type: 'postback', label: 'ดูแพ็กเกจและราคา', data: 'offers', displayText: 'ดูแพ็กเกจและราคา' } }] },
  }];
}

// --- I/O ---------------------------------------------------------------------------------------

const STRIPE_LINK = /^https:\/\/buy\.stripe\.com\/[A-Za-z0-9]{1,200}$/;
const stripeLink = (v: unknown) => typeof v === 'string' && STRIPE_LINK.test(v);
const shortText = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
const amount = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 10_000_000;

export function isOffersDoc(v: unknown): v is OffersDoc {
  const d = v as OffersDoc;
  if (!d || d.version !== 1 || !Array.isArray(d.build_offers) || !Array.isArray(d.seo_plans)) return false;
  const bubbles = d.build_offers.length + (d.seo_plans.length ? 1 : 0);
  if (bubbles === 0 || bubbles > 12 || d.seo_plans.length > 3) return false;
  return d.build_offers.every((o) => !!o && shortText(o.id, 40) && /^[a-z0-9-]+$/.test(o.id) && shortText(o.name, 60) && shortText(o.thaiName, 80) && shortText(o.summary, 300)
      && amount(o.fromThb) && amount(o.toThb) && amount(o.depositThb) && amount(o.maintenanceThb)
      && stripeLink(o.depositUrl))
    && d.seo_plans.every((p) => !!p && shortText(p.name, 30) && amount(p.thb) && typeof p.monthly === 'boolean'
      && stripeLink(p.thbUrl));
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

export async function reply(env: Pick<LineEnv, 'LINE_CHANNEL_ACCESS_TOKEN'>, replyToken: string, messages: unknown[], fetcher: typeof fetch): Promise<boolean> {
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
const quotingKey = (userId: string) => `control/line/quoting/${userId}`;

async function within(env: LineEnv, key: string, seconds: number, nowMs: number): Promise<boolean> {
  if (!env.LINE_BUCKET?.head) return false;
  try {
    const marker = await env.LINE_BUCKET.head(key);
    return !!marker?.uploaded && nowMs - marker.uploaded.getTime() < seconds * 1000;
  } catch {
    return false;
  }
}

export async function respond(event: LineEvent, env: LineEnv, fetcher: typeof fetch = fetch, nowMs = Date.now()): Promise<void> {
  const intent = intentOf(event);
  if (intent === 'ignore' || !event.replyToken) return;
  const userId = event.source?.userId;
  // While a quote is being discussed, text that mentions prices goes to the owner too; only the
  // rich-menu postback or a new follow still shows the catalog.
  if (intent === 'offers' && event.type === 'message' && userId
      && await within(env, quotingKey(userId), QUOTING_SECONDS, nowMs)) return;
  if (intent === 'offers') {
    const doc = await loadOffers(env, fetcher);
    let ref: string | undefined;
    if (doc && userId && env.LINE_BUCKET) {
      const candidate = newReference();
      try {
        await env.LINE_BUCKET.put(refKey(candidate), JSON.stringify({ line_user_id: userId, created_at: new Date(nowMs).toISOString() }),
          { httpMetadata: { contentType: 'application/json' } });
        ref = candidate;
      } catch {
        ref = undefined; // links still work, just without the chat reference
      }
    }
    await reply(env, event.replyToken, doc ? offersMessages(doc, ref) : fallbackOffersMessages(), fetcher);
    return;
  }
  // Inside the quiet window a repeated quote request is a follow-up for the owner: no auto reply,
  // and the window is not restarted.
  if (intent === 'quote' && userId && await within(env, quotingKey(userId), QUOTING_SECONDS, nowMs)) return;
  if (intent === 'quote') {
    // A quote request gets an answer and opens a quiet window for the project description.
    if ((await reply(env, event.replyToken, quoteMessages(), fetcher)) && userId) {
      await env.LINE_BUCKET?.put(quotingKey(userId), '', { httpMetadata: { contentType: 'text/plain' } }).catch(() => undefined);
    }
    return;
  }
  if (userId && await within(env, quotingKey(userId), QUOTING_SECONDS, nowMs)) return; // the owner is on it
  if (userId && await within(env, ackKey(userId), ACK_EVERY_SECONDS, nowMs)) return;
  if ((await reply(env, event.replyToken, ackMessages(), fetcher)) && userId) {
    await env.LINE_BUCKET?.put(ackKey(userId), '', { httpMetadata: { contentType: 'text/plain' } }).catch(() => undefined);
  }
}

/** One object per event, named by its own webhookEventId (or a hash of the event when it has none). */
export async function lineEventKey(event: LineEvent, nowMs: number): Promise<string> {
  const d = new Date(typeof event.timestamp === 'number' ? event.timestamp : nowMs);
  const day = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
  const id = event.webhookEventId;
  if (typeof id === 'string' && /^[0-9A-Za-z]{1,64}$/.test(id)) return `bronze/line/${day}/${id}.json`;
  const h = await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(event)));
  return `bronze/line/${day}/sha256-${Array.from(new Uint8Array(h), (b) => b.toString(16).padStart(2, '0')).join('')}.json`;
}
