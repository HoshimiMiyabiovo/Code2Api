import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import {
  adaptiveProbeBatch,
  PoolSupervisor,
  runAdaptiveBatches,
} from '../src/core/pool-supervisor.js';
import type { Registry } from '../src/providers/registry.js';

test('自适应批量：按上一批限流比例收缩，下限生效', async () => {
  assert.equal(adaptiveProbeBatch(4, 10, 0, 1), 4);
  assert.equal(adaptiveProbeBatch(4, 10, 0.25, 1), 3);
  assert.equal(adaptiveProbeBatch(4, 10, 0.5, 1), 2);
  assert.equal(adaptiveProbeBatch(4, 10, 0.75, 1), 1);
  assert.equal(adaptiveProbeBatch(8, 10, 0.3, 2), 6);
  assert.equal(adaptiveProbeBatch(4, 2, 0.9, 1), 1);
  assert.equal(adaptiveProbeBatch(1, 5, 1, 1), 1);
});

test('自适应批量：全限流时收缩到下限，全部成功时恢复上限', async () => {
  const throttled = await runAdaptiveBatches(
    Array.from({ length: 10 }, (_, i) => i),
    { adaptive: true, base: 4, minBatch: 1 },
    async () => true,
  );
  assert.deepEqual(throttled, [4, 1, 1, 1, 1, 1, 1]);

  const healthy = await runAdaptiveBatches(
    Array.from({ length: 10 }, (_, i) => i),
    { adaptive: true, base: 4, minBatch: 1 },
    async () => false,
  );
  assert.deepEqual(healthy, [4, 4, 2]);

  const all = await runAdaptiveBatches(
    Array.from({ length: 10 }, (_, i) => i),
    { adaptive: false, base: 4, minBatch: 1 },
    async () => true,
  );
  assert.deepEqual(all, [10]);
});

test('探测结论超过有效期后读作未探测，不再参与路由', async () => {
  const quota = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        data: {
          remaining_percent: 0,
          reset_at: Math.floor(Date.now() / 1000) + 3600,
        },
      }),
    );
  });
  await new Promise<void>((resolve) => quota.listen(0, '127.0.0.1', resolve));
  const quotaAddress = quota.address() as AddressInfo;

  const dir = mkdtempSync(join(tmpdir(), 'code2api-probe-policy-'));
  const configPath = join(dir, 'config.yaml');
  writeFileSync(
    configPath,
    `
server:
  port: 0
admin:
  token: test-admin
storage:
  path: ${join(dir, 'gateway.db').replaceAll('\\', '/')}
catalog:
  sync_enabled: false
health:
  enabled: true
  interval_ms: 3600000
  timeout_ms: 1000
  conclusion_ttl_ms: 60000
  adaptive_batch: true
  batch_size: 4
  min_batch_size: 1
providers:
  - id: p1
    type: openai-compatible
    base_url: http://127.0.0.1:9/v1
    keys:
      - label: main
        key: test-key
    quota:
      enabled: true
      url: http://127.0.0.1:${quotaAddress.port}/quota
      interval_ms: 1000
      timeout_ms: 1000
      remaining_path: data.remaining_percent
      reset_at_path: data.reset_at
    models:
      - id: m1
        upstream: up-m1
`,
    'utf8',
  );
  const config = loadConfig(configPath);

  let now = Date.now();
  const supervisor = new PoolSupervisor(() => now);
  const key = { key: 'test-key', label: 'main' };
  const provider = {
    id: 'p1',
    enabled: true,
    type: 'openai-compatible',
    config: config.providers[0],
    adapter: {
      listModels: async () => [{ id: 'm1' }],
    },
    keys: {
      attemptOrder: () => [key],
      hasUsableKey: () => true,
    },
    models: [],
  };
  const registry = { providers: [provider] } as unknown as Registry;

  try {
    supervisor.start(registry, config);
    await supervisor.probeAll();

    const fresh = supervisor.snapshot('p1');
    assert.equal(fresh.health.status, 'healthy');
    assert.equal(fresh.quota?.remainingPercent, 0);
    assert.equal(supervisor.isExhausted('p1'), true);
    assert.ok((supervisor.retryAfterSeconds('p1') ?? 0) > 0);

    now += config.health.conclusionTtlMs + 1;
    const stale = supervisor.snapshot('p1');
    assert.equal(stale.health.status, 'unknown');
    assert.equal(stale.health.stale, true);
    assert.equal(stale.quota, null);
    assert.equal(supervisor.isExhausted('p1'), false);
    assert.equal(supervisor.retryAfterSeconds('p1'), undefined);
  } finally {
    supervisor.stop();
    quota.closeAllConnections();
    await new Promise<void>((resolve) => quota.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
});
