import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createGateway, type Gateway } from '../src/http/app.js';

type Behavior = 'cut' | 'cut-tool' | 'repeat' | 'new' | 'cut-always';

interface FakeUpstream {
  baseUrl: string;
  bodies: Array<Record<string, any>>;
  close: () => Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw;
}

function sseSend(res: import('node:http').ServerResponse, data: unknown): void {
  res.write(`data: ${JSON.stringify(data)}\n\n`);
}

async function startFake(behaviors: Behavior[]): Promise<FakeUpstream> {
  const bodies: Array<Record<string, any>> = [];
  const server: Server = createServer(async (req, res) => {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'not found' } }));
      return;
    }
    let body: Record<string, any> = {};
    try {
      body = JSON.parse(await readBody(req)) as Record<string, any>;
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    bodies.push(body);
    const behavior = behaviors[Math.min(bodies.length - 1, behaviors.length - 1)];

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    sseSend(res, {
      id: 'up',
      model: body.model,
      choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
    });

    if (behavior === 'cut' || behavior === 'cut-tool' || behavior === 'cut-always') {
      sseSend(res, {
        id: 'up',
        model: body.model,
        choices: [{ index: 0, delta: { content: 'Hello' }, finish_reason: null }],
      });
      sseSend(res, {
        id: 'up',
        model: body.model,
        choices: [{ index: 0, delta: { content: ' world' }, finish_reason: null }],
      });
      if (behavior === 'cut-tool') {
        sseSend(res, {
          id: 'up',
          model: body.model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_partial',
                    type: 'function',
                    function: { name: 'get_weather', arguments: '{"city":"' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      }
      // 模拟上游掐断：没有 finish_reason，也没有 [DONE]。
      res.end();
      return;
    }

    sseSend(res, {
      id: 'up',
      model: body.model,
      choices: [
        {
          index: 0,
          delta: { content: behavior === 'repeat' ? 'Hello world, again!' : ' continues.' },
          finish_reason: null,
        },
      ],
    });
    sseSend(res, {
      id: 'up',
      model: body.model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });
    res.write('data: [DONE]\n\n');
    res.end();
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        bodies,
        close: async () => {
          await new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          });
        },
      });
    });
  });
}

interface Harness {
  base: string;
  gateway: Gateway;
  close: () => Promise<void>;
}

async function startGateway(yaml: string): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'code2api-continuation-'));
  const dbPath = join(dir, 'gateway.db').replaceAll('\\', '/');
  const configPath = join(dir, 'config.yaml');
  writeFileSync(configPath, yaml.replaceAll('__DB__', dbPath), 'utf8');
  const config = loadConfig(configPath);
  const gateway = await createGateway(config, { configPath });
  await gateway.app.listen({ host: '127.0.0.1', port: 0 });
  const address = gateway.app.server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${address.port}`,
    gateway,
    close: async () => {
      await gateway.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function configFor(
  fake: FakeUpstream,
  continuation: { enabled?: boolean; max?: number } = {},
): string {
  return `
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
routing:
  max_attempts: 1
  retry:
    enabled: true
    max_retries: 0
    initial_delay_ms: 5
    max_delay_ms: 20
    jitter_ratio: 0
    retry_on: [rate_limit, server, timeout, network, empty_stream]
    respect_retry_after: true
    max_total_wait_ms: 1000
    stream_continuation:
      enabled: ${continuation.enabled === false ? 'false' : 'true'}
      max_continuations: ${continuation.max ?? 2}
      overlap_window: 512
providers:
  - id: fake
    type: openai-compatible
    base_url: ${fake.baseUrl}/v1
    timeouts:
      connect_ms: 1000
      ttfb_ms: 5000
      idle_ms: 5000
      total_ms: 20000
    keys:
      - label: main
        key: ok-key
    models:
      - id: test-model
        upstream: up-model
`;
}

function streamContent(sse: string): string {
  const parts: string[] = [];
  for (const line of sse.split('\n')) {
    if (!line.startsWith('data: ')) continue;
    const payload = line.slice(6).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const chunk = JSON.parse(payload) as any;
      const delta = chunk?.choices?.[0]?.delta;
      if (typeof delta?.content === 'string') parts.push(delta.content);
    } catch {
      // ignore
    }
  }
  return parts.join('');
}

async function postStream(harness: Harness): Promise<string> {
  const response = await fetch(`${harness.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'test-model',
      stream: true,
      messages: [{ role: 'user', content: 'say hello' }],
    }),
  });
  assert.equal(response.status, 200);
  return response.text();
}

test('断流续写：重复已输出文本会被裁掉，客户端只看到新增内容', async () => {
  const fake = await startFake(['cut', 'repeat']);
  const harness = await startGateway(configFor(fake));
  try {
    const sse = await postStream(harness);
    assert.equal(streamContent(sse), 'Hello world, again!');
    assert.equal(fake.bodies.length, 2);
    assert.match(sse, /"finish_reason":"stop"/);

    const continuation = fake.bodies[1];
    const messages = continuation.messages as any[];
    assert.equal(messages.length, 3);
    const assistant = messages[1];
    assert.equal(assistant.role, 'assistant');
    assert.equal(assistant.tool_calls[0].function.name, '__code2api_continue');
    assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), {
      text: 'Hello world',
    });
    assert.equal(messages[2].role, 'tool');
    assert.equal(continuation.tools, undefined);
  } finally {
    await harness.close();
    await fake.close();
  }
});

test('断流续写：上游正确从断点继续时原样透传', async () => {
  const fake = await startFake(['cut', 'new']);
  const harness = await startGateway(configFor(fake));
  try {
    const sse = await postStream(harness);
    assert.equal(streamContent(sse), 'Hello world continues.');
    assert.equal(fake.bodies.length, 2);
  } finally {
    await harness.close();
    await fake.close();
  }
});

test('工具调用已开始时不再续写', async () => {
  const fake = await startFake(['cut-tool']);
  const harness = await startGateway(configFor(fake));
  try {
    const sse = await postStream(harness);
    assert.equal(fake.bodies.length, 1);
    assert.match(sse, /"error"/);
    assert.equal(streamContent(sse), 'Hello world');
  } finally {
    await harness.close();
    await fake.close();
  }
});

test('续写次数受 max_continuations 限制', async () => {
  const fake = await startFake(['cut-always']);
  const harness = await startGateway(configFor(fake, { max: 2 }));
  try {
    const sse = await postStream(harness);
    assert.equal(fake.bodies.length, 3);
    assert.match(sse, /"error"/);
    // 续写流重复的都是已输出内容，不应重复发给客户端。
    assert.equal(streamContent(sse), 'Hello world');
  } finally {
    await harness.close();
    await fake.close();
  }
});

test('关闭断流续写后维持原行为', async () => {
  const fake = await startFake(['cut', 'repeat']);
  const harness = await startGateway(configFor(fake, { enabled: false }));
  try {
    const sse = await postStream(harness);
    assert.equal(fake.bodies.length, 1);
    assert.match(sse, /"error"/);
    assert.equal(streamContent(sse), 'Hello world');
  } finally {
    await harness.close();
    await fake.close();
  }
});
