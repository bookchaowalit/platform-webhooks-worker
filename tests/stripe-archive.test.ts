import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { unstable_readConfig } from 'wrangler';
import type { R2BucketLike } from '../src/worker.js';

test('the configured Worker preserves the first signed Stripe delivery in local R2', { timeout: 30_000 }, async () => {
  const output = mkdtempSync(join(tmpdir(), 'hooks-stripe-'));
  let emulator: Miniflare | undefined;
  try {
    const config = unstable_readConfig({});
    assert.ok(config.compatibility_date);
    execFileSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'deploy', '--dry-run', '--outdir', output], {
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
      stdio: 'pipe',
      timeout: 20_000,
    });
    const worker = readdirSync(output).find((file) => file.endsWith('.js'));
    assert.ok(worker, 'Wrangler should emit the configured entrypoint');

    const key = 'fixture-local-stripe-signature';
    const timestamp = Math.floor(Date.now() / 1000);
    const event = { id: 'evt_r2Fixture', type: 'checkout.session.completed', created: timestamp };
    emulator = new Miniflare(convertV4MiniflareOptions({
      modules: true,
      scriptPath: join(output, worker),
      modulesRoot: output,
      compatibilityDate: config.compatibility_date,
      compatibilityFlags: config.compatibility_flags,
      bindings: { STRIPE_WEBHOOK_SECRET: key },
      r2Buckets: { HOOKS_BUCKET: 'stripe-archive-fixture' },
    }));
    const bucket = await emulator.getR2Bucket('HOOKS_BUCKET') as unknown as Pick<R2BucketLike, 'get'> & {
      list(options: { prefix: string }): Promise<{ objects: { key: string }[] }>;
    };
    const stripe = emulator;
    const post = (body: Uint8Array<ArrayBuffer>) => {
      const digest = createHmac('sha256', key).update(`${timestamp}.`).update(body).digest('hex');
      return stripe.dispatchFetch('http://worker.local/stripe', {
        method: 'POST',
        headers: { 'stripe-signature': `t=${timestamp},v1=${digest}` },
        body,
      });
    };
    const encoder = new TextEncoder();
    const deliveries = [
      encoder.encode('\uFEFF' + JSON.stringify({ ...event, marker: 'ทดสอบ' })),
      encoder.encode(JSON.stringify({ ...event, marker: 'fixture replay' })),
    ];
    const responses = await Promise.all(deliveries.map(post));
    assert.deepEqual(responses.map((response) => response.status), [200, 200]);
    const { objects } = await bucket.list({ prefix: 'bronze/stripe/' });
    assert.equal(objects.length, 1);
    const stored = await bucket.get(objects[0].key);
    assert.ok(stored);
    const original = Buffer.from(await stored.arrayBuffer());
    assert.ok(deliveries.some((delivery) => original.equals(delivery)));
    const redelivery = await post(encoder.encode(JSON.stringify({ ...event, marker: 'later retry' })));
    assert.equal(redelivery.status, 200);
    const replay = await bucket.get(objects[0].key);
    assert.ok(replay);
    assert.deepEqual(Buffer.from(await replay.arrayBuffer()), original);
  } finally {
    await emulator?.dispose();
    rmSync(output, { recursive: true, force: true });
  }
});
