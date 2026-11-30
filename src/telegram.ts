// Telegram sales bot for hooks.bookchaowalit.com/telegram (Bot API webhook).
// Same offers and rules as the LINE bot (src/line.ts): prices and live Stripe Payment Links come from
// agency offers.json, build work is quoted before the deposit, free text is never read for intent.
// Telegram has no separate admin inbox, so the bot relays: every customer message is forwarded to the
// owner's chat, and the owner's reply to that forwarded message goes back to the customer.

import {
  ACK_EVERY_SECONDS, formatThb, isCatalogCommand, loadOffers, newReference, PRICING_URL, QUOTE_PREFIX,
  QUOTING_SECONDS, withReference, type LineBucket, type OffersDoc,
} from './line.js';

export const TELEGRAM_API = 'https://api.telegram.org';
const SEND_TIMEOUT_MS = 10_000;

export interface TelegramEnv {
  /** Separate R2 bucket (solo-empire-telegram): chats never share a bucket with the Stripe relay token. */
  TELEGRAM_BUCKET?: LineBucket & { get?(key: string): Promise<{ text(): Promise<string> } | null> };
  TELEGRAM_SALES_BOT_TOKEN?: string;
  /** Sent by Telegram in X-Telegram-Bot-Api-Secret-Token (set with setWebhook secret_token). */
  TELEGRAM_SALES_WEBHOOK_SECRET?: string;
  /** The owner's private chat with the sales bot: customer messages are relayed here. */
  TELEGRAM_OWNER_CHAT_ID?: string;
  LINE_OFFERS_URL?: string;
}

interface TgUser { id: number; first_name?: string; last_name?: string; username?: string }
interface TgChat { id: number; type: string }
export interface TgMessage {
  message_id: number;
  date?: number;
  chat: TgChat;
  from?: TgUser;
  text?: string;
  caption?: string;
  reply_to_message?: { message_id: number };
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  callback_query?: { id: string; from: TgUser; data?: string; message?: { chat: TgChat } };
}

type Button = { text: string; url?: string; callback_data?: string };
export interface Outgoing { chat_id: number | string; text: string; parse_mode?: 'HTML'; reply_markup?: { inline_keyboard: Button[][] }; disable_web_page_preview?: boolean }

// --- keys ----------------------------------------------------------------------------------------

export const tgRefKey = (ref: string) => `control/telegram/refs/${ref}`;
const ackKey = (chatId: number) => `control/telegram/acked/${chatId}`;
const quotingKey = (chatId: number) => `control/telegram/quoting/${chatId}`;
/** owner-side relayed message id → customer chat id, so a reply finds its way back. */
// Telegram message ids are only unique within a chat, so the key carries the owner chat too.
export const relayKey = (ownerChatId: string, ownerMessageId: number) => `control/telegram/relay/${ownerChatId}/${ownerMessageId}`;

export function updateKey(update: TgUpdate, nowMs: number): string {
  const seconds = (update.message ?? update.edited_message)?.date;
  const d = new Date(typeof seconds === 'number' ? seconds * 1000 : nowMs);
  const day = `${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${String(d.getUTCDate()).padStart(2, '0')}`;
  return `bronze/telegram/${day}/${update.update_id}.json`;
}

// --- secret header -------------------------------------------------------------------------------

export function verifyTelegramSecret(header: string | null, secret: string): boolean {
  if (!header || header.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i++) diff |= header.charCodeAt(i) ^ secret.charCodeAt(i);
  return diff === 0;
}

// --- messages ------------------------------------------------------------------------------------

/** Telegram allows 1–64 bytes of callback_data; an id that does not fit falls back to a generic quote. */
export function quoteCallback(offerId: string): string {
  const data = `quote:${offerId}`;
  return new TextEncoder().encode(data).byteLength <= 64 ? data : 'quote:';
}

const esc = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const OFFERS_BUTTON: Button = { text: 'ดูแพ็กเกจและราคา', callback_data: 'offers' };

export function offersMessage(chatId: number, doc: OffersDoc, ref: string | undefined): Outgoing {
  const lines = ['<b>แพ็กเกจและราคา</b>', ''];
  const keyboard: Button[][] = [];
  for (const o of doc.build_offers) {
    lines.push(`<b>${esc(o.thaiName)}</b>`,
      `เริ่มต้น ${formatThb(o.fromThb)} (สูงสุดราว ${formatThb(o.toThb)} ตามขอบเขต) · มัดจำ ${formatThb(o.depositThb)}`, '');
    keyboard.push([
      { text: `ขอใบเสนอราคา · ${o.name}`.slice(0, 60), callback_data: quoteCallback(o.id) },
      { text: `ตกลงแล้ว: มัดจำ ${formatThb(o.depositThb)}`, url: withReference(o.depositUrl, ref, 'tg') },
    ]);
  }
  if (doc.seo_plans.length) {
    lines.push('<b>รายงาน SEO จาก Search Console</b> (ราคาคงที่ จ่ายได้ทันที)');
    for (const p of doc.seo_plans) {
      lines.push(`${esc(p.name)}: ${formatThb(p.thb)}${p.monthly ? ' / เดือน (บัตรเท่านั้น)' : ' (บัตร / PromptPay)'}`);
      keyboard.push([{ text: `${p.name} ${formatThb(p.thb)}`.slice(0, 60), url: withReference(p.thbUrl, ref, 'tg') }]);
    }
    lines.push('');
  }
  lines.push('งานระบบ: กด "ขอใบเสนอราคา" แล้วเล่างานที่อยากได้ ทีมงานจะคุยขอบเขตและส่งใบเสนอราคาในแชตนี้ภายใน 2 วันทำการ มัดจำ 50% จ่ายหลังตกลงใบเสนอราคาแล้ว');
  keyboard.push([{ text: 'รายละเอียดและเงื่อนไข', url: PRICING_URL }]);
  return { chat_id: chatId, text: lines.join('\n'), parse_mode: 'HTML', reply_markup: { inline_keyboard: keyboard }, disable_web_page_preview: true };
}

export const fallbackMessage = (chatId: number): Outgoing =>
  ({ chat_id: chatId, text: `ดูแพ็กเกจ ราคา และปุ่มชำระเงินได้ที่ ${PRICING_URL}` });

export const quoteMessage = (chatId: number, offerName: string | undefined): Outgoing => ({
  chat_id: chatId,
  text: `รับเรื่องขอใบเสนอราคา${offerName ? ` (${offerName})` : ''}แล้วครับ ช่วยเล่าสั้น ๆ ว่าธุรกิจทำอะไร อยากให้ระบบช่วยงานไหน และอยากเริ่มใช้เมื่อไร ทีมงานจะคุยขอบเขตและส่งใบเสนอราคาในแชตนี้ภายใน 2 วันทำการ`,
});

export const ackMessage = (chatId: number): Outgoing => ({
  chat_id: chatId,
  text: 'ได้รับข้อความแล้วครับ ทีมงานจะตอบกลับในแชตนี้ภายใน 2 วันทำการ',
  reply_markup: { inline_keyboard: [[OFFERS_BUTTON]] },
});

export const OWNER_HELP = 'นี่คือบัญชีเจ้าของ: ข้อความจากลูกค้าจะมาที่นี่เป็น 💬 ให้กด Reply ที่ข้อความนั้นแล้วพิมพ์ตอบ ระบบจะส่งถึงลูกค้า · พิมพ์ /prices เพื่อดูแพ็กเกจแบบที่ลูกค้าเห็น · ทดสอบฝั่งลูกค้าต้องใช้ Telegram บัญชีอื่น';

export const welcomeText = 'สวัสดีครับ รับทำระบบ LINE OA, เว็บไซต์, แดชบอร์ด และงานอัตโนมัติสำหรับธุรกิจ ดูแพ็กเกจด้านล่าง หรือพิมพ์เล่างานที่อยากได้ทิ้งไว้ได้เลย';

function customerLabel(from: TgUser | undefined, chatId: number): string {
  const name = [from?.first_name, from?.last_name].filter(Boolean).join(' ') || 'ลูกค้า';
  return `${name}${from?.username ? ` @${from.username}` : ''} (chat ${chatId})`;
}

// --- I/O -----------------------------------------------------------------------------------------

export async function tgCall(env: TelegramEnv, method: string, body: unknown, fetcher: typeof fetch): Promise<{ ok: boolean; result?: { message_id?: number } }> {
  try {
    const res = await fetcher(`${TELEGRAM_API}/bot${env.TELEGRAM_SALES_BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!res.ok) {
      console.warn('telegram: call failed', method, res.status);
      return { ok: false };
    }
    return (await res.json()) as { ok: boolean; result?: { message_id?: number } };
  } catch {
    console.warn('telegram: call error', method);
    return { ok: false };
  }
}

async function within(env: TelegramEnv, key: string, seconds: number, nowMs: number): Promise<boolean> {
  if (!env.TELEGRAM_BUCKET?.head) return false;
  try {
    const marker = await env.TELEGRAM_BUCKET.head(key);
    return !!marker?.uploaded && nowMs - marker.uploaded.getTime() < seconds * 1000;
  } catch {
    return false;
  }
}

const mark = (env: TelegramEnv, key: string, value = '') =>
  env.TELEGRAM_BUCKET?.put(key, value, { httpMetadata: { contentType: 'text/plain' } }).catch(() => undefined);

async function sendOffers(env: TelegramEnv, chatId: number, fetcher: typeof fetch, nowMs: number): Promise<void> {
  const doc = await loadOffers({ LINE_OFFERS_URL: env.LINE_OFFERS_URL }, fetcher);
  if (!doc) {
    await tgCall(env, 'sendMessage', fallbackMessage(chatId), fetcher);
    return;
  }
  let ref: string | undefined;
  if (env.TELEGRAM_BUCKET) {
    const candidate = newReference();
    try {
      await env.TELEGRAM_BUCKET.put(tgRefKey(candidate), JSON.stringify({ telegram_chat_id: chatId, created_at: new Date(nowMs).toISOString() }),
        { httpMetadata: { contentType: 'application/json' } });
      ref = candidate;
    } catch {
      ref = undefined;
    }
  }
  await tgCall(env, 'sendMessage', offersMessage(chatId, doc, ref), fetcher);
}

/** Telegram caps a message at 4,096 characters; leave room for the header and the Reply hint. */
export const RELAY_CHUNK = 3_500;

export function chunks(text: string, size = RELAY_CHUNK): string[] {
  const chars = [...text];
  const out: string[] = [];
  for (let i = 0; i < chars.length; i += size) out.push(chars.slice(i, i + size).join(''));
  return out.length ? out : [''];
}

/**
 * Forward a customer's message to the owner and remember where replies should go. A real message is
 * copied as it is (copyMessage keeps links, formatting, photos and files) under a short header naming
 * the customer; a synthetic one (the quote button) is sent as text, split under Telegram's limit.
 */
async function relayToOwner(env: TelegramEnv, msg: TgMessage, note: string, fetcher: typeof fetch): Promise<boolean> {
  if (!env.TELEGRAM_OWNER_CHAT_ID) return false;
  const label = `💬 ${note}${customerLabel(msg.from, msg.chat.id)}`;
  const sendText = async (text: string) => {
    const sent = await tgCall(env, 'sendMessage', { chat_id: env.TELEGRAM_OWNER_CHAT_ID, text }, fetcher);
    const id = sent.result?.message_id;
    // Without the mapping the owner's Reply cannot reach the customer, so it must be written.
    return sent.ok && typeof id === 'number' && (await saveRelay(env, id, msg.chat.id));
  };

  if (msg.message_id > 0) {
    const headerSent = await tgCall(env, 'sendMessage', { chat_id: env.TELEGRAM_OWNER_CHAT_ID, text: `${label}\n↩️ กด Reply ที่ข้อความนี้ หรือที่ข้อความของลูกค้าที่ตอบกลับหัวข้อนี้` }, fetcher);
    const headerId = headerSent.result?.message_id;
    const header = headerSent.ok && typeof headerId === 'number' && (await saveRelay(env, headerId, msg.chat.id));
    // The copy is posted as a reply to its header, so it is bound to this customer on screen too.
    const copied = await tgCall(env, 'copyMessage', {
      chat_id: env.TELEGRAM_OWNER_CHAT_ID, from_chat_id: msg.chat.id, message_id: msg.message_id,
      ...(typeof headerId === 'number' ? { reply_parameters: { message_id: headerId, allow_sending_without_reply: true } } : {}),
    }, fetcher);
    const id = copied.result?.message_id;
    const copyOk = copied.ok && typeof id === 'number' && (await saveRelay(env, id, msg.chat.id));
    return header && copyOk;
  }

  const parts = chunks(msg.text ?? '');
  let delivered = true;
  for (const [i, part] of parts.entries()) {
    const page = parts.length > 1 ? ` [${i + 1}/${parts.length}]` : '';
    if (!(await sendText(`${label}${page}\n\n${part}\n\n↩️ ตอบกลับข้อความนี้ (Reply) เพื่อส่งถึงลูกค้า`))) delivered = false;
  }
  return delivered;
}

async function saveRelay(env: TelegramEnv, ownerMessageId: number, customerChatId: number): Promise<boolean> {
  if (!env.TELEGRAM_BUCKET) return false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await env.TELEGRAM_BUCKET.put(relayKey(env.TELEGRAM_OWNER_CHAT_ID ?? '', ownerMessageId), String(customerChatId), { httpMetadata: { contentType: 'text/plain' } });
      return true;
    } catch {
      // retry
    }
  }
  return false;
}

/** Shown when the owner could not be reached, so the customer is never told someone will answer. */
export const unreachableMessage = (chatId: number): Outgoing => ({
  chat_id: chatId,
  text: 'ขออภัยครับ ตอนนี้ระบบส่งต่อข้อความขัดข้อง กรุณาติดต่อทางอีเมล bookchaowalit.work@gmail.com หรือดูแพ็กเกจได้ที่ https://agency.bookchaowalit.com/pricing/',
  disable_web_page_preview: true,
});

/** The owner replied to a relayed message: send the text back to that customer. */
async function relayToCustomer(env: TelegramEnv, msg: TgMessage, fetcher: typeof fetch): Promise<void> {
  const ownerChat = Number(env.TELEGRAM_OWNER_CHAT_ID);
  const replyTo = msg.reply_to_message?.message_id;
  if (typeof replyTo !== 'number' || !env.TELEGRAM_BUCKET?.get) {
    await tgCall(env, 'sendMessage', { chat_id: ownerChat, text: 'ส่งไม่ได้: ให้กด Reply ที่ข้อความ 💬 ของลูกค้า แล้วพิมพ์ข้อความ' }, fetcher);
    return;
  }
  const target = await env.TELEGRAM_BUCKET.get(relayKey(env.TELEGRAM_OWNER_CHAT_ID ?? '', replyTo)).then((o) => o?.text()).catch(() => undefined);
  if (!target || !/^-?\d+$/.test(target)) {
    await tgCall(env, 'sendMessage', { chat_id: ownerChat, text: 'ไม่พบลูกค้าของข้อความนี้ (Reply ได้เฉพาะข้อความ 💬 ที่บอทส่งต่อมา)' }, fetcher);
    return;
  }
  // copyMessage keeps links, formatting, photos and files exactly as the owner sent them.
  const sent = await tgCall(env, 'copyMessage', { chat_id: Number(target), from_chat_id: ownerChat, message_id: msg.message_id }, fetcher);
  await tgCall(env, 'sendMessage', { chat_id: ownerChat, text: sent.ok ? '✅ ส่งถึงลูกค้าแล้ว' : '❌ ส่งไม่สำเร็จ (ลูกค้าอาจบล็อกบอท)' }, fetcher);
}

/** One marker per update_id; its value is the claim time in ms. */
export const updateMarker = (id: number) => `control/telegram/updates/${id}`;

/**
 * Telegram re-sends an update it got no 200 for, within its 24 h retention; it can restart update_id at a
 * random value after a quiet week. So a marker younger than UPDATE_REUSE_MS means "already handled", and an
 * older one belongs to a recycled id and is taken over (no time boundary can split one update's re-sends).
 */
export const UPDATE_REUSE_MS = 2 * 86_400_000;

/** Telegram re-sends an update it did not get a 200 for: handle each update_id once. */
export async function handleUpdate(update: TgUpdate, env: TelegramEnv, fetcher: typeof fetch = fetch, nowMs = Date.now()): Promise<void> {
  if (env.TELEGRAM_BUCKET) {
    // Atomic claim: only the first request for an update_id gets to write the marker.
    // A write error throws (the route answers 503 and Telegram re-sends); only a failed
    // precondition (null) means the update was already claimed.
    const key = updateMarker(update.update_id);
    const claimed = await env.TELEGRAM_BUCKET.put(key, String(nowMs), {
      httpMetadata: { contentType: 'text/plain' }, onlyIf: { etagDoesNotMatch: '*' },
    });
    if (!claimed) {
      const previous = Number(await env.TELEGRAM_BUCKET.get?.(key).then((o) => o?.text()).catch(() => undefined));
      if (!(nowMs - previous > UPDATE_REUSE_MS)) return; // a re-send (or an unreadable marker): skip
      await env.TELEGRAM_BUCKET.put(key, String(nowMs), { httpMetadata: { contentType: 'text/plain' } });
    }
  }
  return handleOnce(update, env, fetcher, nowMs);
}

async function handleOnce(update: TgUpdate, env: TelegramEnv, fetcher: typeof fetch, nowMs: number): Promise<void> {
  const cb = update.callback_query;
  if (cb) {
    if (cb.message?.chat.type !== 'private') return;
    const chatId = cb.message.chat.id;
    await tgCall(env, 'answerCallbackQuery', { callback_query_id: cb.id }, fetcher);
    if (cb.data === 'offers') return sendOffers(env, chatId, fetcher, nowMs);
    if (cb.data?.startsWith('quote:')) {
      const offerId = cb.data.slice('quote:'.length);
      const doc = await loadOffers({ LINE_OFFERS_URL: env.LINE_OFFERS_URL }, fetcher);
      const name = doc?.build_offers.find((o) => o.id === offerId)?.thaiName;
      // Same quiet window as a typed quote request: inside it the owner still sees the tap, the customer
      // gets no second automatic message and the window is not restarted.
      const quoting = await within(env, quotingKey(chatId), QUOTING_SECONDS, nowMs);
      const relayed = await relayToOwner(env, { message_id: 0, chat: cb.message.chat, from: cb.from, text: `${QUOTE_PREFIX}: ${name ?? offerId}` }, '📝 ขอใบเสนอราคา · ', fetcher);
      if (!relayed) {
        await tgCall(env, 'sendMessage', unreachableMessage(chatId), fetcher);
        return;
      }
      if (quoting) return;
      const sent = await tgCall(env, 'sendMessage', quoteMessage(chatId, name), fetcher);
      if (sent.ok) await mark(env, quotingKey(chatId));
    }
    return;
  }

  // A customer edited an earlier message (amount, phone, details): show the owner the new version.
  const edited = update.edited_message;
  if (edited) {
    if (edited.chat.type !== 'private' || String(edited.chat.id) === env.TELEGRAM_OWNER_CHAT_ID) return;
    // No ack on success (the customer already had one); if the owner cannot get the new version, say so.
    // A text edit is sent as the text that came with this event (copyMessage would fetch whatever the message
    // says now, so two quick edits could both show the last one); media edits are still copied.
    const version = edited.text ? { ...edited, message_id: 0 } : edited;
    if (!(await relayToOwner(env, version, '✏️ แก้ไขข้อความ · ', fetcher))) await tgCall(env, 'sendMessage', unreachableMessage(edited.chat.id), fetcher);
    return;
  }

  const msg = update.message;
  if (!msg || msg.chat.type !== 'private') return; // groups and channels: stay quiet, store nothing
  const chatId = msg.chat.id;

  if (env.TELEGRAM_OWNER_CHAT_ID && String(chatId) === env.TELEGRAM_OWNER_CHAT_ID) {
    // A Reply to a relayed message is always an answer for the customer, even if it starts with "/".
    if (msg.reply_to_message) return relayToCustomer(env, msg, fetcher);
    const cmd = (msg.text ?? '').trim();
    if (cmd === '/prices' || cmd === '/pricing') return sendOffers(env, chatId, fetcher, nowMs); // preview
    if (cmd.startsWith('/')) {
      await tgCall(env, 'sendMessage', { chat_id: chatId, text: OWNER_HELP }, fetcher);
      return;
    }
    return relayToCustomer(env, msg, fetcher);
  }

  const text = (msg.text ?? '').trim();
  if (text === '/start' || text.startsWith('/start ')) {
    await tgCall(env, 'sendMessage', { chat_id: chatId, text: welcomeText }, fetcher);
    return sendOffers(env, chatId, fetcher, nowMs);
  }
  // While a quote is being discussed every typed message, price words included, goes to the owner
  // (same rule as LINE); /prices and the button still show the catalog.
  const quoting = await within(env, quotingKey(chatId), QUOTING_SECONDS, nowMs);
  if (text === '/prices' || text === '/pricing' || (!quoting && isCatalogCommand(text))) return sendOffers(env, chatId, fetcher, nowMs);

  // Free text (or a photo, file …): always to the owner; the customer gets at most one ack a day and
  // none while a quote is being discussed. If the owner cannot be reached, say so instead.
  const isQuote = text.startsWith(QUOTE_PREFIX);
  const relayed = await relayToOwner(env, msg, isQuote ? '📝 ขอใบเสนอราคา · ' : '', fetcher);
  if (!relayed) {
    await tgCall(env, 'sendMessage', unreachableMessage(chatId), fetcher);
    return;
  }
  if (isQuote && !quoting) {
    const sent = await tgCall(env, 'sendMessage', quoteMessage(chatId, undefined), fetcher);
    if (sent.ok) await mark(env, quotingKey(chatId));
    return;
  }
  if (quoting) return;
  if (await within(env, ackKey(chatId), ACK_EVERY_SECONDS, nowMs)) return;
  const sent = await tgCall(env, 'sendMessage', ackMessage(chatId), fetcher);
  if (sent.ok) await mark(env, ackKey(chatId));
}
