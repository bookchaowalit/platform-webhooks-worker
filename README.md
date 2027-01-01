# hooks-worker (`solo-empire-hooks`)

Cloudflare Worker for the reserved `hooks.bookchaowalit.com` host
(`infra/platform/domains.yaml`, access `public-signed`). It accepts signed
inbound webhooks and writes the raw event to R2 before anything else.

Current slice: **Stripe only**. LINE, GitHub, and iPaaS sources are future slices.

## Behavior

| Route | Behavior |
|---|---|
| `POST /stripe` | Verifies `Stripe-Signature` against the original request bytes using HMAC-SHA256 and a 300 s tolerance. Conditionally creates `bronze/stripe/YYYY/MM/DD/<event.id>.json` in `HOOKS_BUCKET` with the first verified payload. Redelivery reads the archived payload before retrying the enqueue. Successful acceptance returns `200 {"received":true}`. |
| `GET /healthz` | `200 {"ok":true,"dlq_backlog":0}` when the DLQ reports zero messages and the forwarding configuration is consistent. A positive backlog, unavailable count, or partially configured forwarder returns `503`. |
| anything else | `404` (`405` for non-POST `/stripe`) |

- Body limit: 256 KB (`413` above it).
- Missing `STRIPE_WEBHOOK_SECRET` → `503` (no event accepted unverified).
- Errors: when the `SENTRY_DSN` secret is set, uncaught errors go to Sentry
  (`@sentry/cloudflare`, errors only: no tracing, breadcrumbs, request, headers,
  body or user; see `src/sentry.ts`). Unset = off.
- Queue (ADR-0008): after the R2 write the Worker sends an envelope
  `{id,type:"stripe.<type>",version,occurred_at,producer,correlation_id,causation_id,data}`
  to the Cloudflare Queue `hooks-inbound`; `data` is the minimal summary
  `{id,type,amount,currency,created,livemode,payment_link}` (no emails or names). If the
  archive is unavailable or the queue send fails, the answer is `503` so Stripe retries.
- Consumer: the same Worker consumes `hooks-inbound`. With `FORWARD_URL` and
  `FORWARD_TOKEN` set it POSTs the envelope with a bearer credential and an
  `idempotency-key` header (= event id); a non-2xx or network error is retried after
  30 s × attempt, and after 5 retries the message moves to `hooks-inbound-dlq`. With
  both settings absent, the consumer acknowledges in archive-only mode. If just one
  setting is present, the consumer retries and readiness returns `503`.
- Without the `HOOKS_QUEUE` binding the optional best-effort `ctx.waitUntil` forward
  sends the summary with the same idempotency key.

## Local checks

```bash
npm ci
npm test
npm run typecheck
```

`npm test` starts the configured Worker entrypoint at its compatibility date in
Miniflare and checks signed redeliveries against a local R2 binding.

## State (2026-10-24)

Deployed from this repository with the Infisical `/cloudflare` token (account that owns the
`bookchaowalit.com` zone): R2 bucket `solo-empire-hooks`, custom domain `hooks.bookchaowalit.com`,
`SENTRY_DSN` set (Sentry project `platform-webhooks-worker`), uptime Worker watches `/healthz`.

Stripe (2026-10-24, live mode): endpoint `we_1UU0wgKKW2mNhAm655H3D0Za` →
`https://hooks.bookchaowalit.com/stripe`, events `checkout.session.completed`,
`payment_intent.succeeded`, `charge.refunded`. Its signing secret is in Infisical `/stripe`
as `STRIPE_WEBHOOK_SECRET` and set as the Worker secret. Smoke: a self-signed synthetic event
answered `200` and was written to `bronze/stripe/2026/10/24/` (object then deleted so it never
counts as revenue); a bad signature answered `400`.

Redeployed 2026-11-28 at `e081ee9` (owner go-ahead; version `4d7b886d-ad47-410f-b7cc-b9f76b5cf362`, previous
`03d4e656-a637-43b2-9e78-1fb60e60af10` from 2026-11-03): ships the Sentry scrub fixes, the 10 s forward timeout and
`workers_dev = false`. Smoke: `/healthz` 200 `dlq_backlog 0`, `GET /stripe` 405, a bad signature 400.

Rollback: `npx wrangler secret delete STRIPE_WEBHOOK_SECRET` (route back to `503`), disable or
delete the endpoint in Stripe (`POST /v1/webhook_endpoints/<id>` `disabled=true`), or
`npx wrangler rollback` to the previous version.

Queue (2026-11-03, ADR-0008 M1): queues `hooks-inbound` and `hooks-inbound-dlq` created; the
Worker is producer and consumer (version `380307d1`). Smoke: synthetic signed event → `200`,
R2 object written, `wrangler tail` showed the queue batch consumed `ok`; object deleted
afterwards. No `FORWARD_URL` is set yet, so the consumer acks; the payment cell's ingest
endpoint becomes the target when it is ready.

## Stripe relay (R2 → Kafka)

`relay/stripe_relay.py` (workflow `stripe-relay.yml`, jobs-queue job `stripe-relay` at :50 UTC) turns the
LIVE events in `bronze/stripe/` into ADR-0008 envelopes on `commerce.events.v1`, shaped like the payment
cell's own events so the existing consumers need no change:

- `payment_intent.succeeded` → `payment.intent.succeeded` (`intent_id` = the `pi_…` id, `provider` = `stripe`)
- `refund.created` / `refund.updated` with status `succeeded` → `payment.refund.succeeded`, one per `re_…` id
  (`charge.refunded` is ignored: PromptPay refunds start pending and may fail)
- `workspace_id` is `stripe-direct` for every Payment Link sale (no platform workspace); test-mode events are skipped.

Consumers: platform-event-notifier (💰 Telegram, :58) and the lake sink (:05) → sales marts (:20) → revenue page.
A marker `control/stripe-relay/sent/<envelope-id>` is written after the broker acks and `control/stripe-relay/seen/<file>`
after a whole file is handled, so reruns neither resend nor re-read. Known gaps: a marker write that fails right after
an ack resends once (marts dedupe on the id; Telegram may ping twice); invoices marked paid outside Stripe
(`invoice.paid` without a PaymentIntent) are not relayed — Payment Links never create them.

Credentials (2026-11-29): Kafka user `stripe-relay` (write `commerce.events.v1` only; Infisical `/aiven`
`KAFKA_STRIPE_RELAY_*`) and an R2 token `stripe-relay-r2-hooks` scoped to this bucket (Infisical `/stripe-relay`),
set as `STRIPE_RELAY_*` repo secrets. Tests: `cd relay && uv run pytest`.

## LINE OA sales bot (`/line`)

`src/line.ts` answers the agency LINE OA through the Messaging API webhook
`https://hooks.bookchaowalit.com/line`:

- Adding the OA, the postback `offers` (rich menu / quick reply), or a message that is exactly a short
  command (ดูราคา, ราคา, แพ็กเกจ, ดูแพ็กเกจและราคา, price, pricing …; polite endings ignored)
  → a Flex carousel of every offer. Build offers lead with "ขอใบเสนอราคา" (the terms say the deposit is
  paid after the quote is agreed) and keep the live deposit link as a secondary "ตกลงใบเสนอราคาแล้ว" button;
  SEO plans are fixed-price and link straight to Stripe (one-off: card / PromptPay, monthly: card only).
  Free text is never read for intent (a project description that mentions ราคา, or "ชำระไปเมื่อวาน" after
  a payment, must reach a person): it gets the acknowledgement with a "ดูแพ็กเกจและราคา" quick reply.
- "ขอใบเสนอราคา" gets a reply asking for the project details and opens a 7-day quiet window
  (`control/line/quoting/<userId>`): text in that window gets no catalog and no auto reply, the owner answers;
  the rich-menu postback still shows the catalog. One customer's events in a webhook are answered in
  order; different customers in parallel. Prices and links come from
  `https://agency.bookchaowalit.com/offers.json` (built from agency-main-web `lib/offers.ts`, edge
  cache 5 min), so LINE shows exactly what `/pricing` shows. If that file is down or malformed the
  bot sends a plain link to `/pricing` instead.
- Each link gets `client_reference_id=line_<ref>`: a random 32-hex reference stored at
  `control/line/refs/<ref>` (LINE bucket) with the LINE user id, so a Stripe checkout session can be traced back to the
  chat without the user id appearing in a link that may be forwarded. Payment then follows the normal
  path (stripe-relay → Telegram 💰 → revenue). The details button always points at our own `/pricing`.
- Other text gets one "we'll answer within 2 business days" reply per customer per day (marker
  `control/line/acked/<userId>` in R2); the owner answers in the LINE OA chat. Groups and rooms are ignored.
- Each one-to-one event of a signed webhook is stored on its own at `bronze/line/YYYY/MM/DD/<webhookEventId>.json`
  in the separate R2 bucket `solo-empire-line` (binding `LINE_BUCKET`, written in parallel before the 200), never in `solo-empire-hooks`, so the
  stripe-relay token cannot read chats. Group and room events are dropped unstored. The body is capped at
  256 KiB while streaming, and the signature is checked on the raw bytes.
- Secrets (Wrangler): `LINE_CHANNEL_SECRET` (signature check) and `LINE_CHANNEL_ACCESS_TOKEN` (reply API).
  Without both (or without the `LINE_BUCKET` binding) the route answers 503 `not_configured`. Optional var `LINE_OFFERS_URL`.

Known gaps (Codex review 2026-11-29):
- no confirmation message is pushed to the customer after payment yet;
- chat text in `bronze/line/` and `control/line/refs/` has no retention rule yet, and an `unsend` event
  does not delete the stored copy;
- a failed reply (LINE 429/5xx/timeout) is logged only: the webhook already answered 200, and a reply
  token cannot be retried later;
- two messages from one customer at the same moment can both get the once-a-day acknowledgement;
- no rich-menu image in code (set the menu in LINE OA Manager with the action "postback: offers" or the
  text "ดูราคา").

## The owner's own LINE OA (`/line/hq`)

`src/line-hq.ts` answers a second, private LINE OA. It is in the code but **not switched on**: no such OA exists yet,
and the route answers 503 until all five settings below are there.

- It listens to one LINE user (`LINE_HQ_OWNER_USER_ID`); everybody else and every group gets no answer.
- Commands are whole messages: สรุป, งานค้าง, กำลังทำ, รออนุมัติ. `งาน: ...` adds a task and `ไอเดีย: ...` adds one tagged
  `idea`. Other text gets the list of commands.
- It can read and create tasks and nothing else. Money, posts, deletes and approvals are not commands: the bot gives
  the link to the decision page.
- A create carries `Idempotency-Key: line-hq-<webhookEventId>`, so a retry or a second delivery makes no second task.
- A new task is put on the `hooks-inbound` queue before LINE gets its 200. The bot tries to save it at once; the queue
  looks again after a minute and keeps trying for almost two hours, then the message goes to the DLQ and `/healthz` alerts.
  In the LINE Developers console turn on webhook redelivery, for the rare case that the queue itself is down.
- Nothing else that is typed here is kept. Task titles in the answers do pass through LINE.
- Settings (Wrangler secrets): `LINE_HQ_CHANNEL_SECRET`, `LINE_HQ_CHANNEL_ACCESS_TOKEN` (never the sales bot's),
  `LINE_HQ_OWNER_USER_ID` ("Your user ID" in the LINE Developers console), `LINE_HQ_TASKS_API` (https origin) and
  `LINE_HQ_TASKS_TOKEN` (an identity of its own with `tasks.task:read` and `tasks.task:write` only; register it in
  platform-empire so that the weekly rotation renews it).
- Switch on: set the secrets, deploy, set the webhook `https://hooks.bookchaowalit.com/line/hq`, turn off the OA's
  auto-response. Off: delete `LINE_HQ_CHANNEL_SECRET`; tasks already taken are still saved.
- Never roll back to a version from before this route while the bot is on: that code throws away queued tasks. Switch
  the bot off and wait two hours first.

## Telegram sales bot (`/telegram`)

`src/telegram.ts` runs a customer-facing Telegram bot (a new bot made with @BotFather, not the owner's
notifier bots) through the webhook `https://hooks.bookchaowalit.com/telegram`:

- Same offers, prices and rules as the LINE bot: `/start`, `/prices`, the exact catalog commands (ดูราคา …)
  or the "ดูแพ็กเกจและราคา" button → one message with every offer and an inline keyboard: "ขอใบเสนอราคา"
  first for build work, the deposit link second, SEO plans straight to Stripe. Links carry
  `client_reference_id=tg_<ref>` (`control/telegram/refs/<ref>` → chat id). offers.json down → `/pricing` link.
- Telegram has no admin inbox, so the bot relays (webhook allowed_updates: message, edited_message, callback_query): every customer message is copied whole
  (copyMessage: links, formatting, photos, files) to `TELEGRAM_OWNER_CHAT_ID` under a header with the customer's name; the owner presses Reply on that message and the text goes
  back to the customer (`control/telegram/relay/<owner chat id>/<owner message id>` → customer chat id).
- The customer gets one acknowledgement a day, none during the 7-day window after a quote request (in that
  window a typed price word also goes to the owner; `/prices` and the button still show the catalog).
- Long customer messages reach the owner in parts under Telegram's 4,096-character cap, each reply-able. If the
  owner cannot be reached (no `/start`, bot blocked), the customer is told to email instead of being promised
  an answer. Each `update_id` is claimed once with an R2 conditional write (`control/telegram/updates/<id>`), so a
  re-sent update sends nothing twice. A relayed message counts only once its reply mapping is saved.
- Updates are handled before the 200 and the webhook must be set with `max_connections: 1`, so Telegram sends
  the next update only after the previous one is done: one chat's messages are processed strictly in order.
- `TELEGRAM_OWNER_CHAT_ID` must be a private user id (positive number); a group or channel id answers 503.
- Only private chats are handled and stored (`bronze/telegram/YYYY/MM/DD/<update_id>.json`, R2 bucket
  `solo-empire-telegram`, binding `TELEGRAM_BUCKET`); groups and channels are dropped unstored.
- Secrets: `TELEGRAM_SALES_BOT_TOKEN`, `TELEGRAM_SALES_WEBHOOK_SECRET` (checked against the
  `X-Telegram-Bot-Api-Secret-Token` header; give the same value to `setWebhook` as `secret_token`) and
  `TELEGRAM_OWNER_CHAT_ID` (the owner must send /start to the bot once). Without any of them the route answers 503.

Known gaps (Codex review 2026-11-29, recorded rather than fixed):
- same retention and failed-send gaps as LINE (photos/files go both ways with copyMessage; customer edits reach
  the owner as "✏️ แก้ไขข้อความ");
- delivery is at-most-once: the update is claimed before it is handled, so if the Worker dies between the
  claim and the sends, the re-sent update does nothing (chosen over sending duplicates to customers). The
  same claim means a re-send that arrives while the first attempt is still running is answered 200 at once,
  so `max_connections=1` keeps order only while Telegram does not time out a request; a strict per-chat
  order would need a queue or Durable Object;
- LINE has no `max_connections`, so two webhook requests from one customer can still race on the quiet-window
  marker (a quote request immediately followed by "ราคา" in a separate request); fixing it needs a per-user
  lock such as a Durable Object.

## Owner deploy steps

These steps need the owner's Cloudflare and Stripe access. Run them yourself;
agents do not run `wrangler login`, create DNS, or set secrets.

```bash
cd infra/hooks-worker
npx wrangler login
npx wrangler r2 bucket create solo-empire-hooks
```

1. In the Stripe Dashboard → Developers → Webhooks, add an endpoint
   `https://hooks.bookchaowalit.com/stripe` subscribed to:
   `checkout.session.completed`, `payment_intent.succeeded`, `charge.refunded`.
   Copy that endpoint's signing secret.
2. Store it as a Worker secret (paste at the prompt; never commit it):

   ```bash
   npx wrangler secret put STRIPE_WEBHOOK_SECRET
   # optional forward
   npx wrangler secret put FORWARD_URL
   npx wrangler secret put FORWARD_TOKEN
   # optional error reporting
   npx wrangler secret put SENTRY_DSN
   ```

3. Uncomment the `routes` custom-domain block in `wrangler.toml` once the DNS
   binding for `hooks.bookchaowalit.com` is approved, then deploy:

   ```bash
   npx wrangler deploy
   ```

4. Smoke test:

   ```bash
   curl https://hooks.bookchaowalit.com/healthz
   ```

   Then use Stripe's "Send test webhook" and confirm an object appears under
   `bronze/stripe/` in the `solo-empire-hooks` bucket.

After a verified deploy, update the `hooks.bookchaowalit.com` entry status in
`infra/platform/domains.yaml`.

## Alexa skill (`POST /alexa`, smart speaker sales channel)

`src/alexa.ts` is the endpoint of a custom Alexa skill, "Kinetik" (the agency brand; the site no longer uses the Solo Empire name). It is English-only, because Alexa
has no Thai voice. It reads the same offers as `/pricing` and the LINE / Telegram bots (`loadOffers`).
- "list offers" speaks every package with its starting price.
- "how much is the <offer>" speaks the price and puts the links in a card in the Alexa phone app. Build offers
  are quote-first: the LINE OA link comes first, then the deposit link. SEO plans pay directly.
- Stripe links are tagged `client_reference_id=alexa_card`. Nothing is charged by voice, and the skill does
  not use in-skill purchasing.

Every request is verified as Amazon requires for a self-hosted endpoint:
- `SignatureCertChainUrl` is https on `s3.amazonaws.com` under `/echo.api/`.
- The certificate chain is in date (every certificate up to the trusted key) and the leaf SAN is
  `echo-api.amazon.com`. The chain URL has no query, fragment or user info. Only verified chains are cached,
  at most 4 of them, and a chain file over 64 KB is refused (bytes are counted while reading). Each certificate must be signed by
  the next, up to a pinned Amazon Root CA 1–4 / Starfield G2 key (SPKI SHA-256 in `TRUSTED_ROOT_SPKI`).
- `Signature-256` must verify over the raw body.
- The request timestamp must be within 150 s, and the application id must equal `ALEXA_SKILL_ID`.

Any failure answers 400; a worker without `ALEXA_SKILL_ID` answers 503. This needs the `nodejs_compat` flag,
for `node:crypto` `X509Certificate`. It was checked in workerd against Amazon's real chain.

Skill files: `alexa/skill.json` (manifest, endpoint `https://hooks.bookchaowalit.com/alexa`, certificate type
"Trusted") and `alexa/interaction-model.en-US.json` (invocation "kinetic studio", spelled as Alexa hears the brand, the slot values are the
offer ids). `tests/alexa.test.ts` keeps the slot values in step with the offers.

Owner setup (once):
1. Sign in at https://developer.amazon.com/alexa/console/ask with an Amazon account (creating the developer
   account is free). Create a skill: "Kinetik", Custom model, English (US), "Provision your own"
   backend.
2. In the JSON Editor, paste `alexa/interaction-model.en-US.json`. Save, then Build.
3. Under Endpoint, choose HTTPS and enter `https://hooks.bookchaowalit.com/alexa`. For the certificate, pick
   "My development endpoint has a certificate from a trusted certificate authority".
4. Copy the Skill ID (`amzn1.ask.skill....`) and store it in Infisical dev `/alexa` as `ALEXA_SKILL_ID`. Then:
   `infisical run --env dev --path /alexa -- sh -c 'printf %s "$ALEXA_SKILL_ID" | npx wrangler secret put ALEXA_SKILL_ID'`
   (run it with `/cloudflare` credentials too).
5. Test in the console's Test tab ("Development"), then submit for certification to publish.

Words that fit more than one package (for example "automation") get "Did you mean ...?" instead of a guess, even when Alexa resolved a synonym.

Known gaps:
- The chain check pins the root keys and requires every issuer to be a CA, but does not enforce
  `pathLenConstraint` (Node's `X509Certificate` does not expose it). A misissued sub-CA under Amazon's own
  roots would be needed to exploit it.
- English only.
- Card links are plain text, so the customer copies or taps them in the Alexa app.
- No account linking, so the bot cannot match a speaker user to a LINE chat.
