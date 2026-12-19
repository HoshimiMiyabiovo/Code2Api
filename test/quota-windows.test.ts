import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createGateway, type Gateway } from '../src/http/app.js';

/**
 * OpenCode Go 的额度接口形状（fake 上游，不碰真实额度）：
 *   { usage: { rolling|weekly|monthly: { status, percent(已用), resetsAt } } }
 * 探针必须把「已用」换算成「剩余」，多窗口取最紧的那个参与路由。
 */
const MONTHLY_RESET = Date.parse('2027-01-20T00:00:00.000Z');
const WEEKLY_RESET = Date.parse('2027-01-05T00:00:00.000Z');

interface Fake {
  baseUrl: string;
  usageHits: string[];
  chats: string[];
  close: () => Promise<void>;
}

async function startFake(): Promise<Fake> {
  const usageHits: string[] = [];
  const chats: string[] = [];
  const server: Server = createServer(async (req: IncomingMessage, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const auth = String(req.headers.authorization ?? '');
    if (req.method === 'GET' && url.pathname === '/inference/go/v1/usage') {
      usageHits.push(auth);
      const exhausted = auth.includes('key-blocked');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          usage: {
            // rolling 用边界值 1 锁住小数换算的边界歧义：percent: 1 是整数「已用 1%」，
            // 不得被当成 0~1 小数乘 100（否则剩余变 0%，渠道被误判耗尽）。
            rolling: { status: 'ok', percent: 1, resetsAt: new Date(WEEKLY_RESET).toISOString() },
            weekly: { status: 'ok', percent: 34, resetsAt: new Date(WEEKLY_RESET).toISOString() },
            monthly: {
              status: exhausted ? 'rate-limited' : 'ok',
              percent: exhausted ? 100 : 0,
              resetsAt: new Date(MONTHLY_RESET).toISOString(),
            },
          },
        }),
      );
      return;
    }
    if (req.method === 'GET' && url.pathname === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'shared' }] }));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      for await (const _chunk of req) {
        // drain
      }
      chats.push(auth);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'fake',
          object: 'chat.completion',
          model: 'shared',
          choices: [{ index: 0, message: { role: 'assistant', content: 'Hello' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'not found' } }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    usageHits,
    chats,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

interface Harness {
  base: string;
  adminToken: string;
  configPath: string;
  gateway: Gateway;
  close: () => Promise<void>;
}

async function startGateway(yaml: string): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'code2api-quota-'));
  const dbPath = join(dir, 'gateway.db').replaceAll('\\', '/');
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, yaml.replaceAll('__DB__', dbPath), 'utf8');
  const config = loadConfig(configPath);
  const gateway = await createGateway(config, { configPath });
  await gateway.app.listen({ host: '127.0.0.1', port: 0 });
  const address = gateway.app.server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    adminToken: gateway.ctx.adminToken,
    configPath,
    gateway,
    close: async () => {
      await gateway.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function providerYaml(id: string, priority: number, baseUrl: string, keyLabel: string): string {
  return `  - id: ${id}
    type: openai-compatible
    priority: ${priority}
    base_url: ${baseUrl}/v1
    keys:
      - label: ${keyLabel}
        key: ${keyLabel}
    quota:
      enabled: true
      url: ${baseUrl}/inference/go/v1/usage
      interval_ms: 60000
      windows:
        - key: rolling
          label: 5h
          used_percent_path: usage.rolling.percent
          reset_at_path: usage.rolling.resetsAt
          status_path: usage.rolling.status
        - key: weekly
          label: 每周
          used_percent_path: usage.weekly.percent
          reset_at_path: usage.weekly.resetsAt
          status_path: usage.weekly.status
        - key: monthly
          label: 每月
          used_percent_path: usage.monthly.percent
          reset_at_path: usage.monthly.resetsAt
          status_path: usage.monthly.status
    models:
      - id: shared
        upstream: up-shared
`;
}

test('OpenCode Go 三窗口额度：已用转剩余、取最紧窗口、耗尽跳路由', async () => {
  const fake = await startFake();
  const harness = await startGateway(`
server:
  port: 0
admin:
  token: test-admin
storage:
  path: __DB__
catalog:
  sync_enabled: false
health:
  enabled: true
  interval_ms: 3600000
  timeout_ms: 5000
providers:
${providerYaml('go-blocked', 10, fake.baseUrl, 'key-blocked')}${providerYaml('go-ok', 20, fake.baseUrl, 'key-ok')}`);
  try {
    const probe = await fetch(`${harness.base}/admin/api/maintenance/probe`, {
      method: 'POST',
      headers: { authorization: `Bearer ${harness.adminToken}` },
    });
    assert.equal(probe.status, 200);
    const body = await probe.json();

    const ok = body.providers['go-ok'].quota;
    assert.equal(ok.windows.length, 3);
    assert.deepEqual(
      ok.windows.map((window: { key: string }) => window.key),
      ['rolling', 'weekly', 'monthly'],
    );
    // 上游给的是已用百分比，探针要换算成剩余；rolling=1 必须读作已用 1%（剩余 99%）。
    assert.equal(ok.windows[0].remainingPercent, 99);
    assert.equal(ok.windows[1].remainingPercent, 66);
    assert.equal(ok.windows[2].remainingPercent, 100);
    assert.equal(ok.windows[1].label, '每周');
    assert.equal(ok.windows[1].status, 'ok');
    // 顶层字段指向最紧的窗口（每周 66%）。
    assert.equal(ok.remainingPercent, 66);
    assert.equal(ok.resetAt, WEEKLY_RESET);

    const blocked = body.providers['go-blocked'].quota;
    assert.equal(blocked.windows[2].remainingPercent, 0);
    assert.equal(blocked.windows[2].status, 'rate-limited');
    assert.equal(blocked.remainingPercent, 0);
    assert.equal(blocked.resetAt, MONTHLY_RESET);

    // 耗尽窗口的渠道不参与路由，请求落到 go-ok。
    const chat = await fetch(`${harness.base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'shared',
        messages: [{ role: 'user', content: 'hello' }],
        max_tokens: 8,
      }),
    });
    assert.equal(chat.status, 200);
    assert.equal(fake.chats.length, 1);
    assert.ok(fake.chats[0]?.includes('key-ok'));
    // 额度查询带的是各自 key 的 Bearer 头，且只发 GET。
    assert.deepEqual(fake.usageHits.sort(), ['Bearer key-blocked', 'Bearer key-ok']);
  } finally {
    await harness.close();
    await fake.close();
  }
});

test('额度探针配置可经面板保存并回写 YAML（windows 不丢）', async () => {
  const fake = await startFake();
  const harness = await startGateway(`
server:
  port: 0
admin:
  token: test-admin
storage:
  path: __DB__
catalog:
  sync_enabled: false
health:
  enabled: false
providers:
${providerYaml('go-ok', 10, fake.baseUrl, 'key-ok')}`);
  try {
    const headers = {
      authorization: `Bearer ${harness.adminToken}`,
      'content-type': 'application/json',
    };
    const list = await fetch(`${harness.base}/admin/api/channels`, { headers }).then((r) => r.json());
    const view = list.channels[0];
    assert.equal(view.quota.windows.length, 3);
    assert.equal(view.quota.windows[1].label, '每周');
    assert.equal(view.quota.headers, undefined);

    const payload = {
      id: view.id,
      type: view.type,
      priority: view.priority,
      enabled: view.enabled,
      baseUrl: view.baseUrl,
      authHeader: view.authHeader,
      tokenLimitField: view.tokenLimitField,
      sendStreamOptions: view.sendStreamOptions,
      freeOnly: view.freeOnly,
      keys: view.keys.map((key: { label: string }) => ({ action: 'keep', label: key.label })),
      models: view.models.map((model: Record<string, unknown>) => ({
        id: model.id,
        upstream: model.upstream ?? undefined,
        contextWindow: model.contextWindow ?? undefined,
        maxOutputTokens: model.maxOutputTokens ?? undefined,
        capabilities: model.capabilities,
        reasoningEffort: model.reasoningEffort ?? undefined,
        source: model.source,
      })),
      quota: {
        enabled: true,
        url: `${fake.baseUrl}/inference/go/v1/usage`,
        intervalMs: 30000,
        timeoutMs: 5000,
        windows: [
          {
            key: 'weekly',
            label: '每周',
            usedPercentPath: 'usage.weekly.percent',
            resetAtPath: 'usage.weekly.resetsAt',
            statusPath: 'usage.weekly.status',
          },
        ],
      },
    };
    const saved = await fetch(`${harness.base}/admin/api/channels/${view.id}`, {
      method: 'PUT',
      headers,
      body: JSON.stringify(payload),
    });
    assert.equal(saved.status, 200);

    // 保存后回读 YAML：windows 要写回文件，interval/timeout 也要跟着变。
    const reloaded = loadConfig(harness.configPath);
    const provider = reloaded.providers.find((item) => item.id === 'go-ok');
    assert.ok(provider && provider.type === 'openai-compatible');
    assert.equal(provider.quota?.intervalMs, 30000);
    assert.equal(provider.quota?.timeoutMs, 5000);
    assert.equal(provider.quota?.windows.length, 1);
    assert.equal(provider.quota?.windows[0]?.key, 'weekly');
    assert.equal(provider.quota?.windows[0]?.usedPercentPath, 'usage.weekly.percent');

    // 保存后热加载的渠道视图同样反映新配置。
    const after = await fetch(`${harness.base}/admin/api/channels`, { headers }).then((r) => r.json());
    assert.equal(after.channels[0].quota.intervalMs, 30000);
    assert.equal(after.channels[0].quota.windows[0].key, 'weekly');
  } finally {
    await harness.close();
    await fake.close();
  }
});
