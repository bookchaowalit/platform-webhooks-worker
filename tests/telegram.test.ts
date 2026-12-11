import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleUpdate, offersMessage, quoteCallback, relayKey, updateMarker, type TelegramEnv, type TgUpdate } from '../src/telegram.js';
import { handleRequest, type Env } from '../src/worker.js';
import type { OffersDoc } from '../src/line.js';

// Test-only fixtures; not real credentials.
const botValue = ['fixture', 'bot', 'value'].join('-');
const hookSecret = ['fixture', 'hook', 'secret'].join('-');
const OWNER = '9000';
const CUSTOMER = 4242;

const doc: OffersDoc = {
  version: 1,
  build_offers: [{
    id: 'line-chatbot-sme-v1', name: 'LINE OA Chatbot', thaiName: 'แชตบอท LINE OA', summary: 'ตอบคำถาม',
    fromThb: 20000, toThb: 50000, depositThb: 10000, depositUrl: 'https://buy.stripe.com/dep1',
    maintenanceThb: 3000, maintenanceUrl: 'https://buy.stripe.com/care1',
  }],
  seo_plans: [
    { id: 's1', name: 'Focused start', detail: 'x', thb: 6900, monthly: false, thbUrl: 'https://buy.stripe.com/seo1' },
    { id: 's2', name: 'Monthly report', detail: 'x', thb: 14900, monthly: true, thbUrl: 'https://buy.stripe.com/seo2' },
  ],
};

type Call = { method: string; body: Record<string, unknown> };
function fakeFetch(offers: unknown = doc) {
  const calls: Call[] = [];
  let nextId = 100;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.startsWith('https://api.telegram.org/')) {
      assert.ok(u.includes(`/bot${botValue}/`));
      const method = u.split('/').pop() as string;
      calls.push({ method, body: JSON.parse(String(init?.body)) });
      return Response.json({ ok: true, result: { message_id: nextId++ } });
    }
    return offers === null ? new Response('no', { status: 500 }) : Response.json(offers);
  }) as typeof fetch;
  return { fetcher, calls };
}

function memBucket(recent: string[] = []) {
  const store = new Map<string, string>();
  return {
    store,
    bucket: {
      async put(key: string, value: string, opts?: { onlyIf?: { etagDoesNotMatch?: string } }) {
        if (opts?.onlyIf?.etagDoesNotMatch === '*' && store.has(key)) return null;
        store.set(key, value);
        return {};
      },
      async head(key: string) { return recent.includes(key) || store.has(key) ? { uploaded: new Date() } : null; },
      async get(key: string) { const v = store.get(key); return v === undefined ? null : { text: async () => v }; },
    },
  };
}

function env(bucket: TelegramEnv["TELEGRAM_BUCKET"] = memBucket().bucket): TelegramEnv {
  return { TELEGRAM_BUCKET: bucket, TELEGRAM_SALES_BOT_TOKEN: botValue, TELEGRAM_OWNER_CHAT_ID: OWNER };
}

let nextUpdate = 1;
const textUpdate = (text: string, chatId = CUSTOMER, extra: Record<string, unknown> = {}): TgUpdate => ({
  update_id: nextUpdate++, message: { message_id: 7, date: 1_795_900_000, chat: { id: chatId, type: 'private' }, from: { id: chatId, first_name: 'ลูกค้า' }, text, ...extra },
});

test('offers message: quote button first, deposit link carries a random ref, SEO says card-only for monthly', () => {
  const ref = 'c'.repeat(32);
  const m = offersMessage(CUSTOMER, doc, ref);
  const rows = m.reply_markup!.inline_keyboard;
  assert.deepEqual(rows[0][0], { text: 'ขอใบเสนอราคา · LINE OA Chatbot', callback_data: 'quote:line-chatbot-sme-v1' });
  assert.equal(rows[0][1].url, `https://buy.stripe.com/dep1?client_reference_id=tg_${ref}`);
  assert.match(m.text, /Monthly report: ฿14,900 \/ เดือน \(บัตรเท่านั้น\)/);
  assert.match(m.text, /มัดจำ 50% จ่ายหลังตกลงใบเสนอราคาแล้ว/);
  for (const row of rows) for (const b of row) if (b.callback_data) assert.ok(new TextEncoder().encode(b.callback_data).length <= 64);
});

test('/start sends the welcome and the catalog', async () => {
  const { fetcher, calls } = fakeFetch();
  await handleUpdate(textUpdate('/start'), env(), fetcher);
  assert.equal(calls.length, 2);
  assert.match(String(calls[1].body.text), /แพ็กเกจและราคา/);
});

test('catalog falls back to the /pricing link when offers.json is down', async () => {
  const { fetcher, calls } = fakeFetch(null);
  await handleUpdate(textUpdate('ดูราคา'), env(), fetcher);
  assert.equal(calls.length, 1);
  assert.match(String(calls[0].body.text), /agency\.bookchaowalit\.com\/pricing/);
});

test('free text goes to the owner and gets one ack; a second message the same day only goes to the owner', async () => {
  const b = memBucket();
  const first = fakeFetch();
  await handleUpdate(textUpdate('อยากทำระบบจองคิว ราคาเท่าไหร่'), env(b.bucket), first.fetcher);
  assert.deepEqual(first.calls.map((c) => c.body.chat_id), [OWNER, OWNER, CUSTOMER]);
  assert.deepEqual(first.calls[1], { method: 'copyMessage', body: { chat_id: OWNER, from_chat_id: CUSTOMER, message_id: 7, reply_parameters: { message_id: 100, allow_sending_without_reply: true } } });
  assert.equal(b.store.get(relayKey(OWNER, 100)), String(CUSTOMER));
  const second = fakeFetch();
  await handleUpdate(textUpdate('ขอบคุณครับ'), env(b.bucket), second.fetcher);
  assert.deepEqual(second.calls.map((c) => c.body.chat_id), [OWNER, OWNER]);
});

test('quote button: quote reply, quiet window, owner notified; later text only reaches the owner', async () => {
  const b = memBucket();
  const { fetcher, calls } = fakeFetch();
  await handleUpdate({ update_id: 2, callback_query: { id: 'cb1', from: { id: CUSTOMER }, data: 'quote:line-chatbot-sme-v1', message: { chat: { id: CUSTOMER, type: 'private' } } } }, env(b.bucket), fetcher);
  assert.deepEqual(calls.map((c) => c.method), ['answerCallbackQuery', 'sendMessage', 'sendMessage']);
  assert.equal(calls[1].body.chat_id, OWNER);
  assert.match(String(calls[2].body.text), /รับเรื่องขอใบเสนอราคา \(แชตบอท LINE OA\)/);
  assert.ok(b.store.has(`control/telegram/quoting/${CUSTOMER}`));
  const later = fakeFetch();
  await handleUpdate(textUpdate('ร้านขายเสื้อ อยากให้ลูกค้าสั่งผ่านแชต'), env(b.bucket), later.fetcher);
  assert.deepEqual(later.calls.map((c) => c.body.chat_id), [OWNER, OWNER]);
  // Pressing the quote button again inside the quiet window: the owner sees it, the customer gets nothing new.
  const again = fakeFetch();
  await handleUpdate({ update_id: 3, callback_query: { id: 'cb2', from: { id: CUSTOMER }, data: 'quote:line-chatbot-sme-v1', message: { chat: { id: CUSTOMER, type: 'private' } } } }, env(b.bucket), again.fetcher);
  assert.deepEqual(again.calls.map((c) => c.method), ['answerCallbackQuery', 'sendMessage', 'copyMessage'].slice(0, again.calls.length));
  assert.ok(again.calls.every((c) => c.method === 'answerCallbackQuery' || c.body.chat_id === OWNER), 'nothing new to the customer');
});

test('owner reply to a relayed message reaches the customer; a stray owner message gets help text', async () => {
  const b = memBucket();
  b.store.set(relayKey(OWNER, 555), String(CUSTOMER));
  const { fetcher, calls } = fakeFetch();
  await handleUpdate(textUpdate('ได้ครับ เดี๋ยวส่งใบเสนอราคาให้', Number(OWNER), { reply_to_message: { message_id: 555 } }), env(b.bucket), fetcher);
  assert.deepEqual(calls.map((c) => c.body.chat_id), [CUSTOMER, Number(OWNER)]);
  // copyMessage keeps the owner's links, formatting and attachments
  assert.deepEqual(calls[0], { method: 'copyMessage', body: { chat_id: CUSTOMER, from_chat_id: Number(OWNER), message_id: 7 } });
  const stray = fakeFetch();
  await handleUpdate(textUpdate('hello', Number(OWNER)), env(b.bucket), stray.fetcher);
  assert.equal(stray.calls.length, 1);
  assert.match(String(stray.calls[0].body.text), /Reply/);
});

test('quiet window: a typed price word goes to the owner, not the catalog; /prices still works', async () => {
  const b = memBucket([`control/telegram/quoting/${CUSTOMER}`]);
  const typed = fakeFetch();
  await handleUpdate(textUpdate('ราคา'), env(b.bucket), typed.fetcher);
  assert.deepEqual(typed.calls.map((c) => c.body.chat_id), [OWNER, OWNER]);
  const cmd = fakeFetch();
  await handleUpdate(textUpdate('/prices'), env(b.bucket), cmd.fetcher);
  assert.match(String(cmd.calls[0].body.text), /แพ็กเกจและราคา/);
});

test('a customer message is copied whole to the owner (links kept) under a header; both are reply-able', async () => {
  const b = memBucket();
  const { fetcher, calls } = fakeFetch();
  await handleUpdate(textUpdate('ก'.repeat(4000)), env(b.bucket), fetcher);
  const toOwner = calls.filter((c) => c.body.chat_id === OWNER);
  assert.deepEqual(toOwner.map((c) => c.method), ['sendMessage', 'copyMessage']);
  assert.ok([...String(toOwner[0].body.text)].length < 200, 'header only, the message itself is copied');
  assert.equal(b.store.get(relayKey(OWNER, 100)), String(CUSTOMER));
  assert.equal(b.store.get(relayKey(OWNER, 101)), String(CUSTOMER));
});

test('the quote button (no original message) reaches the owner as text, split under the limit', async () => {
  const b = memBucket();
  const { fetcher, calls } = fakeFetch({ ...doc, build_offers: [{ ...doc.build_offers[0], thaiName: 'ก'.repeat(70) }] });
  await handleUpdate({ update_id: 99100, callback_query: { id: 'cb9', from: { id: CUSTOMER }, data: 'quote:line-chatbot-sme-v1', message: { chat: { id: CUSTOMER, type: 'private' } } } }, env(b.bucket), fetcher);
  const toOwner = calls.filter((c) => c.body.chat_id === OWNER);
  assert.equal(toOwner.length, 1);
  assert.ok([...String(toOwner[0].body.text)].length <= 4096);
});

test('owner unreachable → the customer is told to email instead of getting the ack', async () => {
  const b = memBucket();
  const calls: Call[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    calls.push({ method: String(url).split('/').pop() as string, body });
    return body.chat_id === OWNER ? Response.json({ ok: false, description: 'Forbidden: bot was blocked' }, { status: 403 }) : Response.json({ ok: true, result: { message_id: 1 } });
  }) as typeof fetch;
  await handleUpdate(textUpdate('สนใจทำเว็บ'), env(b.bucket), fetcher);
  assert.equal(calls.length, 3);
  assert.match(String(calls.at(-1)!.body.text), /bookchaowalit\.work@gmail\.com/);
  assert.ok(!b.store.has(`control/telegram/acked/${CUSTOMER}`));
});

test('a re-sent update_id is handled once', async () => {
  const b = memBucket();
  const u = textUpdate('สวัสดี');
  const first = fakeFetch();
  await handleUpdate(u, env(b.bucket), first.fetcher);
  const again = fakeFetch();
  await handleUpdate(u, env(b.bucket), again.fetcher);
  assert.ok(first.calls.length > 0);
  assert.equal(again.calls.length, 0);
});

test('callback_data is checked in bytes: a long multi-byte offer id falls back to a generic quote', () => {
  assert.equal(quoteCallback('line-chatbot-sme-v1'), 'quote:line-chatbot-sme-v1');
  assert.equal(quoteCallback('แพ็กเกจพิเศษสำหรับร้านค้า'), 'quote:');
});

test('relay mapping cannot be saved → the customer is told to email, no ack', async () => {
  const store = new Map<string, string>();
  const bucket = {
    async put(key: string, value: string, opts?: { onlyIf?: { etagDoesNotMatch?: string } }) {
      if (key.startsWith('control/telegram/relay/')) throw new Error('r2 down');
      if (opts?.onlyIf && store.has(key)) return null;
      store.set(key, value); return {};
    },
    async head() { return null; },
  };
  const { fetcher, calls } = fakeFetch();
  await handleUpdate(textUpdate('สวัสดี'), env(bucket), fetcher);
  assert.match(String(calls.at(-1)!.body.text), /bookchaowalit\.work@gmail\.com/);
  assert.ok(!store.has(`control/telegram/acked/${CUSTOMER}`));
});

test('group messages are ignored', async () => {
  const { fetcher, calls } = fakeFetch();
  await handleUpdate({ update_id: 3, message: { message_id: 1, chat: { id: -5, type: 'group' }, text: 'ดูราคา' } }, env(), fetcher);
  assert.equal(calls.length, 0);
});

// --- route ---------------------------------------------------------------------------------------

function routeEnv(extra: Partial<Env> = {}) {
  const b = memBucket();
  const hookPuts: string[] = [];
  const e: Env = {
    HOOKS_BUCKET: { async put(key) { hookPuts.push(key); return {}; }, async get() { return null; } },
    TELEGRAM_BUCKET: b.bucket,
    TELEGRAM_SALES_BOT_TOKEN: botValue,
    TELEGRAM_SALES_WEBHOOK_SECRET: hookSecret,
    TELEGRAM_OWNER_CHAT_ID: OWNER,
    ...extra,
  };
  return { env: e, store: b.store, hookPuts };
}

const post = (body: string, secret?: string) => new Request('https://hooks.example.com/telegram', {
  method: 'POST', body, headers: { 'content-type': 'application/json', ...(secret ? { 'x-telegram-bot-api-secret-token': secret } : {}) },
});

test('/telegram: right secret stores the private update in the Telegram bucket and schedules handling', async () => {
  const { env: e, store, hookPuts } = routeEnv();
  const real = globalThis.fetch;
  globalThis.fetch = fakeFetch().fetcher;
  try {
    const pending: Promise<unknown>[] = [];
    const res = await handleRequest(post(JSON.stringify(textUpdate('สวัสดี')), hookSecret), e, { waitUntil: (p) => { pending.push(p); } });
    assert.equal(res.status, 200);
    await Promise.all(pending);
  } finally {
    globalThis.fetch = real;
  }
  assert.ok([...store.keys()].some((k) => k.startsWith('bronze/telegram/')));
  assert.deepEqual(hookPuts, []);
});

test('/telegram: wrong or missing secret → 401; group update → 200 unstored; unconfigured → 503; GET → 405', async () => {
  const body = JSON.stringify(textUpdate('x'));
  for (const s of [undefined, 'wrong-fixture']) {
    const { env: e, store } = routeEnv();
    const res = await handleRequest(post(body, s), e, { waitUntil() {} });
    assert.equal(res.status, 401);
    assert.equal(store.size, 0);
  }
  const { env: e, store } = routeEnv();
  const group = JSON.stringify({ update_id: 9, message: { message_id: 1, chat: { id: -5, type: 'group' }, text: 'x' } });
  assert.equal((await handleRequest(post(group, hookSecret), e, { waitUntil() {} })).status, 200);
  assert.equal(store.size, 0);
  assert.equal((await handleRequest(post(body, hookSecret), routeEnv({ TELEGRAM_BUCKET: undefined }).env, { waitUntil() {} })).status, 503);
  assert.equal((await handleRequest(post(body, hookSecret), routeEnv({ TELEGRAM_OWNER_CHAT_ID: undefined }).env, { waitUntil() {} })).status, 503);
  for (const bad of ['-1001234', '@channel', '0']) {
    assert.equal((await handleRequest(post(body, hookSecret), routeEnv({ TELEGRAM_OWNER_CHAT_ID: bad }).env, { waitUntil() {} })).status, 503, bad);
  }
  assert.equal((await handleRequest(new Request('https://hooks.example.com/telegram'), e, { waitUntil() {} })).status, 405);
});

test('/telegram: an R2 error on the update claim answers 503 so Telegram re-sends', async () => {
  const { env: e } = routeEnv();
  const failing = { ...e.TELEGRAM_BUCKET!, async put(key: string) { if (key.startsWith('control/telegram/updates/')) throw new Error('r2 down'); return {}; } };
  const res = await handleRequest(post(JSON.stringify(textUpdate('สวัสดี')), hookSecret), { ...e, TELEGRAM_BUCKET: failing }, { waitUntil() {} });
  assert.equal(res.status, 503);
});

test('owner /start gets the owner help; owner /prices previews the catalog', async () => {
  const a = fakeFetch();
  await handleUpdate(textUpdate('/start', Number(OWNER)), env(), a.fetcher);
  assert.equal(a.calls.length, 1);
  assert.match(String(a.calls[0].body.text), /บัญชีเจ้าของ/);
  const b = fakeFetch();
  await handleUpdate(textUpdate('/prices', Number(OWNER)), env(), b.fetcher);
  assert.match(String(b.calls[0].body.text), /แพ็กเกจและราคา/);
});

test('a typed quote request inside the quiet window only reaches the owner', async () => {
  const b = memBucket([`control/telegram/quoting/${CUSTOMER}`]);
  const { fetcher, calls } = fakeFetch();
  await handleUpdate(textUpdate('ขอใบเสนอราคาเดิมอีกครั้งครับ'), env(b.bucket), fetcher);
  assert.deepEqual(calls.map((c) => c.body.chat_id), [OWNER, OWNER]);
});

test('a photo without caption is copied to the owner and is reply-able', async () => {
  const b = memBucket();
  const { fetcher, calls } = fakeFetch();
  const u: TgUpdate = { update_id: 99001, message: { message_id: 55, chat: { id: CUSTOMER, type: 'private' }, from: { id: CUSTOMER } } };
  await handleUpdate(u, env(b.bucket), fetcher);
  const copy = calls.find((c) => c.method === 'copyMessage');
  assert.deepEqual(copy?.body, { chat_id: OWNER, from_chat_id: CUSTOMER, message_id: 55, reply_parameters: { message_id: 100, allow_sending_without_reply: true } });
  assert.equal(b.store.get(relayKey(OWNER, 100)), String(CUSTOMER));
});

test('a customer edit reaches the owner marked as edited; no reply to the customer', async () => {
  const b = memBucket();
  const { fetcher, calls } = fakeFetch();
  const u: TgUpdate = { update_id: 99002, edited_message: { message_id: 8, chat: { id: CUSTOMER, type: 'private' }, from: { id: CUSTOMER }, text: 'งบ 40,000 ครับ' } };
  await handleUpdate(u, env(b.bucket), fetcher);
  // The edited text itself is sent (from this event), not a copy of whatever the message says by now.
  assert.deepEqual(calls.map((c) => c.body.chat_id), [OWNER]);
  assert.equal(calls[0].method, 'sendMessage');
  assert.match(String(calls[0].body.text), /✏️ แก้ไขข้อความ/);
  assert.match(String(calls[0].body.text), /งบ 40,000 ครับ/);
  assert.ok(!calls.some((c) => c.method === 'copyMessage'));
});

test('two quick text edits reach the owner as two different versions', async () => {
  const b = memBucket();
  const { fetcher, calls } = fakeFetch();
  const edit = (id: number, text: string): TgUpdate => ({ update_id: id, edited_message: { message_id: 8, chat: { id: CUSTOMER, type: 'private' }, from: { id: CUSTOMER }, text } });
  await handleUpdate(edit(99010, 'โทร 081-111-1111'), env(b.bucket), fetcher);
  await handleUpdate(edit(99011, 'โทร 081-222-2222'), env(b.bucket), fetcher);
  const texts = calls.map((c) => String(c.body.text));
  assert.ok(texts.some((t) => t.includes('081-111-1111')));
  assert.ok(texts.some((t) => t.includes('081-222-2222')));
});

test('a re-send across any day/week boundary is skipped; a recycled update_id days later is handled', async () => {
  const b = memBucket();
  const { fetcher, calls } = fakeFetch();
  const u = textUpdate('สวัสดีครับ');
  const monday = Date.UTC(2026, 10, 30); // the old ISO-week key split here
  await handleUpdate(u, env(b.bucket), fetcher, monday - 60_000);
  const first = calls.length;
  assert.ok(first > 0);
  await handleUpdate(u, env(b.bucket), fetcher, monday + 60_000); // Telegram re-send after midnight Monday
  assert.equal(calls.length, first);
  assert.equal(b.store.get(updateMarker(u.update_id)), String(monday - 60_000));
  await handleUpdate(u, env(b.bucket), fetcher, monday + 3 * 86_400_000); // same id reused after a quiet spell
  assert.ok(calls.length > first);
});

test('an edit that cannot reach the owner tells the customer to email', async () => {
  const b = memBucket();
  const failing = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = String(input).split('/').pop();
    return Response.json({ ok: false, description: `${method} refused`, body: init?.body ? 'x' : '' });
  }) as typeof fetch;
  const sent: string[] = [];
  const spy = (async (input: RequestInfo | URL, init?: RequestInit) => {
    sent.push(`${String(input).split('/').pop()}:${JSON.parse(String(init?.body ?? '{}')).chat_id}`);
    return failing(input, init);
  }) as typeof fetch;
  const u: TgUpdate = { update_id: 99003, edited_message: { message_id: 9, chat: { id: CUSTOMER, type: 'private' }, from: { id: CUSTOMER }, text: 'เบอร์ใหม่ 08x' } };
  await handleUpdate(u, env(b.bucket), spy);
  assert.equal(sent.at(-1), `sendMessage:${CUSTOMER}`);
});

test('an owner Reply starting with "/" still reaches the customer', async () => {
  const b = memBucket();
  b.store.set(relayKey(OWNER, 555), String(CUSTOMER));
  const { fetcher, calls } = fakeFetch();
  await handleUpdate(textUpdate('/contact ส่งใบเสนอราคาแล้วครับ', Number(OWNER), { reply_to_message: { message_id: 555 } }), env(b.bucket), fetcher);
  assert.equal(calls[0].method, 'copyMessage');
  assert.equal(calls[0].body.chat_id, CUSTOMER);
});
