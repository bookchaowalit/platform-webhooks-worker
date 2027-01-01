import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandOf, DECISIONS_URL, respondHq, type LineHqEnv } from '../src/line-hq.js';
import { computeLineSignature, LINE_REPLY_URL, type LineEvent } from '../src/line.js';
import { handleRequest, type Env } from '../src/worker.js';

// Made-up values: none of these opens anything.
const OWNER = 'U' + 'b'.repeat(32);
const hqKey = ['fixture', 'hq', 'channel'].join('-');
const salesKey = ['fixture', 'sales', 'channel'].join('-');
const API = 'https://tasks.example.com';
const hq: LineHqEnv = {
  LINE_HQ_CHANNEL_SECRET: hqKey, LINE_HQ_CHANNEL_ACCESS_TOKEN: 'fixture-hq-access', LINE_HQ_OWNER_USER_ID: OWNER,
  LINE_HQ_TASKS_API: API, LINE_HQ_TASKS_TOKEN: 'fixture-hq-tasks',
};
const say = (text: string, userId = OWNER): LineEvent => ({
  type: 'message', webhookEventId: '01HQ', replyToken: 'rt', source: { type: 'user', userId }, message: { type: 'text', text },
});

type Call = { url: string; init?: RequestInit };
function fake(api: (call: Call, nth: number) => Response) {
  const calls: Call[] = [];
  let nth = 0;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init };
    calls.push(call);
    return call.url === LINE_REPLY_URL ? new Response('{}') : api(call, nth++);
  }) as typeof fetch;
  return {
    fetcher, calls,
    api: () => calls.filter((c) => c.url !== LINE_REPLY_URL),
    said: () => calls.filter((c) => c.url === LINE_REPLY_URL).map((c) => JSON.parse(String(c.init?.body)).messages[0].text as string),
  };
}
const page = (n: number, next: number | null = null) => Response.json({
  items: Array.from({ length: n }, (_, i) => ({ number: 100 - i, title: `งานที่ ${i}` })), next_cursor: next,
});
const header = (c: Call, name: string) => new Headers(c.init?.headers).get(name);

test('commands are whole messages; only the two prefixes add something', () => {
  assert.deepEqual(commandOf(' งานค้าง ครับ'), { kind: 'blocked' });
  assert.deepEqual(commandOf('Blocked'), { kind: 'blocked' });
  assert.deepEqual(commandOf('กำลังทำ'), { kind: 'doing' });
  assert.deepEqual(commandOf('รออนุมัติ'), { kind: 'decisions' });
  assert.deepEqual(commandOf('งาน: แก้หน้าแรก\nให้เร็วขึ้น'), { kind: 'task', text: 'แก้หน้าแรก\nให้เร็วขึ้น' });
  assert.deepEqual(commandOf('ไอเดีย: ขายเทมเพลต'), { kind: 'idea', text: 'ขายเทมเพลต' });
  for (const t of ['โอนเงิน 500 บาท', 'ลบงานทั้งหมด', 'อนุมัติ #12', 'งาน:', 'constructor', '']) {
    assert.deepEqual(commandOf(t), { kind: 'help' }, t);
  }
});

test('a list shows ten tasks, says there are more, and sends each token only to its own host', async () => {
  const f = fake(() => page(12, 5));
  await respondHq(say('งานค้าง'), hq, f.fetcher);
  assert.equal(f.api()[0].url, `${API}/v1/tasks?status=blocked&order=-number&limit=200`);
  assert.equal(header(f.api()[0], 'authorization'), 'Bearer fixture-hq-tasks');
  assert.equal(f.api()[0].init?.redirect, 'manual');
  const answer = f.calls.find((c) => c.url === LINE_REPLY_URL) as Call;
  assert.equal(header(answer, 'authorization'), 'Bearer fixture-hq-access');
  assert.match(f.said()[0], /^งานที่ติดอยู่ 12\+ งาน\n#100 /);
  assert.equal(f.said()[0].split('\n').length, 12);
});

test('the summary counts both lists and links the decision page', async () => {
  const f = fake((c) => page(c.url.includes('in_progress') ? 3 : 0));
  await respondHq(say('สรุป'), hq, f.fetcher);
  assert.equal(f.said()[0], `กำลังทำ 3 งาน\nติดอยู่ 0 งาน\nเรื่องที่รอคุณตัดสินใจ: ${DECISIONS_URL}`);
});

test('asking for approvals gives the link and calls nothing', async () => {
  const f = fake(() => { throw new Error('no call expected'); });
  await respondHq(say('รออนุมัติ'), hq, f.fetcher);
  assert.equal(f.api().length, 0);
  assert.ok(f.said()[0].includes(DECISIONS_URL));
});

test('a new task and an idea are saved with the event as the key', async () => {
  for (const [prefix, tags] of [['งาน', ['line-hq']], ['ไอเดีย', ['line-hq', 'idea']]] as const) {
    const f = fake(() => Response.json({ number: 1600, title: 'x' }, { status: 201 }));
    await respondHq(say(`${prefix}: แก้หน้าแรก\nให้เร็วขึ้น`), hq, f.fetcher);
    assert.equal(header(f.api()[0], 'idempotency-key'), 'line-hq-01HQ');
    assert.deepEqual(JSON.parse(String(f.api()[0].init?.body)), { title: 'แก้หน้าแรก', description: 'แก้หน้าแรก\nให้เร็วขึ้น', tags });
    assert.match(f.said()[0], /#1600$/);
  }
});

test('a create is tried twice with one key; the answer never claims more than is known', async () => {
  const again = fake((_, n) => (n === 0 ? new Response('', { status: 503 }) : Response.json({ number: 7, title: 'x' })));
  await respondHq(say('งาน: ก'), hq, again.fetcher);
  assert.deepEqual(again.api().map((c) => header(c, 'idempotency-key')), ['line-hq-01HQ', 'line-hq-01HQ']);
  assert.match(again.said()[0], /#7$/);

  const down = fake(() => new Response('', { status: 503 }));
  await respondHq(say('งาน: ก'), hq, down.fetcher);
  assert.match(down.said()[0], /^ไม่แน่ใจ/);

  const late = fake((_, n) => { if (n === 0) throw new Error('timeout'); return new Response('', { status: 409 }); });
  await respondHq(say('งาน: ก'), hq, late.fetcher);
  assert.match(late.said()[0], /^ไม่แน่ใจ/, 'the first try may still be saved');

  const twice = fake(() => new Response('', { status: 409 }));
  await respondHq(say('งาน: ก'), hq, twice.fetcher);
  assert.match(twice.said()[0], /^ไม่แน่ใจ/, 'the other delivery of this event may be saving it');

  const refused = fake(() => new Response('', { status: 403 }));
  await respondHq(say('งาน: ก'), hq, refused.fetcher);
  assert.equal(refused.api().length, 1);
  assert.match(refused.said()[0], /^ยังไม่ได้บันทึก/);
});

test('a failed or odd read is said as such', async () => {
  for (const res of [() => new Response('', { status: 500 }), () => Response.json({ items: [{ nope: 1 }] })]) {
    const f = fake(res);
    await respondHq(say('งานค้าง'), hq, f.fetcher);
    assert.match(f.said()[0], /^อ่านระบบงานไม่ได้/);
  }
});

test('anybody else, and groups, get no answer and reach nothing', async () => {
  const f = fake(() => page(1));
  await respondHq(say('งานค้าง', 'U' + 'c'.repeat(32)), hq, f.fetcher);
  await respondHq({ ...say('งานค้าง'), source: { type: 'group', userId: OWNER } }, hq, f.fetcher);
  assert.equal(f.calls.length, 0);
});

// --- the route ---------------------------------------------------------------------------------

const noStore = {
  async put(): Promise<never> { throw new Error('the HQ bot stores nothing'); },
  async get() { return null; },
  async head() { return null; },
};
const env = (extra: Partial<Env> = {}): Env => ({
  HOOKS_BUCKET: noStore, LINE_BUCKET: noStore, LINE_CHANNEL_SECRET: salesKey, LINE_CHANNEL_ACCESS_TOKEN: 'fixture-sales', ...hq, ...extra,
});
const post = (body: string, signature: string) =>
  new Request('https://hooks.example.com/line/hq', { method: 'POST', body, headers: { 'x-line-signature': signature } });

test('/line/hq: off until every setting is there and well formed', async () => {
  const body = JSON.stringify({ events: [] });
  const sig = await computeLineSignature(hqKey, body);
  for (const key of Object.keys(hq)) {
    assert.equal((await handleRequest(post(body, sig), env({ [key]: undefined }), { waitUntil() {} })).status, 503, key);
  }
  const plain = env({ LINE_HQ_TASKS_API: 'http://tasks.example.com' });
  assert.equal((await handleRequest(post(body, sig), plain, { waitUntil() {} })).status, 503);
  assert.equal((await handleRequest(post(body, sig), env(), { waitUntil() {} })).status, 200);
  assert.equal((await handleRequest(new Request('https://hooks.example.com/line/hq'), env(), { waitUntil() {} })).status, 405);
});

test('/line/hq: a message signed with the sales channel key is refused', async () => {
  const body = JSON.stringify({ events: [say('งาน: ก')] });
  const pending: Promise<unknown>[] = [];
  const res = await handleRequest(post(body, await computeLineSignature(salesKey, body)), env(), { waitUntil: (p) => { pending.push(p); } });
  assert.equal(res.status, 400);
  assert.equal(pending.length, 0);
});

test('/line/hq: every command of the owner is answered, strangers in the same webhook are dropped, nothing is stored', async () => {
  const body = JSON.stringify({ events: [say('งานค้าง', 'U' + 'c'.repeat(32)), say('งาน: ก'), { ...say('งานค้าง'), replyToken: 'rt-2' }] });
  const f = fake((c) => (c.init?.method === 'POST' ? Response.json({ number: 9, title: 'x' }, { status: 201 }) : page(1)));
  const pending: Promise<unknown>[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = f.fetcher;
  try {
    const res = await handleRequest(post(body, await computeLineSignature(hqKey, body)), env(), { waitUntil: (p) => { pending.push(p); } });
    assert.equal(res.status, 200);
    await Promise.all(pending);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(pending.length, 2, 'one slow command does not hold up the next');
  assert.equal(f.said().length, 2);
  assert.ok(f.said().some((t) => /#9$/.test(t)));
});
