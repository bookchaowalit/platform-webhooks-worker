import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeLineSignature, intentOf, isOffersDoc, LINE_REPLY_URL, offersMessages, respond, withReference,
  type LineEvent, type OffersDoc,
} from '../src/line.js';
import { handleRequest, MAX_BODY_BYTES, type Env } from '../src/worker.js';

// Test-only fixtures; not real credentials.
const channelKey = ['fixture', 'line', 'channel', 'key'].join('-');
const accessValue = ['fixture', 'line', 'access'].join('-');
const USER = 'U' + 'a'.repeat(32);

const doc: OffersDoc = {
  version: 1,
  pricing_url: 'https://agency.bookchaowalit.com/pricing/',
  build_offers: [{
    id: 'line-chatbot-sme-v1', name: 'LINE OA Chatbot', thaiName: 'แชตบอท LINE OA', summary: 'ตอบคำถาม',
    fromThb: 20000, toThb: 50000, depositThb: 10000, depositUrl: 'https://buy.stripe.com/dep1',
    maintenanceThb: 3000, maintenanceUrl: 'https://buy.stripe.com/care1',
  }],
  seo_plans: [{ id: 'seo-focused-start', name: 'Focused start', detail: 'x', thb: 6900, monthly: false, thbUrl: 'https://buy.stripe.com/seo1' }],
};

type Call = { url: string; init?: RequestInit };
function fakeFetch(offers: unknown = doc, replyStatus = 200) {
  const calls: Call[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u === LINE_REPLY_URL) return new Response('{}', { status: replyStatus });
    return offers === null ? new Response('no', { status: 500 }) : Response.json(offers);
  }) as typeof fetch;
  return { fetcher, calls };
}

function makeBucket(uploaded?: Date) {
  const puts: string[] = [];
  return {
    puts,
    bucket: {
      async put(key: string) { puts.push(key); return null; },
      async head() { return uploaded ? { uploaded } : null; },
    },
  };
}

const textEvent = (t: string): LineEvent => ({
  type: 'message', replyToken: 'rt-1', source: { type: 'user', userId: USER }, message: { type: 'text', text: t },
});

test('intent: follow, price words and the offers postback show offers; groups are ignored', () => {
  assert.equal(intentOf({ type: 'follow', replyToken: 'r', source: { type: 'user', userId: USER } }), 'offers');
  assert.equal(intentOf(textEvent('ดูราคาครับ')), 'offers');
  assert.equal(intentOf(textEvent('ดูแพ็กเกจและราคา')), 'offers');
  assert.equal(intentOf(textEvent('Pricing?')), 'offers');
  assert.equal(intentOf(textEvent('สวัสดีครับ')), 'other');
  assert.equal(intentOf({ type: 'postback', replyToken: 'r', source: { type: 'user', userId: USER }, postback: { data: 'offers' } }), 'offers');
  assert.equal(intentOf({ ...textEvent('ราคา'), source: { type: 'group' } }), 'ignore');
  assert.equal(intentOf({ type: 'unfollow', source: { type: 'user', userId: USER } }), 'ignore');
});

test('intent: after-sale messages go to a person, not to a new payment link; quote requests are their own intent', () => {
  for (const t of ['จ่ายแล้วครับ', 'โอนแล้วนะคะ', 'ขอคืนเงินมัดจำ', 'ขอใบเสร็จค่าบริการ', 'I paid already', 'refund please',
    'โอนมัดจำเรียบร้อยแล้วครับ', 'ซื้อไปแล้วแต่ยังไม่ได้รับงาน', 'จ่ายค่าแพ็กเกจไปแล้วครับ',
    'ร้านผมขายเสื้อ อยากให้ลูกค้าสั่งซื้อผ่าน LINE', 'สนใจทำเว็บครับ',
    'ชำระค่าแพ็กเกจ\nเรียบร้อยแล้วครับ', 'ชำระค่าแพ็กเกจไปเมื่อวานครับ', 'อยากทำระบบให้ลูกค้าค้นหาราคาสินค้าได้',
    'ราคาเท่าไหร่ครับ']) {
    assert.equal(intentOf(textEvent(t)), 'other', t);
  }
  assert.equal(intentOf(textEvent('ขอใบเสนอราคา: แชตบอท LINE OA')), 'quote');
});

test('offers check: SEO-only feed is fine; non-string or oversized links are rejected', () => {
  assert.ok(isOffersDoc({ ...doc, build_offers: [] }));
  assert.ok(!isOffersDoc({ ...doc, build_offers: [{ ...doc.build_offers[0], depositUrl: ['https://buy.stripe.com/dep1'] }] }));
  assert.ok(!isOffersDoc({ ...doc, seo_plans: [{ ...doc.seo_plans[0], thbUrl: 'https://buy.stripe.com/' + 'a'.repeat(300) }] }));
  assert.ok(!isOffersDoc({ ...doc, build_offers: [], seo_plans: [] }));
});

const REF = 'b'.repeat(32);

test('payment links carry client_reference_id=line_<ref> only for a well-formed random ref, never the user id', () => {
  assert.equal(withReference('https://buy.stripe.com/dep1', REF), `https://buy.stripe.com/dep1?client_reference_id=line_${REF}`);
  assert.equal(withReference('https://buy.stripe.com/dep1', USER), 'https://buy.stripe.com/dep1');
  assert.equal(withReference('https://buy.stripe.com/dep1', undefined), 'https://buy.stripe.com/dep1');
});

test('offers carousel shows the web prices and links, button labels within LINE limits', () => {
  const [intro, flex] = offersMessages(doc, REF) as unknown as [{ text: string }, { contents: { contents: unknown[] } }];
  assert.match(intro.text, /PromptPay/);
  assert.match(intro.text, /หลังตกลงใบเสนอราคา/);
  assert.doesNotMatch(intro.text, /กดจ่ายมัดจำได้เลย/);
  const json = JSON.stringify(flex);
  assert.match(json, /฿20,000/);
  assert.match(json, /฿50,000/);
  assert.match(json, /ตกลงใบเสนอราคาแล้ว: จ่ายมัดจำ ฿10,000/);
  assert.match(json, /"type":"message","label":"ขอใบเสนอราคา","text":"ขอใบเสนอราคา: แชตบอท LINE OA"/);
  assert.ok(json.includes(`https://buy.stripe.com/dep1?client_reference_id=line_${REF}`));
  assert.ok(json.includes(`https://buy.stripe.com/seo1?client_reference_id=line_${REF}`));
  assert.ok(!json.includes(USER));
  assert.equal(flex.contents.contents.length, 2);
  for (const m of json.matchAll(/"label":"([^"]*)"/g)) assert.ok([...m[1]].length <= 40, m[1]);
});

test('details button ignores a pricing_url from the feed', () => {
  const json = JSON.stringify(offersMessages({ ...doc, pricing_url: 'https://evil.example/' }, REF));
  assert.ok(!json.includes('evil.example'));
  assert.ok(json.includes('https://agency.bookchaowalit.com/pricing/'));
});

test('respond: a price question replies with the carousel and maps a random ref to the user', async () => {
  const { fetcher, calls } = fakeFetch();
  const { bucket, puts } = makeBucket();
  await respond(textEvent('ดูราคา'), { LINE_BUCKET: bucket, LINE_CHANNEL_SECRET: channelKey, LINE_CHANNEL_ACCESS_TOKEN: accessValue }, fetcher);
  const replyCall = calls.find((c) => c.url === LINE_REPLY_URL);
  assert.ok(replyCall);
  assert.equal((replyCall.init?.headers as Record<string, string>).authorization, `Bearer ${accessValue}`);
  const body = JSON.parse(String(replyCall.init?.body));
  assert.equal(body.replyToken, 'rt-1');
  assert.equal(body.messages[1].type, 'flex');
  assert.equal(puts.length, 1);
  const ref = puts[0].replace('control/line/refs/', '');
  assert.match(ref, /^[0-9a-f]{32}$/);
  assert.ok(String(replyCall.init?.body).includes(`client_reference_id=line_${ref}`));
  assert.ok(!String(replyCall.init?.body).includes(USER));
});

test('respond: offers file down or malformed → plain text link to /pricing', async () => {
  const bad = [
    null,
    { version: 1, build_offers: [{ ...doc.build_offers[0], depositUrl: 'https://evil.example/x' }], seo_plans: [] },
    { version: 1, build_offers: [], seo_plans: [] },
    { version: 1, build_offers: [{ ...doc.build_offers[0], thaiName: '' }], seo_plans: [] },
    { version: 1, build_offers: [{ ...doc.build_offers[0], fromThb: '20000' }], seo_plans: [] },
    { version: 1, build_offers: Array(12).fill(doc.build_offers[0]), seo_plans: doc.seo_plans },
  ];
  for (const offers of bad) {
    const { fetcher, calls } = fakeFetch(offers);
    await respond(textEvent('ราคา'), { LINE_BUCKET: makeBucket().bucket, LINE_CHANNEL_ACCESS_TOKEN: accessValue }, fetcher);
    const body = JSON.parse(String(calls.find((c) => c.url === LINE_REPLY_URL)?.init?.body));
    assert.equal(body.messages.length, 1);
    assert.match(body.messages[0].text, /agency\.bookchaowalit\.com\/pricing/);
  }
});

test('respond: free text is acknowledged once a day per customer', async () => {
  const now = Date.UTC(2026, 10, 29, 6);
  const fresh = makeBucket();
  const a = fakeFetch();
  await respond(textEvent('สวัสดีครับ อยากทำเว็บ'), { LINE_BUCKET: fresh.bucket, LINE_CHANNEL_ACCESS_TOKEN: accessValue }, a.fetcher, now);
  assert.equal(a.calls.filter((c) => c.url === LINE_REPLY_URL).length, 1);
  assert.deepEqual(fresh.puts, [`control/line/acked/${USER}`]);

  const recent = makeBucket(new Date(now - 60 * 60 * 1000));
  const b = fakeFetch();
  await respond(textEvent('ขอบคุณครับ'), { LINE_BUCKET: recent.bucket, LINE_CHANNEL_ACCESS_TOKEN: accessValue }, b.fetcher, now);
  assert.equal(b.calls.length, 0);

  // Only the ack marker exists, from 25 h ago (no quote in progress).
  const old = { async put() { return null; }, async head(key: string) { return key === `control/line/acked/${USER}` ? { uploaded: new Date(now - 25 * 60 * 60 * 1000) } : null; } };
  const c = fakeFetch();
  await respond(textEvent('ขอบคุณครับ'), { LINE_BUCKET: old, LINE_CHANNEL_ACCESS_TOKEN: accessValue }, c.fetcher, now);
  assert.equal(c.calls.length, 1);
});

test('respond: a quote request always gets the quote reply, even right after an ack', async () => {
  const { fetcher, calls } = fakeFetch();
  const recent = keyedBucket([`control/line/acked/${USER}`]); // acknowledged today, no quote yet
  await respond(textEvent('ขอใบเสนอราคา: แชตบอท LINE OA'), { LINE_BUCKET: recent.bucket, LINE_CHANNEL_ACCESS_TOKEN: accessValue }, fetcher);
  const body = JSON.parse(String(calls.find((c) => c.url === LINE_REPLY_URL)?.init?.body));
  assert.match(body.messages[0].text, /ใบเสนอราคา/);
  assert.equal(calls.filter((c) => c.url !== LINE_REPLY_URL).length, 0, 'no offers fetch for a quote');
});

test('respond: no LINE bucket → links go out without a chat reference', async () => {
  const { fetcher, calls } = fakeFetch();
  await respond(textEvent('ราคา'), { LINE_CHANNEL_ACCESS_TOKEN: accessValue }, fetcher);
  assert.ok(!String(calls.find((c) => c.url === LINE_REPLY_URL)?.init?.body).includes('client_reference_id'));
});

function keyedBucket(recentKeys: string[]) {
  const puts: string[] = [];
  return {
    puts,
    bucket: {
      async put(key: string) { puts.push(key); return null; },
      async head(key: string) { return recentKeys.includes(key) ? { uploaded: new Date() } : null; },
    },
  };
}

test('respond: during a quote discussion text gets no catalog and no auto reply; the menu postback still works', async () => {
  const quoting = keyedBucket([`control/line/quoting/${USER}`]);
  for (const t of ['ร้านผมขายเสื้อ อยากให้ลูกค้าสั่งซื้อผ่าน LINE', 'ราคาประมาณเท่าไหร่ครับ']) {
    const { fetcher, calls } = fakeFetch();
    await respond(textEvent(t), { LINE_BUCKET: quoting.bucket, LINE_CHANNEL_ACCESS_TOKEN: accessValue }, fetcher);
    assert.equal(calls.length, 0, t);
  }
  const { fetcher, calls } = fakeFetch();
  await respond({ type: 'postback', replyToken: 'rt-9', source: { type: 'user', userId: USER }, postback: { data: 'offers' } },
    { LINE_BUCKET: quoting.bucket, LINE_CHANNEL_ACCESS_TOKEN: accessValue }, fetcher);
  assert.equal(calls.filter((c) => c.url === LINE_REPLY_URL).length, 1);
});

test('respond: a quote request opens the quiet window', async () => {
  const b = keyedBucket([]);
  const { fetcher } = fakeFetch();
  await respond(textEvent('ขอใบเสนอราคา: แชตบอท LINE OA'), { LINE_BUCKET: b.bucket, LINE_CHANNEL_ACCESS_TOKEN: accessValue }, fetcher);
  assert.deepEqual(b.puts, [`control/line/quoting/${USER}`]);
});

test('SEO copy: monthly plans say card only, one-off says card / PromptPay', () => {
  const monthly = { ...doc.seo_plans[0], id: 'm', name: 'Monthly report', monthly: true, thbUrl: 'https://buy.stripe.com/seo2' };
  const msgs = offersMessages({ ...doc, seo_plans: [doc.seo_plans[0], monthly] }, REF) as unknown as [{ text: string }, unknown];
  const json = JSON.stringify(msgs[1]);
  assert.match(json, /Focused start: ฿6,900 \(บัตร \/ PromptPay\)/);
  assert.match(json, /Monthly report: ฿6,900 \/ เดือน \(บัตรเท่านั้น\)/);
  assert.match(msgs[0].text, /รายเดือน: บัตรเท่านั้น/);
});

test('respond: a failed reply does not set the ack marker', async () => {
  const { fetcher } = fakeFetch(doc, 400);
  const b = makeBucket();
  await respond(textEvent('สวัสดี'), { LINE_BUCKET: b.bucket, LINE_CHANNEL_ACCESS_TOKEN: accessValue }, fetcher);
  assert.deepEqual(b.puts, []);
});

// --- route -------------------------------------------------------------------------------------

function lineEnv(extra: Partial<Env> = {}) {
  const puts: { key: string; value: string }[] = [];
  const hookPuts: string[] = [];
  const env: Env = {
    HOOKS_BUCKET: { async put(key) { hookPuts.push(key); return {}; }, async get() { return null; } },
    LINE_BUCKET: { async put(key: string, value: string) { puts.push({ key, value }); return null; }, async head() { return null; } },
    LINE_CHANNEL_SECRET: channelKey,
    LINE_CHANNEL_ACCESS_TOKEN: accessValue,
    ...extra,
  };
  return { env, puts, hookPuts };
}

/** Route tests must not reach the network: swap the global fetch for a fake while they run. */
async function withFakeGlobalFetch<T>(run: (calls: Call[]) => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  const fake = fakeFetch();
  globalThis.fetch = fake.fetcher;
  try { return await run(fake.calls); } finally { globalThis.fetch = real; }
}

function linePost(body: string, signature?: string) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (signature) headers['x-line-signature'] = signature;
  return new Request('https://hooks.example.com/line', { method: 'POST', headers, body });
}

test('/line: each one-to-one event is stored under its own id in the LINE bucket; groups dropped; reply sent', async () => {
  const first = { ...textEvent('ราคา'), webhookEventId: '01HXYZ', timestamp: Date.UTC(2026, 10, 29) };
  const second = { ...textEvent('สวัสดี'), replyToken: 'rt-2', webhookEventId: '01HXZZ', timestamp: Date.UTC(2026, 10, 29) };
  const group = { ...textEvent('ข้อความในกลุ่ม'), source: { type: 'group', groupId: 'Cxx' } };
  const body = JSON.stringify({ destination: 'Uxx', events: [first, group, second] });
  const { env, puts, hookPuts } = lineEnv();
  await withFakeGlobalFetch(async (calls) => {
    const pending: Promise<unknown>[] = [];
    const res = await handleRequest(linePost(body, await computeLineSignature(channelKey, body)), env, { waitUntil: (p) => { pending.push(p); } });
    assert.equal(res.status, 200);
    await Promise.all(pending);
    const replies = calls.filter((c) => c.url === LINE_REPLY_URL).map((c) => JSON.parse(String(c.init?.body)));
    assert.deepEqual(replies.map((r) => r.replyToken).sort(), ['rt-1', 'rt-2']);
  });
  const events = puts.filter((p) => p.key.startsWith('bronze/line/'));
  assert.deepEqual(events.map((p) => p.key), ['bronze/line/2026/11/29/01HXYZ.json', 'bronze/line/2026/11/29/01HXZZ.json']);
  assert.deepEqual(JSON.parse(events[0].value), first);
  assert.ok(!puts.some((p) => p.value.includes('ข้อความในกลุ่ม')));
  assert.deepEqual(hookPuts, [], 'nothing from LINE lands in the Stripe hooks bucket');
});

test('/line: one customer\'s quote request is handled before their next message in the same webhook', async () => {
  const quote = { ...textEvent('ขอใบเสนอราคา: แชตบอท LINE OA'), webhookEventId: 'Q1', timestamp: 1 };
  const detail = { ...textEvent('ร้านขายเสื้อ อยากให้ลูกค้าดูราคาสินค้าได้'), replyToken: 'rt-2', webhookEventId: 'Q2', timestamp: 2 };
  const body = JSON.stringify({ events: [quote, detail] });
  const marks = new Map<string, Date>();
  const env = lineEnv({
    LINE_BUCKET: {
      async put(key: string) { marks.set(key, new Date()); return null; },
      async head(key: string) { const d = marks.get(key); return d ? { uploaded: d } : null; },
    },
  }).env;
  await withFakeGlobalFetch(async (calls) => {
    const pending: Promise<unknown>[] = [];
    await handleRequest(linePost(body, await computeLineSignature(channelKey, body)), env, { waitUntil: (p) => { pending.push(p); } });
    await Promise.all(pending);
    const replies = calls.filter((c) => c.url === LINE_REPLY_URL).map((c) => JSON.parse(String(c.init?.body)).replyToken);
    assert.deepEqual(replies, ['rt-1'], 'only the quote reply; the detail message waits for the owner');
  });
});

test('/line: a chunked body over the cap is refused while streaming', async () => {
  const big = new Uint8Array(MAX_BODY_BYTES + 10).fill(32);
  const stream = new ReadableStream({ start(c) { c.enqueue(big.slice(0, 1000)); c.enqueue(big.slice(1000)); c.close(); } });
  const req = new Request('https://hooks.example.com/line', { method: 'POST', body: stream, headers: { 'x-line-signature': 'x' }, duplex: 'half' } as RequestInit);
  const res = await handleRequest(req, lineEnv().env, { waitUntil() {} });
  assert.equal(res.status, 413);
});

test('/line: bad or missing signature → 400, nothing stored', async () => {
  const body = JSON.stringify({ events: [textEvent('ราคา')] });
  for (const sig of [undefined, await computeLineSignature('wrong-fixture', body)]) {
    const { env, puts } = lineEnv();
    const res = await handleRequest(linePost(body, sig), env, { waitUntil() {} });
    assert.equal(res.status, 400);
    assert.equal(puts.length, 0);
  }
});

test('/line: group-only webhook → 200 without a write', async () => {
  const body = JSON.stringify({ events: [{ ...textEvent('x'), source: { type: 'group' } }] });
  const { env, puts } = lineEnv();
  const res = await handleRequest(linePost(body, await computeLineSignature(channelKey, body)), env, { waitUntil() {} });
  assert.equal(res.status, 200);
  assert.equal(puts.length, 0);
});

test('/line: console verify (no events) → 200 without a write; unconfigured → 503; GET → 405', async () => {
  const body = JSON.stringify({ destination: 'Uxx', events: [] });
  const { env, puts } = lineEnv();
  const ok = await handleRequest(linePost(body, await computeLineSignature(channelKey, body)), env, { waitUntil() {} });
  assert.equal(ok.status, 200);
  assert.equal(puts.length, 0);
  const off = await handleRequest(linePost(body, 'x'), lineEnv({ LINE_CHANNEL_SECRET: undefined }).env, { waitUntil() {} });
  assert.equal(off.status, 503);
  const noBucket = await handleRequest(linePost(body, 'x'), lineEnv({ LINE_BUCKET: undefined }).env, { waitUntil() {} });
  assert.equal(noBucket.status, 503);
  const get = await handleRequest(new Request('https://hooks.example.com/line'), env, { waitUntil() {} });
  assert.equal(get.status, 405);
});

test('offers check: build offers need a slug id and a name', () => {
  assert.ok(!isOffersDoc({ ...doc, build_offers: [{ ...doc.build_offers[0], name: undefined }] }));
  assert.ok(!isOffersDoc({ ...doc, build_offers: [{ ...doc.build_offers[0], id: 'แพ็กเกจ' }] }));
});

test('respond: a repeated quote request inside the quiet window gets no auto reply', async () => {
  const quoting = keyedBucket([`control/line/quoting/${USER}`]);
  const { fetcher, calls } = fakeFetch();
  await respond(textEvent('ขอใบเสนอราคาเดิมอีกครั้งครับ'), { LINE_BUCKET: quoting.bucket, LINE_CHANNEL_ACCESS_TOKEN: accessValue }, fetcher);
  assert.equal(calls.length, 0);
  assert.deepEqual(quoting.puts, []);
});
