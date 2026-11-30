import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createSign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  alexaReply,
  checkChain,
  findOffer,
  handleAlexaBody,
  isValidCertUrl,
  LINE_OA_URL,
  listSpeech,
  spkiHash,
  splitPem,
  type AlexaRequestEnvelope,
  certCacheSize,
  clearCertCache,
  CERT_CACHE_MAX,
  OFFERS_BUDGET_MS,
} from '../src/alexa.js';
import type { OffersDoc } from '../src/line.js';
import { handleRequest, type Env } from '../src/worker.js';

const doc: OffersDoc = {
  version: 1,
  build_offers: [
    { id: 'line-chatbot-sme-v1', name: 'LINE OA Chatbot', thaiName: 'แชตบอท', summary: 's', fromThb: 20000, toThb: 50000, depositThb: 10000, depositUrl: 'https://buy.stripe.com/dep1', maintenanceThb: 3000, maintenanceUrl: 'https://buy.stripe.com/m1' },
    { id: 'business-website-v1', name: 'Business Website + Automation', thaiName: 'เว็บ', summary: 's', fromThb: 30000, toThb: 80000, depositThb: 15000, depositUrl: 'https://buy.stripe.com/dep2', maintenanceThb: 3000, maintenanceUrl: 'https://buy.stripe.com/m2' },
  ],
  seo_plans: [
    { id: 'seo-monthly-report', name: 'Monthly report', detail: 'd', thb: 14900, monthly: true, thbUrl: 'https://buy.stripe.com/seo1' },
    { id: 'seo-focused-start', name: 'Focused start', detail: 'd', thb: 6900, monthly: false, thbUrl: 'https://buy.stripe.com/seo2' },
  ],
};

// A throwaway CA + "echo-api.amazon.com" leaf made with openssl for this run only (no key is committed).
const dir = mkdtempSync(join(tmpdir(), 'alexa-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const ssl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' });
ssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt', '-days', '3650', '-subj', '/CN=Test Root');
ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', '/CN=echo-api.amazon.com');
writeFileSync(join(dir, 'san.ext'), 'subjectAltName=DNS:echo-api.amazon.com\n');
ssl('x509', '-req', '-in', 'leaf.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'leaf.crt', '-days', '3650', '-extfile', 'san.ext');
const chainPem = readFileSync(join(dir, 'leaf.crt'), 'utf8') + readFileSync(join(dir, 'ca.crt'), 'utf8');
const leafKey = readFileSync(join(dir, 'leaf.key'), 'utf8');
const [, testRoot] = splitPem(chainPem);
const trusted = new Set([spkiHash(testRoot)]);

const CERT_URL = 'https://s3.amazonaws.com/echo.api/echo-api-cert-test.pem';
const SKILL = 'amzn1.ask.skill.test';
const certFetcher = (offers = true) => (async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url === CERT_URL) return new Response(chainPem);
  if (offers && url.includes('offers.json')) return Response.json(doc);
  return new Response('nope', { status: 404 });
}) as typeof fetch;

function signed(envelope: object, key = leafKey) {
  const body = new TextEncoder().encode(JSON.stringify(envelope));
  const signature = createSign('sha256').update(body).sign(key, 'base64');
  return { body, headers: new Headers({ SignatureCertChainUrl: CERT_URL, 'Signature-256': signature }) };
}
const now = Date.now(); // the throwaway certificates are valid from the moment they were made
const envelope = (request: AlexaRequestEnvelope['request'], appId = SKILL) => ({
  context: { System: { application: { applicationId: appId } } },
  request: { timestamp: new Date(now).toISOString(), ...request },
});

test('cert URL rules from Amazon', () => {
  assert.equal(isValidCertUrl('https://s3.amazonaws.com/echo.api/echo-api-cert.pem'), true);
  assert.equal(isValidCertUrl('https://s3.amazonaws.com:443/echo.api/echo-api-cert.pem'), true);
  assert.equal(isValidCertUrl('https://S3.AMAZONAWS.COM/echo.api/../echo.api/x.pem'), true);
  assert.equal(isValidCertUrl('http://s3.amazonaws.com/echo.api/x.pem'), false);
  assert.equal(isValidCertUrl('https://notamazon.com/echo.api/x.pem'), false);
  assert.equal(isValidCertUrl('https://s3.amazonaws.com/EcHo.aPi/x.pem'), false);
  assert.equal(isValidCertUrl('https://s3.amazonaws.com/invalid.path/x.pem'), false);
  assert.equal(isValidCertUrl('https://s3.amazonaws.com:563/echo.api/x.pem'), false);
  assert.equal(isValidCertUrl('https://s3.amazonaws.com/echo.api/../invalid/x.pem'), false);
  assert.equal(isValidCertUrl(null), false);
  assert.equal(isValidCertUrl('not a url'), false);
  assert.equal(isValidCertUrl('https://s3.amazonaws.com/echo.api/x.pem?bust=1'), false);
  assert.equal(isValidCertUrl('https://s3.amazonaws.com/echo.api/x.pem#a'), false);
  assert.equal(isValidCertUrl('https://user:pw@s3.amazonaws.com/echo.api/x.pem'), false);
});

test("Amazon's real signing chain (2023) passes the pinned roots while it was valid, not after", () => {
  const real = splitPem(readFileSync(new URL('./fixtures/alexa-echo-api-cert-12.crt', import.meta.url), 'utf8'));
  assert.equal(checkChain(real, Date.parse('2023-06-01T00:00:00Z')), null);
  assert.equal(checkChain(real, Date.parse('2024-06-01T00:00:00Z')), 'certificate_expired');
  assert.equal(checkChain(real.slice(0, 2), Date.parse('2023-06-01T00:00:00Z')), 'certificate_chain'); // stops before a trusted root
  assert.equal(checkChain(real, Date.parse('2023-06-01T00:00:00Z'), new Set()), 'certificate_chain');
  assert.equal(checkChain([], 0), 'no_certificate');
});

test('certificate cache: only verified chains, bounded; a rejected chain is never cached', async () => {
  clearCertCache();
  const ok = signed(envelope({ type: 'LaunchRequest' }));
  await handleAlexaBody(ok.headers, ok.body, { ALEXA_SKILL_ID: SKILL }, certFetcher(), now, trusted);
  assert.equal(certCacheSize(), 1);
  clearCertCache();
  await handleAlexaBody(ok.headers, ok.body, { ALEXA_SKILL_ID: SKILL }, certFetcher(), now); // real roots reject the test CA
  assert.equal(certCacheSize(), 0);
  for (let i = 0; i < CERT_CACHE_MAX + 3; i++) {
    const r = signed(envelope({ type: 'LaunchRequest' }));
    const url = `https://s3.amazonaws.com/echo.api/cert-${i}.pem`;
    r.headers.set('SignatureCertChainUrl', url);
    const fetcher = (async (input: RequestInfo | URL) => (String(input) === url ? new Response(chainPem) : Response.json(doc))) as typeof fetch;
    await handleAlexaBody(r.headers, r.body, { ALEXA_SKILL_ID: SKILL }, fetcher, now, trusted);
  }
  assert.equal(certCacheSize(), CERT_CACHE_MAX);
  const huge = signed(envelope({ type: 'LaunchRequest' }));
  huge.headers.set('SignatureCertChainUrl', 'https://s3.amazonaws.com/echo.api/huge.pem');
  // No Content-Length (a stream): the byte count while reading stops it.
  const bigFetcher = (async () => new Response(new ReadableStream({ start(c) { for (let i = 0; i < 70; i++) c.enqueue(new Uint8Array(1024)); c.close(); } }))) as unknown as typeof fetch;
  assert.deepEqual(await (await handleAlexaBody(huge.headers, huge.body, { ALEXA_SKILL_ID: SKILL }, bigFetcher, now, trusted)).json(), { error: 'cert_fetch' });
  clearCertCache();
});

test('an issuer that is not a CA cannot vouch for the leaf', () => {
  // A second "leaf" (no CA:TRUE) signs a fake echo-api certificate: rejected even though the root is trusted.
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'notca.key', '-out', 'notca.csr', '-subj', '/CN=Not A CA');
  writeFileSync(join(dir, 'notca.ext'), 'basicConstraints=critical,CA:FALSE\n');
  ssl('x509', '-req', '-in', 'notca.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'notca.crt', '-days', '3650', '-extfile', 'notca.ext');
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'fake.key', '-out', 'fake.csr', '-subj', '/CN=echo-api.amazon.com');
  ssl('x509', '-req', '-in', 'fake.csr', '-CA', 'notca.crt', '-CAkey', 'notca.key', '-CAcreateserial', '-out', 'fake.crt', '-days', '3650', '-extfile', 'san.ext');
  const chain = splitPem(['fake.crt', 'notca.crt', 'ca.crt'].map((f) => readFileSync(join(dir, f), 'utf8')).join(''));
  assert.equal(checkChain(chain, Date.now() + 1_000, trusted), 'certificate_chain');
});

test('a slow price list does not hold the answer past the budget', async () => {
  const ok = signed(envelope({ type: 'LaunchRequest' }));
  const slowFetcher = (async (input: RequestInfo | URL) => {
    if (String(input) === CERT_URL) return new Response(chainPem);
    return new Promise<Response>(() => {}); // offers.json never answers
  }) as typeof fetch;
  const started = Date.now();
  const res = await handleAlexaBody(ok.headers, ok.body, { ALEXA_SKILL_ID: SKILL }, slowFetcher, now, trusted);
  assert.ok(Date.now() - started < OFFERS_BUDGET_MS + 1_500);
  assert.match((await res.json()).response.outputSpeech.text, /not available right now/);
});

test('an expired intermediate fails the chain even when the leaf is in date', () => {
  // root (10 y) -> intermediate (1 day) -> leaf (10 y): two days later only the intermediate is out of date.
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'mid.key', '-out', 'mid.csr', '-subj', '/CN=Short Intermediate');
  writeFileSync(join(dir, 'ca.ext'), 'basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n');
  ssl('x509', '-req', '-in', 'mid.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial', '-out', 'mid.crt', '-days', '1', '-extfile', 'ca.ext');
  ssl('req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'leaf2.key', '-out', 'leaf2.csr', '-subj', '/CN=echo-api.amazon.com');
  ssl('x509', '-req', '-in', 'leaf2.csr', '-CA', 'mid.crt', '-CAkey', 'mid.key', '-CAcreateserial', '-out', 'leaf2.crt', '-days', '3650', '-extfile', 'san.ext');
  const chain = splitPem(['leaf2.crt', 'mid.crt', 'ca.crt'].map((f) => readFileSync(join(dir, f), 'utf8')).join(''));
  const t = Date.now() + 1_000; // these certificates were made a moment ago, after the module's `now`
  assert.equal(checkChain(chain, t, trusted), null);
  assert.equal(checkChain(chain, t + 2 * 86_400_000, trusted), 'certificate_expired');
});

test('a genuine signed request gets an answer; tampering, wrong skill, stale time and bad signatures get 400', async () => {
  const ok = signed(envelope({ type: 'LaunchRequest' }));
  const res = await handleAlexaBody(ok.headers, ok.body, { ALEXA_SKILL_ID: SKILL }, certFetcher(), now, trusted);
  assert.equal(res.status, 200);
  assert.match((await res.json()).response.outputSpeech.text, /Welcome to Kinetik/);

  const tampered = signed(envelope({ type: 'LaunchRequest' }));
  const changed = new TextEncoder().encode(new TextDecoder().decode(tampered.body).replace('LaunchRequest', 'IntentRequest'));
  assert.equal((await handleAlexaBody(tampered.headers, changed, { ALEXA_SKILL_ID: SKILL }, certFetcher(), now, trusted)).status, 400);

  const otherSkill = signed(envelope({ type: 'LaunchRequest' }, 'amzn1.ask.skill.other'));
  assert.deepEqual(await (await handleAlexaBody(otherSkill.headers, otherSkill.body, { ALEXA_SKILL_ID: SKILL }, certFetcher(), now, trusted)).json(), { error: 'wrong_skill' });

  const stale = signed(envelope({ type: 'LaunchRequest' }));
  assert.deepEqual(await (await handleAlexaBody(stale.headers, stale.body, { ALEXA_SKILL_ID: SKILL }, certFetcher(), now + 151_000, trusted)).json(), { error: 'stale' });

  const noSig = signed(envelope({ type: 'LaunchRequest' }));
  noSig.headers.delete('Signature-256');
  assert.deepEqual(await (await handleAlexaBody(noSig.headers, noSig.body, { ALEXA_SKILL_ID: SKILL }, certFetcher(), now, trusted)).json(), { error: 'signature' });

  const badUrl = signed(envelope({ type: 'LaunchRequest' }));
  badUrl.headers.set('SignatureCertChainUrl', 'https://evil.example/echo.api/x.pem');
  assert.deepEqual(await (await handleAlexaBody(badUrl.headers, badUrl.body, { ALEXA_SKILL_ID: SKILL }, certFetcher(), now, trusted)).json(), { error: 'cert_url' });

  // The real (pinned) roots do not trust the throwaway CA.
  const untrusted = signed(envelope({ type: 'LaunchRequest' }));
  assert.equal((await handleAlexaBody(untrusted.headers, untrusted.body, { ALEXA_SKILL_ID: SKILL }, certFetcher(), now)).status, 400);

  assert.equal((await handleAlexaBody(ok.headers, ok.body, {}, certFetcher(), now, trusted)).status, 503);
});

test('price question: build offers are quote-first with LINE + tagged deposit link in the card', async () => {
  const req = signed(envelope({
    type: 'IntentRequest',
    intent: { name: 'OfferPriceIntent', slots: { OfferName: { value: 'line bot', resolutions: { resolutionsPerAuthority: [{ status: { code: 'ER_SUCCESS_MATCH' }, values: [{ value: { id: 'line-chatbot-sme-v1' } }] }] } } } },
  }));
  const body = await (await handleAlexaBody(req.headers, req.body, { ALEXA_SKILL_ID: SKILL }, certFetcher(), now, trusted)).json();
  assert.match(body.response.outputSpeech.text, /starts at 20,000 baht/);
  assert.match(body.response.outputSpeech.text, /quote first, on LINE/);
  assert.equal(body.response.card.type, 'Simple');
  assert.ok(body.response.card.content.indexOf(LINE_OA_URL) < body.response.card.content.indexOf('https://buy.stripe.com/dep1?client_reference_id=alexa_card'));
  assert.equal(body.response.shouldEndSession, true);
});

test('SEO plans pay directly; monthly ones say so; spoken names match without resolution', () => {
  const r = alexaReply({ request: { type: 'IntentRequest', intent: { name: 'OfferPriceIntent', slots: { OfferName: { value: 'monthly report' } } } } }, doc)!;
  assert.match(r.response.outputSpeech!.text, /14,900 baht a month, charged to a card/);
  assert.match(r.response.card!.content, /seo1\?client_reference_id=alexa_card/);
  const once = alexaReply({ request: { type: 'IntentRequest', intent: { name: 'OfferPriceIntent', slots: { OfferName: { value: 'focused start' } } } } }, doc)!;
  assert.match(once.response.outputSpeech!.text, /card or PromptPay/);
  assert.equal(findOffer(doc, { value: 'business website' })?.offer.id, 'business-website-v1');
  assert.equal(findOffer(doc, { value: '' }), null);
  // "automation" fits two packages: no guess, ask back.
  const ambiguous = { ...doc, build_offers: [...doc.build_offers, { ...doc.build_offers[0], id: 'custom-automation-v1', name: 'Custom Business Automation' }] };
  assert.equal(findOffer(ambiguous, { value: 'automation' }), null);
  const ask = alexaReply({ request: { type: 'IntentRequest', intent: { name: 'OfferPriceIntent', slots: { OfferName: { value: 'automation' } } } } }, ambiguous)!;
  assert.equal(ask.response.outputSpeech!.text, 'Did you mean Business Website + Automation or Custom Business Automation?');
  assert.equal(ask.response.card, undefined);
  assert.equal(findOffer(ambiguous, { value: 'custom business automation' })?.offer.id, 'custom-automation-v1');
  // Even when Alexa resolves "automation" to one id, the word fits two packages: still ask.
  const resolvedAuto = { value: 'automation', resolutions: { resolutionsPerAuthority: [{ status: { code: 'ER_SUCCESS_MATCH' }, values: [{ value: { id: 'custom-automation-v1' } }] }] } };
  assert.equal(findOffer(ambiguous, resolvedAuto), null);
  const unknown = alexaReply({ request: { type: 'IntentRequest', intent: { name: 'OfferPriceIntent', slots: { OfferName: { value: 'spaceship' } } } } }, doc)!;
  assert.equal(unknown.response.shouldEndSession, false);
});

test('list, help, stop, fallback, session end and a missing price list', () => {
  assert.match(listSpeech(doc), /LINE OA Chatbot, from 20,000 baht; Business Website \+ Automation, from 30,000 baht\. SEO reports: Monthly report, 14,900 baht a month; Focused start, 6,900 baht/);
  const intent = (name: string) => alexaReply({ request: { type: 'IntentRequest', intent: { name } } }, doc)!;
  assert.equal(intent('ListOffersIntent').response.shouldEndSession, false);
  assert.match(intent('AMAZON.HelpIntent').response.outputSpeech!.text, /list offers/);
  assert.equal(intent('AMAZON.StopIntent').response.shouldEndSession, true);
  assert.equal(intent('AMAZON.CancelIntent').response.outputSpeech!.text, 'Goodbye.');
  assert.match(intent('AMAZON.FallbackIntent').response.outputSpeech!.text, /can't help/);
  assert.equal(alexaReply({ request: { type: 'SessionEndedRequest' } }, doc), null);
  assert.match(alexaReply({ request: { type: 'LaunchRequest' } }, null)!.response.outputSpeech!.text, /not available/);
  assert.equal(alexaReply({ request: { type: 'IntentRequest', intent: { name: 'AMAZON.StopIntent' } } }, null)!.response.outputSpeech!.text, 'Goodbye.');
  assert.equal(alexaReply({ request: { type: 'CanFulfillIntentRequest' } }, doc)!.response.shouldEndSession, true);
});

test('router: /alexa is POST only and needs the skill id', async () => {
  const env = { HOOKS_BUCKET: {} } as unknown as Env;
  const ctx = { waitUntil() {} };
  assert.equal((await handleRequest(new Request('https://hooks.test/alexa'), env, ctx)).status, 405);
  assert.equal((await handleRequest(new Request('https://hooks.test/alexa', { method: 'POST', body: '{}' }), env, ctx)).status, 503);
});

test('interaction model: every offer the agency sells is a slot value, intents match the handler', () => {
  const model = JSON.parse(readFileSync(new URL('../alexa/interaction-model.en-US.json', import.meta.url), 'utf8')).interactionModel.languageModel;
  const ids = model.types.find((t: { name: string }) => t.name === 'OFFER').values.map((v: { id: string }) => v.id).sort();
  assert.deepEqual(ids, [
    'appointment-booking-line-v1', 'business-website-v1', 'custom-automation-v1', 'line-chatbot-sme-v1', 'sales-dashboard-line-v1',
    'seo-focused-start', 'seo-monthly-report', 'seo-report-action-review',
  ]);
  const intents = model.intents.map((i: { name: string }) => i.name);
  for (const name of ['ListOffersIntent', 'OfferPriceIntent', 'AMAZON.HelpIntent', 'AMAZON.StopIntent', 'AMAZON.CancelIntent', 'AMAZON.FallbackIntent']) assert.ok(intents.includes(name), name);
  const manifest = JSON.parse(readFileSync(new URL('../alexa/skill.json', import.meta.url), 'utf8')).manifest;
  assert.equal(manifest.apis.custom.endpoint.uri, 'https://hooks.bookchaowalit.com/alexa');
  assert.equal(manifest.privacyAndCompliance.allowsPurchases, false);
});
