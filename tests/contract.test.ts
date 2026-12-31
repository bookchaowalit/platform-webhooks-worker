// The shapes callers rely on, written once as schemas (tests/contracts/webhooks.schema.json) and checked
// against what the Worker really answers and puts on the queue. A field added, renamed, dropped or retyped fails.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { Ajv, type ValidateFunction } from 'ajv';
import { alexaReply, type AlexaRequestEnvelope } from '../src/alexa.js';
import type { OffersDoc } from '../src/line.js';
import { computeSignature, handleRequest, type Env } from '../src/worker.js';

const schema = JSON.parse(readFileSync(new URL('./contracts/webhooks.schema.json', import.meta.url), 'utf8'));
const ajv = new Ajv({ allErrors: true, strict: true });
ajv.addSchema(schema);

function matches(name: string, value: unknown) {
  const validate = ajv.getSchema(`${schema.$id}#/$defs/${name}`) as ValidateFunction | undefined;
  assert.ok(validate, `no schema named ${name}`);
  assert.ok(validate(value), `${name}: ${ajv.errorsText(validate.errors)} in ${JSON.stringify(value)}`);
}

async function answers(response: Response, status: number, name: string) {
  assert.equal(response.status, status);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  matches(name, await response.json());
}

// Made-up values: none of these opens anything.
const stripeKey = ['fixture', 'contract', 'stripe'].join('-');
const lineKey = ['fixture', 'contract', 'line'].join('-');
const botHeader = ['fixture', 'contract', 'header'].join('-');
const now = 1_790_000_000;
const ctx = { waitUntil() {} };

// No reply, offer list or forward may leave the test.
const realFetch = globalThis.fetch;
before(() => { globalThis.fetch = (async () => new Response('{"ok":true}', { status: 200 })) as typeof fetch; });
after(() => { globalThis.fetch = realFetch; });

function world(extra: Partial<Env> = {}) {
  const queued: unknown[] = [];
  const bucket = {
    async put() { return {}; },
    async get() { return null; },
    async head() { return null; },
  };
  const env: Env = {
    HOOKS_BUCKET: bucket,
    LINE_BUCKET: bucket,
    TELEGRAM_BUCKET: bucket,
    HOOKS_QUEUE: { async send(body) { queued.push(body); return null; } },
    HOOKS_DLQ: { async send() { return null; }, async metrics() { return { backlogCount: 0 }; } },
    STRIPE_WEBHOOK_SECRET: stripeKey,
    LINE_CHANNEL_SECRET: lineKey,
    LINE_CHANNEL_ACCESS_TOKEN: 'fixture-line-access',
    TELEGRAM_SALES_BOT_TOKEN: 'fixture-bot',
    TELEGRAM_SALES_WEBHOOK_SECRET: botHeader,
    TELEGRAM_OWNER_CHAT_ID: '1000',
    ...extra,
  };
  return { env, queued };
}

const request = (path: string, init: RequestInit = {}) => new Request(`https://hooks.example.com${path}`, init);
const get = (path: string, env: Env) => handleRequest(request(path), env, ctx);

async function stripe(env: Env, event: unknown) {
  const body = JSON.stringify(event);
  const signature = `t=${now},v1=${await computeSignature(stripeKey, now, body)}`;
  return handleRequest(request('/stripe', { method: 'POST', headers: { 'stripe-signature': signature }, body }), env, ctx, now);
}

const checkout = {
  id: 'evt_1ContractFull',
  type: 'checkout.session.completed',
  created: now,
  livemode: false,
  data: { object: { amount_total: 149000, currency: 'thb', payment_link: 'plink_contract', customer_email: 'someone@example.com' } },
};
// An event with nothing to total: the optional values must arrive as null, not vanish.
const bare = { id: 'evt_1ContractBare', type: 'customer.created', created: now, data: { object: {} } };

test('health answers: clean, parked events, an unreadable queue, half-set forwarding', async () => {
  await answers(await get('/healthz', world().env), 200, 'health');
  const parked = world({ HOOKS_DLQ: { async send() { return null; }, async metrics() { return { backlogCount: 3 }; } } });
  await answers(await get('/healthz', parked.env), 503, 'health');
  const unreadable = world({ HOOKS_DLQ: { async send() { return null; }, async metrics() { throw new Error('down'); } } });
  await answers(await get('/healthz', unreadable.env), 503, 'health');
  const half = world({ FORWARD_URL: 'https://target.example.com/in' });
  await answers(await get('/healthz', half.env), 503, 'health');
});

test('ready answers: every bucket readable, or one missing', async () => {
  await answers(await get('/readyz', world().env), 200, 'ready');
  await answers(await get('/readyz', world({ LINE_BUCKET: undefined }).env), 503, 'ready');
});

test('a Stripe event is answered and queued in the agreed envelope', async () => {
  for (const event of [checkout, bare]) {
    const { env, queued } = world();
    await answers(await stripe(env, event), 200, 'received');
    assert.equal(queued.length, 1);
    matches('queueMessage', queued[0]);
  }
});

test('a LINE webhook is answered with the agreed body, with and without events', async () => {
  for (const events of [[], [{ type: 'message', source: { type: 'user', userId: 'Ufixture' }, message: { type: 'text', text: 'hello' } }]]) {
    const body = JSON.stringify({ destination: 'Ufixture', events });
    const signature = createHmac('sha256', lineKey).update(body).digest('base64');
    const response = await handleRequest(request('/line', { method: 'POST', headers: { 'x-line-signature': signature }, body }), world().env, ctx);
    await answers(response, 200, 'received');
  }
});

test('a Telegram update is answered with the agreed body, private and group chats', async () => {
  for (const [updateId, type] of [[1, 'private'], [2, 'group']] as const) {
    const update = { update_id: updateId, message: { message_id: 1, chat: { id: 42, type }, from: { id: 42 }, text: 'hello' } };
    const response = await handleRequest(
      request('/telegram', { method: 'POST', headers: { 'x-telegram-bot-api-secret-token': botHeader }, body: JSON.stringify(update) }),
      world().env, ctx,
    );
    await answers(response, 200, 'received');
  }
});

test('refusals carry one agreed error code', async () => {
  await answers(await get('/nothing', world().env), 404, 'error');
  await answers(await get('/stripe', world().env), 405, 'error');
  await answers(await handleRequest(request('/stripe', { method: 'POST', body: '{}' }), world().env, ctx), 400, 'error');
  await answers(await handleRequest(request('/line', { method: 'POST', body: '{}' }), world().env, ctx), 400, 'error');
  await answers(await handleRequest(request('/telegram', { method: 'POST', body: '{}' }), world().env, ctx), 401, 'error');
  await answers(await stripe(world().env, { id: 'not-an-event' }), 400, 'error');
  await answers(await stripe(world({ STRIPE_WEBHOOK_SECRET: undefined }).env, checkout), 503, 'error');
});

// The fields the schema calls required are the ones a sender cannot leave out: a body with only those is
// accepted, and the same body without any one of them is refused.
const accepted: [string, Record<string, unknown>, (env: Env, body: string) => Promise<Response>][] = [
  ['stripeRequest', { id: 'evt_1ContractMin', type: 'charge.succeeded', created: now }, (env, body) => stripe(env, JSON.parse(body))],
  ['lineRequest', { events: [] }, (env, body) => handleRequest(request('/line', {
    method: 'POST', headers: { 'x-line-signature': createHmac('sha256', lineKey).update(body).digest('base64') }, body,
  }), env, ctx)],
  ['telegramRequest', { update_id: 7 }, (env, body) => handleRequest(request('/telegram', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': botHeader }, body,
  }), env, ctx)],
];

test('each webhook accepts the least body its schema allows, and nothing with a required field left out', async () => {
  for (const [name, minimal, send] of accepted) {
    const required: string[] = schema.$defs[name].required;
    assert.deepEqual(Object.keys(minimal).sort(), [...required].sort(), `${name}: the minimal body and the schema disagree`);
    matches(name, minimal);
    await answers(await send(world().env, JSON.stringify(minimal)), 200, 'received');
    for (const field of required) {
      const { [field]: _left, ...without } = minimal;
      const refused = await send(world().env, JSON.stringify(without));
      assert.equal(refused.status, 400, `${name} without ${field}`);
      matches('error', await refused.json());
    }
  }
});

test('the Alexa skill answers in the agreed shape: welcome, list, price card, goodbye, no price list', () => {
  const doc: OffersDoc = {
    version: 1,
    build_offers: [{ id: 'site-v1', name: 'Website', thaiName: 'เว็บ', summary: 's', fromThb: 30000, toThb: 80000, depositThb: 15000,
      depositUrl: 'https://buy.stripe.com/contractdep', maintenanceThb: 3000, maintenanceUrl: 'https://buy.stripe.com/contractm' }],
    seo_plans: [{ id: 'seo-v1', name: 'Monthly report', detail: 'd', thb: 14900, monthly: true, thbUrl: 'https://buy.stripe.com/contractseo' }],
  };
  const asked: AlexaRequestEnvelope['request'][] = [
    { type: 'LaunchRequest' },
    { type: 'IntentRequest', intent: { name: 'ListOffersIntent' } },
    { type: 'IntentRequest', intent: { name: 'OfferPriceIntent', slots: { OfferName: { value: 'website' } } } },
    { type: 'IntentRequest', intent: { name: 'AMAZON.StopIntent' } },
  ];
  for (const asking of asked) matches('alexaAnswer', alexaReply({ request: asking }, doc));
  matches('alexaAnswer', alexaReply({ request: { type: 'LaunchRequest' } }, null));
});
