// Alexa skill endpoint (smart speaker sales channel), served at POST /alexa.
//
// Alexa has no Thai voice, so the skill speaks English. It reads the same offers as /pricing and the LINE /
// Telegram bots (agency /offers.json via loadOffers), and puts the links in a card in the Alexa phone app:
// build offers are quote-first (LINE first, deposit after the quote), SEO plans pay directly. Stripe links
// are tagged client_reference_id=alexa_card. No payment happens by voice.
//
// Every request is verified as Amazon requires for a self-hosted endpoint:
//   SignatureCertChainUrl (https, s3.amazonaws.com, /echo.api/), the certificate chain (dates, SAN
//   echo-api.amazon.com, each link signed by the next up to a pinned Amazon / Starfield root key), the
//   Signature-256 header over the raw body, a timestamp within 150 s, and our skill id.
import { createHash, createVerify, X509Certificate } from 'node:crypto';
import { loadOffers, type LineEnv, type OffersDoc } from './line.js';

export const LINE_OA_URL = 'https://line.me/R/ti/p/@683skcww';
export const SPEAKER_PAGE_URL = 'https://agency.bookchaowalit.com/speaker/';
export const TIMESTAMP_TOLERANCE_MS = 150_000;
export const CARD_REF = 'alexa_card';

// SHA-256 of the SubjectPublicKeyInfo of the roots an Alexa signing chain may end at (Amazon Root CA 1-4 and
// the Starfield Services G2 root that cross-signs them), from amazontrust.com/repository, 2026-11-29.
export const TRUSTED_ROOT_SPKI = new Set([
  '++MBgDH5WGvL9Bcn5Be30cRcL0f5O+NyoXuWtQdX1aI=',
  'f0KW/FtqTjs108NpYj42SrGvOB2PpxIVM8nWxjPqJGE=',
  'NqvDJlas/GRcYbcWE8S/IceH9cq77kg0jVhZeAPXq8k=',
  '9+ze1cZgR9KO1kZrVDxA4HQ6voHRCSVNz4RdTCx4U8U=',
  'KwccWaCgrnaw6tsrrSO61FgLacNgG2MMLq8GE6+oP5I=',
]);

export interface AlexaEnv extends LineEnv {
  ALEXA_SKILL_ID?: string;
}

/** Amazon's rules for SignatureCertChainUrl. */
export function isValidCertUrl(raw: string | null): boolean {
  if (!raw) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  return (
    url.protocol === 'https:' &&
    url.hostname.toLowerCase() === 's3.amazonaws.com' &&
    (url.port === '' || url.port === '443') &&
    url.pathname.startsWith('/echo.api/') && // URL() already resolved any ../
    url.search === '' && url.hash === '' && url.username === '' && url.password === '' // Amazon's URLs never have them
  );
}

export const spkiHash = (cert: X509Certificate) =>
  createHash('sha256').update(cert.publicKey.export({ type: 'spki', format: 'der' })).digest('base64');

export function splitPem(chain: string): X509Certificate[] {
  return (chain.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []).map((pem) => new X509Certificate(pem));
}

/** null when the chain is acceptable at `nowMs`, otherwise the reason. */
export function checkChain(certs: X509Certificate[], nowMs: number, trusted: ReadonlySet<string> = TRUSTED_ROOT_SPKI): string | null {
  const [leaf] = certs;
  if (!leaf) return 'no_certificate';
  if (nowMs < Date.parse(leaf.validFrom) || nowMs > Date.parse(leaf.validTo)) return 'certificate_expired';
  if (!(leaf.subjectAltName ?? '').split(', ').includes('DNS:echo-api.amazon.com')) return 'certificate_san';
  for (let i = 0; i < certs.length; i++) {
    // Every certificate on the way to the trusted key must be in date, not only the leaf.
    if (nowMs < Date.parse(certs[i].validFrom) || nowMs > Date.parse(certs[i].validTo)) return 'certificate_expired';
    if (trusted.has(spkiHash(certs[i]))) return null; // reached a trusted root key
    const issuer = certs[i + 1];
    // An issuer must be a CA (basicConstraints CA:TRUE); a leaf-type certificate cannot vouch for another.
    if (!issuer || !issuer.ca || !certs[i].checkIssued(issuer) || !certs[i].verify(issuer.publicKey)) return 'certificate_chain';
  }
  return 'certificate_untrusted';
}

export function verifyBodySignature(leaf: X509Certificate, signatureB64: string | null, rawBody: Uint8Array): boolean {
  if (!signatureB64) return false;
  try {
    return createVerify('sha256').update(rawBody).verify(leaf.publicKey, signatureB64, 'base64');
  } catch {
    return false;
  }
}

// Only chains that passed checkChain are cached, at most CERT_CACHE_MAX of them (oldest evicted), so
// unverified requests can never grow it; Amazon uses one or two chain URLs at a time.
export const CERT_CACHE_MAX = 4;
// Alexa waits about 8 s for an answer: at most 3 s for the chain and 3 s for the price list leaves headroom.
export const CERT_FETCH_MS = 3_000;
export const OFFERS_BUDGET_MS = 3_000;
const CERT_CACHE_MS = 60 * 60 * 1000;
const CERT_MAX_BYTES = 64 * 1024;
const certCache = new Map<string, { certs: X509Certificate[]; at: number }>();
export const clearCertCache = () => certCache.clear();
export const certCacheSize = () => certCache.size;

async function fetchCerts(url: string, fetcher: typeof fetch): Promise<X509Certificate[] | null> {
  const res = await fetcher(url, { signal: AbortSignal.timeout(CERT_FETCH_MS) });
  if (!res.ok) return null;
  if (Number(res.headers.get('content-length') ?? '0') > CERT_MAX_BYTES) return null;
  // Count bytes while reading and stop at the cap: Content-Length may be missing or wrong.
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > CERT_MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  return splitPem(new TextDecoder().decode(bytes));
}

function remember(url: string, certs: X509Certificate[], nowMs: number) {
  certCache.delete(url);
  certCache.set(url, { certs, at: nowMs });
  while (certCache.size > CERT_CACHE_MAX) certCache.delete(certCache.keys().next().value!);
}

/** Verifies an Alexa request; null when it is genuine, otherwise the reason (answered with 400). */
export async function verifyAlexaRequest(
  headers: Headers,
  rawBody: Uint8Array,
  fetcher: typeof fetch,
  nowMs: number,
  trusted: ReadonlySet<string> = TRUSTED_ROOT_SPKI,
): Promise<string | null> {
  const certUrl = headers.get('SignatureCertChainUrl');
  if (!isValidCertUrl(certUrl)) return 'cert_url';
  const hit = certCache.get(certUrl!);
  let certs: X509Certificate[] | null = hit && nowMs - hit.at < CERT_CACHE_MS ? hit.certs : null;
  if (!certs) {
    try {
      certs = await fetchCerts(certUrl!, fetcher);
    } catch {
      return 'cert_fetch';
    }
    if (!certs) return 'cert_fetch';
  }
  // Re-checked even from the cache: a cached chain can expire.
  const chain = checkChain(certs, nowMs, trusted);
  if (chain) return chain;
  if (hit?.certs !== certs) remember(certUrl!, certs, nowMs);
  if (!verifyBodySignature(certs[0], headers.get('Signature-256'), rawBody)) return 'signature';
  return null;
}

// --- Conversation -------------------------------------------------------------------------------------

interface Slot { value?: string; resolutions?: { resolutionsPerAuthority?: { status?: { code?: string }; values?: { value: { id?: string } }[] }[] } }
export interface AlexaRequestEnvelope {
  context?: { System?: { application?: { applicationId?: string } } };
  session?: { application?: { applicationId?: string } };
  request: { type: string; timestamp?: string; intent?: { name: string; slots?: Record<string, Slot> } };
}

export interface AlexaResponse {
  version: '1.0';
  response: {
    outputSpeech?: { type: 'PlainText'; text: string };
    reprompt?: { outputSpeech: { type: 'PlainText'; text: string } };
    card?: { type: 'Simple'; title: string; content: string };
    shouldEndSession: boolean;
  };
}

const thb = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const baht = (n: number) => `${thb.format(n)} baht`;
const tag = (url: string) => {
  const u = new URL(url);
  if (u.hostname === 'buy.stripe.com') u.searchParams.set('client_reference_id', CARD_REF);
  return u.toString();
};

function say(text: string, end: boolean, card?: AlexaResponse['response']['card']): AlexaResponse {
  return {
    version: '1.0',
    response: {
      outputSpeech: { type: 'PlainText', text },
      ...(end ? {} : { reprompt: { outputSpeech: { type: 'PlainText', text: 'You can say: list offers, or ask the price of an offer.' } } }),
      ...(card ? { card } : {}),
      shouldEndSession: end,
    },
  };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** The offer a slot names: Alexa's resolved id first, then a loose match on the spoken words. */
export function findOffer(doc: OffersDoc, slot: Slot | undefined) {
  const all = [...doc.build_offers.map((o) => ({ kind: 'build' as const, offer: o })), ...doc.seo_plans.map((p) => ({ kind: 'seo' as const, offer: p }))];
  // Words that name several packages ("automation") never pick one, even when Alexa resolved a synonym.
  if (candidates(doc, slot).length > 1) return null;
  const resolved = slot?.resolutions?.resolutionsPerAuthority?.find((a) => a.status?.code === 'ER_SUCCESS_MATCH')?.values?.[0]?.value.id;
  if (resolved) {
    const hit = all.find((x) => x.offer.id === resolved);
    if (hit) return hit;
  }
  const spoken = norm(slot?.value ?? '');
  if (!spoken) return null;
  const exact = all.find((x) => norm(x.offer.name) === spoken);
  if (exact) return exact;
  // Only a single loose match counts: "automation" fits two packages, so the skill asks instead of guessing.
  const loose = all.filter((x) => norm(x.offer.name).includes(spoken) || spoken.includes(norm(x.offer.name)));
  return loose.length === 1 ? loose[0] : null;
}

/** Packages whose name contains the spoken words, for "did you mean ..." when more than one fits. */
export function candidates(doc: OffersDoc, slot: Slot | undefined): string[] {
  const spoken = norm(slot?.value ?? '');
  if (!spoken) return [];
  return [...doc.build_offers, ...doc.seo_plans].filter((o) => norm(o.name).includes(spoken)).map((o) => o.name);
}

export function listSpeech(doc: OffersDoc): string {
  const build = doc.build_offers.map((o) => `${o.name}, from ${baht(o.fromThb)}`).join('; ');
  const seo = doc.seo_plans.map((p) => `${p.name}, ${baht(p.thb)}${p.monthly ? ' a month' : ''}`).join('; ');
  return `We build: ${build}. SEO reports: ${seo}. Ask about one, for example: how much is the LINE chatbot?`;
}

export function offerResponse(doc: OffersDoc, slot: Slot | undefined): AlexaResponse {
  const found = findOffer(doc, slot);
  if (!found) {
    const options = candidates(doc, slot);
    if (options.length > 1) return say(`Did you mean ${options.slice(0, -1).join(', ')} or ${options.at(-1)}?`, false);
    return say("Sorry, I didn't catch which offer. Say: list offers, to hear them all.", false);
  }
  if (found.kind === 'build') {
    const o = found.offer;
    return say(
      `${o.name} starts at ${baht(o.fromThb)}, up to about ${baht(o.toThb)} depending on scope. ` +
        `We agree a quote first, on LINE. I've put the LINE link and the deposit link in your Alexa app.`,
      true,
      {
        type: 'Simple',
        title: `${o.name}: from ${baht(o.fromThb)}`,
        content:
          `1. Ask for a quote on LINE:\n${LINE_OA_URL}\n\n` +
          `2. After the quote is agreed, pay the ${baht(o.depositThb)} deposit (card or PromptPay):\n${tag(o.depositUrl)}\n\n` +
          `On a screen: ${SPEAKER_PAGE_URL}`,
      },
    );
  }
  const p = found.offer;
  return say(
    `${p.name} is ${baht(p.thb)}${p.monthly ? ' a month, charged to a card' : ', card or PromptPay'}. I've put the payment link in your Alexa app.`,
    true,
    {
      type: 'Simple',
      title: `${p.name}: ${baht(p.thb)}${p.monthly ? ' / month' : ''}`,
      content: `Pay securely on Stripe:\n${tag(p.thbUrl)}\n\nQuestions first? LINE: ${LINE_OA_URL}`,
    },
  );
}

export function alexaReply(envelope: AlexaRequestEnvelope, doc: OffersDoc | null): AlexaResponse | null {
  const { request } = envelope;
  if (request.type === 'SessionEndedRequest') return null; // no speech allowed
  const name = request.type === 'IntentRequest' ? request.intent?.name : undefined;
  if (name === 'AMAZON.StopIntent' || name === 'AMAZON.CancelIntent') return say('Goodbye.', true); // no catalog needed
  if (!doc) return say('Sorry, the price list is not available right now. Please try again in a minute.', true);
  if (request.type === 'LaunchRequest') {
    return say('Welcome to Kinetik. We build LINE chatbots, booking systems, websites, sales dashboards and automation, and we write SEO reports. Say: list offers, or ask the price of one.', false);
  }
  if (request.type !== 'IntentRequest' || !request.intent) return say('Sorry, I can only talk about our offers.', true);
  switch (request.intent.name) {
    case 'ListOffersIntent':
      return say(listSpeech(doc), false);
    case 'OfferPriceIntent':
      return offerResponse(doc, request.intent.slots?.OfferName);
    case 'AMAZON.HelpIntent':
      return say('You can say: list offers, or ask: how much is the business website? I will send the link to your Alexa app.', false);
    default:
      return say("Sorry, I can't help with that. Say: list offers, or ask the price of an offer.", false);
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json;charset=UTF-8' } });

/** POST /alexa. `rawBody` is the capped request body read by the router. */
export async function handleAlexaBody(
  headers: Headers,
  rawBody: Uint8Array,
  env: AlexaEnv,
  fetcher: typeof fetch = fetch,
  nowMs = Date.now(),
  trusted: ReadonlySet<string> = TRUSTED_ROOT_SPKI,
): Promise<Response> {
  if (!env.ALEXA_SKILL_ID) return json({ error: 'not_configured' }, 503);
  const problem = await verifyAlexaRequest(headers, rawBody, fetcher, nowMs, trusted);
  if (problem) return json({ error: problem }, 400);
  let envelope: AlexaRequestEnvelope;
  try {
    envelope = JSON.parse(new TextDecoder().decode(rawBody)) as AlexaRequestEnvelope;
  } catch {
    return json({ error: 'bad_json' }, 400);
  }
  const appId = envelope.context?.System?.application?.applicationId ?? envelope.session?.application?.applicationId;
  if (appId !== env.ALEXA_SKILL_ID) return json({ error: 'wrong_skill' }, 400);
  const ts = Date.parse(envelope.request?.timestamp ?? '');
  if (!Number.isFinite(ts) || Math.abs(nowMs - ts) > TIMESTAMP_TOLERANCE_MS) return json({ error: 'stale' }, 400);
  const t = envelope.request?.type;
  const intent = envelope.request?.intent?.name;
  const needsCatalog = t !== 'SessionEndedRequest' && intent !== 'AMAZON.StopIntent' && intent !== 'AMAZON.CancelIntent';
  const offers = needsCatalog
    ? await Promise.race([loadOffers(env, fetcher), new Promise<null>((resolve) => setTimeout(() => resolve(null), OFFERS_BUDGET_MS))])
    : null;
  const reply = alexaReply(envelope, offers);
  return reply ? json(reply) : json({ version: '1.0', response: {} });
}
