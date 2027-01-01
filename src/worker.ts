// Signed inbound webhook receiver for hooks.bookchaowalit.com.
// Routes: /stripe and /line (LINE OA sales bot, src/line.ts). Raw Stripe events land in R2 (bronze) before anything else, then go to the
// hooks-inbound queue (ADR-0008), whose consumer below forwards them with retries and a DLQ.

import * as Sentry from '@sentry/cloudflare';
import { sentryOptions } from './sentry.js';
import { lineEventKey, respond, verifyLineSignature, type LineBucket, type LineEvent } from './line.js';
import {
  hqConfigured, isOwnerEvent, PARKED_SECONDS, respondHq, saveParkedTask, taskMessageOf, type HqTaskMessage, type LineHqEnv,
} from './line-hq.js';
import { handleUpdate, updateKey, verifyTelegramSecret, type TelegramEnv, type TgUpdate } from './telegram.js';
import { handleAlexaBody } from './alexa.js';

export interface R2BucketLike {
  put(key: string, value: Uint8Array<ArrayBuffer>, options: {
    httpMetadata: { contentType: string };
    onlyIf: Headers;
  }): Promise<object | null>;
  get(key: string): Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  head?(key: string): Promise<{ uploaded?: Date } | null>;
}

export interface QueueLike {
  send(body: unknown, options?: { contentType?: 'json'; delaySeconds?: number }): Promise<unknown>;
  metrics?(): Promise<{ backlogCount: number }>;
}

export interface Env extends LineHqEnv {
  HOOKS_BUCKET: R2BucketLike;
  HOOKS_QUEUE?: QueueLike;
  HOOKS_DLQ?: QueueLike;
  STRIPE_WEBHOOK_SECRET?: string;
  FORWARD_URL?: string;
  FORWARD_TOKEN?: string;
  SENTRY_DSN?: string;
  LINE_BUCKET?: LineBucket;
  LINE_CHANNEL_SECRET?: string;
  LINE_CHANNEL_ACCESS_TOKEN?: string;
  LINE_OFFERS_URL?: string;
  TELEGRAM_BUCKET?: TelegramEnv['TELEGRAM_BUCKET'];
  TELEGRAM_SALES_BOT_TOKEN?: string;
  TELEGRAM_SALES_WEBHOOK_SECRET?: string;
  TELEGRAM_OWNER_CHAT_ID?: string;
  ALEXA_SKILL_ID?: string;
}

export interface ExecutionContextLike {
  waitUntil(promise: Promise<unknown>): void;
}

export const MAX_BODY_BYTES = 256 * 1024;
export const TOLERANCE_SECONDS = 300;

const encoder = new TextEncoder();
const stripeDecoder = new TextDecoder('utf-8', { fatal: true });

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

const reject = (status: number, error: string) => json({ error }, status);

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function parseSignatureHeader(header: string): { timestamp: number; signatures: string[] } | null {
  let timestamp = NaN;
  const signatures: string[] = [];
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === 't' && /^\d+$/.test(value)) timestamp = Number(value);
    else if (key === 'v1' && /^[0-9a-f]{64}$/i.test(value)) signatures.push(value.toLowerCase());
  }
  if (!Number.isFinite(timestamp) || signatures.length === 0) return null;
  return { timestamp, signatures };
}

export async function computeSignature(secret: string, timestamp: number, rawBody: string | Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const prefix = encoder.encode(`${timestamp}.`);
  const body = typeof rawBody === 'string' ? encoder.encode(rawBody) : rawBody;
  const signed = new Uint8Array(prefix.byteLength + body.byteLength);
  signed.set(prefix);
  signed.set(body, prefix.byteLength);
  return toHex(await crypto.subtle.sign('HMAC', key, signed));
}

export async function verifyStripeSignature(
  header: string | null,
  rawBody: string | Uint8Array,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<boolean> {
  if (!header) return false;
  const parsed = parseSignatureHeader(header);
  if (!parsed) return false;
  if (Math.abs(nowSeconds - parsed.timestamp) > TOLERANCE_SECONDS) return false;
  const expected = await computeSignature(secret, parsed.timestamp, rawBody);
  let match = false;
  for (const sig of parsed.signatures) if (timingSafeEqual(sig, expected)) match = true;
  return match;
}

export function stripeObjectKey(eventId: string, createdSeconds: number): string {
  const d = new Date(createdSeconds * 1000);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `bronze/stripe/${yyyy}/${mm}/${dd}/${eventId}.json`;
}

interface StripeEvent {
  id: string;
  type: string;
  created: number;
  livemode?: boolean;
  data?: { object?: Record<string, unknown> };
}

export function summarize(event: StripeEvent) {
  const obj = event.data?.object ?? {};
  const amount = obj.amount_total ?? obj.amount_received ?? obj.amount_refunded ?? obj.amount ?? null;
  return {
    id: event.id,
    type: event.type,
    amount: typeof amount === 'number' ? amount : null,
    currency: typeof obj.currency === 'string' ? obj.currency : null,
    created: event.created,
    livemode: event.livemode === true,
    payment_link: typeof obj.payment_link === 'string' ? obj.payment_link : null,
  };
}

/** Reads at most MAX_BODY_BYTES, stopping the stream as soon as it is exceeded (chunked bodies too). */
export async function readCappedBytes(request: Request, max = MAX_BODY_BYTES): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (declared > max) return null;
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
  return out;
}

function parseStripeEvent(body: Uint8Array): StripeEvent | null {
  try {
    const event = JSON.parse(stripeDecoder.decode(body)) as StripeEvent;
    if (
      typeof event?.id !== 'string' || !/^evt_[A-Za-z0-9_]+$/.test(event.id)
      || typeof event.type !== 'string' || !Number.isSafeInteger(event.created)
      || event.created < 0 || !Number.isFinite(new Date(event.created * 1000).getTime())
    ) return null;
    return event;
  } catch {
    return null;
  }
}

// ADR-0008 envelope. `id` reuses the Stripe event id, so consumers dedupe on it.
export function envelope(event: StripeEvent) {
  return {
    id: event.id,
    type: `stripe.${event.type}`,
    version: 1,
    occurred_at: new Date(event.created * 1000).toISOString(),
    producer: 'hooks-worker',
    correlation_id: event.id,
    causation_id: null,
    data: summarize(event),
  };
}

export type Envelope = ReturnType<typeof envelope>;

export const RETRY_DELAY_SECONDS = 30;
export const FORWARD_TIMEOUT_MS = 10_000;

export interface MessageLike<T> {
  readonly id: string;
  readonly body: T;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface MessageBatchLike<T> {
  readonly queue: string;
  readonly messages: readonly MessageLike<T>[];
}

function hasIncompleteForwardConfig(env: Env): boolean {
  return Boolean(env.FORWARD_URL) !== Boolean(env.FORWARD_TOKEN);
}

// Queue consumer: forward each envelope; a non-2xx answer or a network error is retried with
// growing delay, and after max_retries (wrangler.toml) the message moves to hooks-inbound-dlq.
// A task typed in the owner's LINE OA shares the queue: it goes to the Tasks API, never to FORWARD_URL.
export async function handleQueue(batch: MessageBatchLike<Envelope | HqTaskMessage>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    if (message.body.type === 'line-hq.task') {
      // 2, 8, 18, 32 and 50 minutes apart: an outage of almost two hours loses nothing, a longer one ends in the DLQ alert.
      if (await saveParkedTask(message.body as HqTaskMessage, env)) message.ack();
      else message.retry({ delaySeconds: 120 * message.attempts ** 2 });
      continue;
    }
    const event = message.body as Envelope;
    if (!env.FORWARD_URL || !env.FORWARD_TOKEN) {
      if (hasIncompleteForwardConfig(env)) {
        message.retry({ delaySeconds: RETRY_DELAY_SECONDS * message.attempts });
      } else {
        // Both settings absent selects archive-only operation.
        message.ack();
      }
      continue;
    }
    try {
      const res = await fetch(env.FORWARD_URL, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${env.FORWARD_TOKEN}`,
          'content-type': 'application/json',
          'idempotency-key': event.id,
        },
        body: JSON.stringify(event),
        // A hung target must not hold the whole batch until the consumer's wall-time limit.
        signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
      });
      if (res.ok) message.ack();
      else message.retry({ delaySeconds: RETRY_DELAY_SECONDS * message.attempts });
    } catch {
      message.retry({ delaySeconds: RETRY_DELAY_SECONDS * message.attempts });
    }
  }
}

async function forward(env: Env, summary: ReturnType<typeof summarize>): Promise<void> {
  try {
    await fetch(env.FORWARD_URL as string, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${env.FORWARD_TOKEN}`,
        'content-type': 'application/json',
        'idempotency-key': summary.id,
      },
      body: JSON.stringify(summary),
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    });
  } catch {
    // Best effort: the raw event is already durable in R2.
    console.warn('hooks: forward failed', summary.id);
  }
}

async function handleStripe(request: Request, env: Env, ctx: ExecutionContextLike, nowSeconds?: number): Promise<Response> {
  if (!env.STRIPE_WEBHOOK_SECRET) return reject(503, 'not_configured');
  const rawBody = await readCappedBytes(request);
  if (rawBody === null) return reject(413, 'payload_too_large');
  const ok = await verifyStripeSignature(request.headers.get('stripe-signature'), rawBody, env.STRIPE_WEBHOOK_SECRET, nowSeconds);
  if (!ok) return reject(400, 'invalid_signature');

  let event = parseStripeEvent(rawBody);
  if (!event) return reject(400, 'invalid_payload');
  const objectKey = stripeObjectKey(event.id, event.created);
  try {
    const created = await env.HOOKS_BUCKET.put(objectKey, rawBody, {
      httpMetadata: { contentType: 'application/json' },
      onlyIf: new Headers({ 'if-none-match': '*' }),
    });
    if (created === null) {
      const archived = await env.HOOKS_BUCKET.get(objectKey);
      if (!archived || archived.size > MAX_BODY_BYTES) return reject(503, 'archive_unavailable');
      const archivedBytes = new Uint8Array(await archived.arrayBuffer());
      const saved = archivedBytes.byteLength <= MAX_BODY_BYTES ? parseStripeEvent(archivedBytes) : null;
      if (!saved || saved.id !== event.id || saved.created !== event.created) {
        return reject(503, 'archive_unavailable');
      }
      event = saved;
    }
  } catch {
    return reject(503, 'archive_unavailable');
  }

  if (env.HOOKS_QUEUE) {
    try {
      await env.HOOKS_QUEUE.send(envelope(event), { contentType: 'json' });
    } catch {
      // Redelivery can enqueue again from the preserved archive after a queue failure.
      return reject(503, 'queue_unavailable');
    }
  } else if (env.FORWARD_URL && env.FORWARD_TOKEN) {
    ctx.waitUntil(forward(env, summarize(event)));
  } else if (hasIncompleteForwardConfig(env)) {
    return reject(503, 'forward_not_configured');
  }
  return json({ received: true });
}

/** The events of a signed LINE webhook, or the answer that refuses it. The signature covers the exact bytes LINE sent. */
async function signedLineEvents(request: Request, secret: string): Promise<LineEvent[] | Response> {
  const bytes = await readCappedBytes(request);
  if (bytes === null) return reject(413, 'payload_too_large');
  if (!(await verifyLineSignature(request.headers.get('x-line-signature'), bytes, secret))) return reject(400, 'invalid_signature');
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { events?: unknown };
    return Array.isArray(parsed?.events) ? (parsed.events as LineEvent[]) : reject(400, 'invalid_payload');
  } catch {
    return reject(400, 'invalid_payload');
  }
}

// The owner's own LINE OA (src/line-hq.ts): its own keys, one allowed user. New tasks are on the queue before the 200.
async function handleLineHq(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
  if (!hqConfigured(env) || !env.HOOKS_QUEUE) return reject(503, 'not_configured');
  const events = await signedLineEvents(request, env.LINE_HQ_CHANNEL_SECRET as string);
  if (events instanceof Response) return events;
  const queue = env.HOOKS_QUEUE;
  const tasks = events.map((event) => taskMessageOf(event, env)).filter((message) => message !== null);
  try {
    await Promise.all(tasks.map((message) => queue.send(message, { contentType: 'json', delaySeconds: PARKED_SECONDS })));
  } catch {
    return reject(503, 'queue_unavailable'); // not a 200: LINE sends the event again when redelivery is on
  }
  // Side by side: one after another, a slow Tasks API could use up the 30 s of waitUntil before the last command starts.
  for (const event of events) if (isOwnerEvent(event, env)) ctx.waitUntil(respondHq(event, env));
  return json({ received: true });
}

// LINE OA sales bot (src/line.ts). LINE expects a fast 200; replies go out in waitUntil.
async function handleLine(request: Request, env: Env, ctx: ExecutionContextLike, nowMs: number = Date.now()): Promise<Response> {
  if (!env.LINE_CHANNEL_SECRET || !env.LINE_CHANNEL_ACCESS_TOKEN || !env.LINE_BUCKET) return reject(503, 'not_configured');
  const events = await signedLineEvents(request, env.LINE_CHANNEL_SECRET);
  if (events instanceof Response) return events;
  // Only one-to-one chats with the OA are kept or answered; group and room traffic is dropped unstored.
  // The console's "Verify" button sends no events: answer 200 and store nothing.
  const direct = events.filter((e) => e?.source?.type === 'user');
  const bucket = env.LINE_BUCKET;
  // LINE gives the webhook ~2 s: write the events in parallel (at most 10 at a time), all before the 200.
  for (let i = 0; i < direct.length; i += 10) {
    await Promise.all(direct.slice(i, i + 10).map(async (event) =>
      bucket.put(await lineEventKey(event, nowMs), JSON.stringify(event), { httpMetadata: { contentType: 'application/json' } })));
  }
  // One customer's events are answered in order (a quote request must set its quiet-window marker before
  // the next message is read); different customers are answered in parallel.
  const byUser = new Map<string, LineEvent[]>();
  for (const event of direct) {
    const key = event.source?.userId ?? '';
    byUser.set(key, [...(byUser.get(key) ?? []), event]);
  }
  for (const events of byUser.values()) {
    ctx.waitUntil((async () => { for (const event of events) await respond(event, env); })());
  }
  return json({ received: true });
}

// Telegram sales bot (src/telegram.ts). Telegram retries a non-2xx, so storage happens before the 200.
async function handleTelegram(request: Request, env: Env, ctx: ExecutionContextLike, nowMs: number = Date.now()): Promise<Response> {
  // The owner chat must be a private user chat (positive id): replies are only read from there.
  if (!env.TELEGRAM_SALES_BOT_TOKEN || !env.TELEGRAM_SALES_WEBHOOK_SECRET || !env.TELEGRAM_BUCKET
      || !/^[1-9]\d{0,15}$/.test(env.TELEGRAM_OWNER_CHAT_ID ?? '')) {
    return reject(503, 'not_configured');
  }
  if (!verifyTelegramSecret(request.headers.get('x-telegram-bot-api-secret-token'), env.TELEGRAM_SALES_WEBHOOK_SECRET)) {
    return reject(401, 'invalid_secret');
  }
  const bytes = await readCappedBytes(request);
  if (bytes === null) return reject(413, 'payload_too_large');
  let update: TgUpdate;
  try {
    update = JSON.parse(new TextDecoder().decode(bytes)) as TgUpdate;
  } catch {
    return reject(400, 'invalid_payload');
  }
  if (typeof update?.update_id !== 'number') return reject(400, 'invalid_payload');
  const chatType = (update.message ?? update.edited_message)?.chat?.type ?? update.callback_query?.message?.chat?.type;
  if (chatType !== 'private') return json({ received: true }); // groups/channels: dropped unstored
  await env.TELEGRAM_BUCKET.put(updateKey(update, nowMs), JSON.stringify(update), { httpMetadata: { contentType: 'application/json' } });
  // Handled before the 200 and the webhook is set with max_connections=1, so Telegram sends the next
  // update only after this one is done: a chat's messages are processed strictly in order.
  try {
    await handleUpdate(update, env);
  } catch {
    return reject(503, 'claim_failed'); // Telegram re-sends the update
  }
  return json({ received: true });
}

// A parked event means a failed forward: answer 503 so the uptime Worker alerts on Telegram.
async function handleHealth(env: Env): Promise<Response> {
  try {
    const backlog = (await env.HOOKS_DLQ?.metrics?.())?.backlogCount;
    if (typeof backlog === 'number' && Number.isSafeInteger(backlog) && backlog >= 0) {
      if (hasIncompleteForwardConfig(env)) {
        return json({ ok: false, dlq_backlog: backlog, error: 'forward_not_configured' }, 503);
      }
      const ok = backlog === 0;
      return json({ ok, dlq_backlog: backlog }, ok ? 200 : 503);
    }
  } catch {
    // Report the read failure without exposing details from the binding.
  }
  return json({ ok: false, dlq_backlog: null }, 503);
}

/** Can the worker read every bucket it stores events in? /healthz tells about the queues. Says no more than yes or no. */
async function handleReady(env: Env): Promise<Response> {
  // Production binds all three (wrangler.toml), so one that is missing is as bad as one that is down.
  const buckets = [env.HOOKS_BUCKET, env.LINE_BUCKET, env.TELEGRAM_BUCKET];
  try {
    await Promise.all(buckets.map(async (bucket) => {
      if (!bucket?.head) throw new Error('no storage');
      await bucket.head('readyz');
    }));
    return json({ status: 'ready' });
  } catch {
    return json({ status: 'not_ready' }, 503);
  }
}

export async function handleRequest(request: Request, env: Env, ctx: ExecutionContextLike, nowSeconds?: number): Promise<Response> {
  const { pathname } = new URL(request.url);
  if (pathname === '/healthz' && request.method === 'GET') return handleHealth(env);
  if (pathname === '/readyz' && request.method === 'GET') return handleReady(env);
  if (pathname === '/stripe') {
    if (request.method !== 'POST') return reject(405, 'method_not_allowed');
    return handleStripe(request, env, ctx, nowSeconds);
  }
  if (pathname === '/telegram') {
    if (request.method !== 'POST') return reject(405, 'method_not_allowed');
    return handleTelegram(request, env, ctx);
  }
  if (pathname === '/line') {
    if (request.method !== 'POST') return reject(405, 'method_not_allowed');
    return handleLine(request, env, ctx);
  }
  if (pathname === '/line/hq') {
    if (request.method !== 'POST') return reject(405, 'method_not_allowed');
    return handleLineHq(request, env, ctx);
  }
  if (pathname === '/alexa') {
    if (request.method !== 'POST') return reject(405, 'method_not_allowed');
    const bytes = await readCappedBytes(request);
    if (!bytes) return reject(413, 'payload_too_large');
    return handleAlexaBody(request.headers, bytes, env);
  }
  return reject(404, 'not_found');
}

// Uncaught errors reach Sentry when SENTRY_DSN is set (errors only; see src/sentry.ts).
export default Sentry.withSentry((env: Env) => sentryOptions(env), {
  fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
  queue(batch: MessageBatchLike<Envelope | HqTaskMessage>, env: Env): Promise<void> {
    return handleQueue(batch, env);
  },
});
