import type {
  CanonicalRequest,
} from '../canonical.js';
import type { OpenAIProviderConfig, QuotaWindowConfig, ResolvedConfig } from '../config.js';
import type { ModelConfig } from '../config.js';
import { UpstreamError } from '../errors.js';
import { log } from '../logger.js';
import type { ProviderRuntime, Registry } from '../providers/registry.js';

export interface HealthSnapshot {
  status: 'healthy' | 'unhealthy' | 'unknown' | 'skipped';
  checkedAt: number;
  latencyMs?: number;
  error?: string;
  detail?: string;
  /** 结论已超过有效期，已按「未探测」处理。 */
  stale?: boolean;
}

export interface QuotaWindowSnapshot {
  key: string;
  label?: string;
  /** 剩余百分比（0-100）。上游给「已用」时探针已换算成剩余。 */
  remainingPercent?: number;
  resetAt?: number;
  status?: string;
}

export interface QuotaSnapshot {
  remainingPercent?: number;
  resetAt?: number;
  status?: string;
  checkedAt: number;
  latencyMs?: number;
  httpStatus?: number;
  error?: string;
  /** 多窗口额度（如 OpenCode Go 的 5 小时 / 每周 / 每月）；顶层字段指向最紧的那个窗口。 */
  windows?: QuotaWindowSnapshot[];
}

export interface KeepaliveSnapshot {
  lastAt: number;
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

export interface ProviderMonitorSnapshot {
  health: HealthSnapshot;
  quota: QuotaSnapshot | null;
  keepalive: KeepaliveSnapshot | null;
}

function getPath(value: unknown, path: string): unknown {
  return path
    .split('.')
    .reduce<unknown>((current, key) => {
      if (!current || typeof current !== 'object') return undefined;
      return (current as Record<string, unknown>)[key];
    }, value);
}

function firstDefined(value: unknown, paths: string[]): unknown {
  for (const path of paths) {
    const found = getPath(value, path);
    if (found !== undefined && found !== null) return found;
  }
  return undefined;
}

function normalizePercent(value: unknown): number | undefined {
  if (typeof value === 'string') {
    const match = /-?\d+(?:\.\d+)?/.exec(value);
    if (!match) return undefined;
    return normalizePercent(Number(match[0]));
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  // 0~1 开区间才按「小数占比」放大成百分比：边界值 0/1 必须按整数百分比处理——
  // OpenCode Go usage 接口返回整数（percent: 1 = 已用 1%），此前 1 被误乘 100 变成
  // 「已用 100%」→ 剩余 0%，面板显示 5h 0% 且 isExhausted 把整条渠道误判为耗尽。
  const percent = value > 0 && value < 1 ? value * 100 : value;
  return Math.max(0, Math.min(100, percent));
}

function normalizeTimestamp(value: unknown): number | undefined {
  if (typeof value === 'string') {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return normalizeTimestamp(numeric);
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  if (value > 1e12) return value;
  if (value > 1e9) return value * 1000;
  return Date.now() + value * 1000;
}

function normalizeStatus(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function quotaAuthHeader(provider: OpenAIProviderConfig, key: string): Record<string, string> {
  return provider.authHeader === 'bearer'
    ? { authorization: `Bearer ${key}` }
    : { 'x-api-key': key };
}

/**
 * 按上一批的限流比例收缩下一批探测并发：
 * ≥75% → 1/4，≥50% → 1/2，≥25% → 3/4，更低不收缩；不低于下限。
 */
export function adaptiveProbeBatch(
  base: number,
  remaining: number,
  throttleRatio: number,
  minBatch: number,
): number {
  if (remaining <= 0) return 0;
  const max = Math.max(1, Math.min(base, remaining));
  const min = Math.max(1, Math.min(minBatch, max));
  if (throttleRatio <= 0) return max;
  const factor =
    throttleRatio >= 0.75 ? 0.25 : throttleRatio >= 0.5 ? 0.5 : throttleRatio >= 0.25 ? 0.75 : 1;
  return Math.max(min, Math.min(max, Math.floor(max * factor)));
}

/** 按批执行 worker，返回各批实际大小；worker 返回 true 表示被限流。 */
export async function runAdaptiveBatches<T>(
  items: T[],
  options: { adaptive: boolean; base: number; minBatch: number },
  worker: (item: T) => Promise<boolean>,
): Promise<number[]> {
  const batches: number[] = [];
  if (!options.adaptive) {
    if (items.length > 0) batches.push(items.length);
    await Promise.all(items.map((item) => worker(item)));
    return batches;
  }
  let index = 0;
  let ratio = 0;
  while (index < items.length) {
    const size = adaptiveProbeBatch(
      options.base,
      items.length - index,
      ratio,
      options.minBatch,
    );
    if (size <= 0) break;
    const slice = items.slice(index, index + size);
    batches.push(slice.length);
    const results = await Promise.all(slice.map((item) => worker(item)));
    ratio = results.filter(Boolean).length / slice.length;
    index += slice.length;
  }
  return batches;
}

export class PoolSupervisor {
  private registry: Registry | null = null;
  private config: ResolvedConfig | null = null;
  private healthTimer: NodeJS.Timeout | null = null;
  private quotaTimer: NodeJS.Timeout | null = null;
  private keepaliveTimer: NodeJS.Timeout | null = null;
  private readonly health = new Map<string, HealthSnapshot>();
  private readonly quota = new Map<string, QuotaSnapshot>();
  private readonly keepalive = new Map<string, KeepaliveSnapshot>();
  private readonly lastQuotaAt = new Map<string, number>();
  private readonly lastKeepaliveAt = new Map<string, number>();
  private startedAt = 0;

  constructor(private readonly now: () => number = Date.now) {}

  start(registry: Registry, config: ResolvedConfig): void {
    this.stop();
    this.registry = registry;
    this.config = config;
    this.startedAt = this.now();
    const healthConfig = config.health;
    if (healthConfig.enabled) {
      this.healthTimer = setInterval(() => {
        void this.probeHealthAll().catch(() => {});
      }, healthConfig.intervalMs);
      this.healthTimer.unref?.();
    }
    this.quotaTimer = setInterval(() => {
      void this.probeQuotaAll().catch(() => {});
    }, 30000);
    this.quotaTimer.unref?.();
    this.keepaliveTimer = setInterval(() => {
      void this.runKeepaliveAll().catch(() => {});
    }, 30000);
    this.keepaliveTimer.unref?.();
  }

  stop(): void {
    for (const timer of [this.healthTimer, this.quotaTimer, this.keepaliveTimer]) {
      if (timer) clearInterval(timer);
    }
    this.healthTimer = null;
    this.quotaTimer = null;
    this.keepaliveTimer = null;
    this.registry = null;
    this.config = null;
  }

  private fresh(checkedAt: number | undefined): boolean {
    if (checkedAt === undefined) return false;
    // 时钟回拨（结论时间在未来）按新鲜处理，避免刚写入的结论立刻过期。
    if (checkedAt > this.now()) return true;
    const ttl = this.config?.health.conclusionTtlMs ?? 600000;
    return this.now() - checkedAt < ttl;
  }

  snapshot(providerId: string): ProviderMonitorSnapshot {
    const health = this.health.get(providerId);
    const healthFresh = health !== undefined && this.fresh(health.checkedAt);
    const quota = this.quota.get(providerId);
    return {
      health: healthFresh
        ? health
        : {
            status: 'unknown',
            checkedAt: health?.checkedAt ?? this.startedAt,
            stale: health !== undefined,
          },
      quota: quota && this.fresh(quota.checkedAt) ? quota : null,
      keepalive: this.keepalive.get(providerId) ?? null,
    };
  }

  isExhausted(providerId: string): boolean {
    const snapshot = this.quota.get(providerId);
    if (!snapshot || !this.fresh(snapshot.checkedAt)) return false;
    if (snapshot.remainingPercent === undefined) return false;
    if (snapshot.remainingPercent > 0) return false;
    if (snapshot.resetAt !== undefined && snapshot.resetAt <= this.now()) return false;
    return true;
  }

  retryAfterSeconds(providerId: string): number | undefined {
    const snapshot = this.quota.get(providerId);
    if (!snapshot?.resetAt || !this.fresh(snapshot.checkedAt)) return undefined;
    return Math.max(1, Math.ceil((snapshot.resetAt - this.now()) / 1000));
  }

  async probeAll(): Promise<void> {
    await this.probeHealthAll();
    await this.probeQuotaAll();
  }

  private async runBatched<T>(
    items: T[],
    worker: (item: T) => Promise<boolean>,
  ): Promise<void> {
    const health = this.config?.health;
    await runAdaptiveBatches(
      items,
      health
        ? {
            adaptive: health.adaptiveBatch,
            base: health.batchSize,
            minBatch: health.minBatchSize,
          }
        : { adaptive: false, base: 1, minBatch: 1 },
      worker,
    );
  }

  async probeHealthAll(): Promise<void> {
    if (!this.registry || !this.config?.health.enabled) return;
    await this.runBatched(this.registry.providers, (provider) => this.probeHealth(provider));
  }

  private async probeHealth(provider: ProviderRuntime): Promise<boolean> {
    const started = performance.now();
    const now = this.now();
    if (!provider.enabled) {
      this.health.set(provider.id, {
        status: 'skipped',
        checkedAt: now,
        detail: '已禁用',
      });
      return false;
    }
    if (provider.type === 'mock') {
      this.health.set(provider.id, { status: 'healthy', checkedAt: now, latencyMs: 0 });
      return false;
    }
    if (provider.type === 'opencode' || provider.type === 'zcode' || provider.type === 'qoder') {
      const adapter = provider.adapter as {
        workerSnapshot?: () => { state: string; lastError?: string | null };
      };
      const worker = adapter.workerSnapshot?.();
      if (!worker) {
        this.health.set(provider.id, { status: 'unknown', checkedAt: now });
        return false;
      }
      if (worker.state === 'ready') {
        this.health.set(provider.id, {
          status: 'healthy',
          checkedAt: now,
          detail: 'worker ready',
        });
      } else if (worker.state === 'error' || worker.state === 'stopped') {
        this.health.set(provider.id, {
          status: 'unhealthy',
          checkedAt: now,
          error: worker.lastError ?? worker.state,
        });
      } else {
        this.health.set(provider.id, {
          status: 'unknown',
          checkedAt: now,
          detail: worker.state,
        });
      }
      return false;
    }
    const config = provider.config as OpenAIProviderConfig;
    const key = provider.keys.attemptOrder()[0];
    if (!key || key.key === null) {
      this.health.set(provider.id, {
        status: 'skipped',
        checkedAt: now,
        detail: '无可用密钥',
      });
      return false;
    }
    try {
      if (typeof provider.adapter.listModels !== 'function') {
        this.health.set(provider.id, {
          status: 'unknown',
          checkedAt: now,
          detail: '适配器不支持探活',
        });
        return false;
      }
      const models = await provider.adapter.listModels(
        key.key,
        Math.min(this.config?.health.timeoutMs ?? 10000, config.timeouts.connectMs),
      );
      this.health.set(provider.id, {
        status: 'healthy',
        checkedAt: this.now(),
        latencyMs: Math.round(performance.now() - started),
        detail: `${models.length} 个模型`,
      });
      return false;
    } catch (error) {
      this.health.set(provider.id, {
        status: 'unhealthy',
        checkedAt: this.now(),
        latencyMs: Math.round(performance.now() - started),
        error: (error as Error).message,
      });
      return error instanceof UpstreamError && error.category === 'rate_limit';
    }
  }

  async probeQuotaAll(): Promise<void> {
    if (!this.registry) return;
    const now = this.now();
    const due = this.registry.providers.filter((provider) => {
      if (provider.config.type !== 'openai-compatible') return false;
      const quotaConfig = (provider.config as OpenAIProviderConfig).quota;
      if (!quotaConfig?.enabled) return false;
      const last = this.lastQuotaAt.get(provider.id) ?? 0;
      return now - last >= quotaConfig.intervalMs;
    });
    await this.runBatched(due, (provider) => {
      const config = provider.config as OpenAIProviderConfig;
      const quotaConfig = config.quota;
      if (!quotaConfig) return Promise.resolve(false);
      this.lastQuotaAt.set(provider.id, now);
      return this.probeQuota(provider, config, quotaConfig);
    });
  }

  private async probeQuota(
    provider: ProviderRuntime,
    providerConfig: OpenAIProviderConfig,
    quotaConfig: NonNullable<OpenAIProviderConfig['quota']>,
  ): Promise<boolean> {
    const started = performance.now();
    const key = provider.keys.attemptOrder()[0];
    if (!key || key.key === null) {
      this.quota.set(provider.id, {
        checkedAt: this.now(),
        error: '无可用密钥',
      });
      return false;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), quotaConfig.timeoutMs);
    try {
      const response = await fetch(quotaConfig.url, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          ...quotaAuthHeader(providerConfig, key.key),
          ...quotaConfig.headers,
        },
        signal: controller.signal,
      });
      const text = await response.text();
      let json: unknown = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }
      const latencyMs = Math.round(performance.now() - started);
      if (!response.ok) {
        const retryAfter = response.headers.get('retry-after');
        const resetAt = retryAfter
          ? this.now() + Math.max(0, Number(retryAfter) || 0) * 1000
          : undefined;
        const throttled = response.status === 402 || response.status === 429;
        this.quota.set(provider.id, {
          checkedAt: this.now(),
          latencyMs,
          httpStatus: response.status,
          remainingPercent: throttled ? 0 : undefined,
          resetAt,
          error: text.slice(0, 300) || `HTTP ${response.status}`,
        });
        return throttled;
      }
      const windows = quotaConfig.windows.map((window) => this.readQuotaWindow(json, window));
      if (windows.length > 0) {
        const tightest = windows.reduce<QuotaWindowSnapshot | undefined>((acc, window) => {
          if (window.remainingPercent === undefined) return acc;
          if (!acc || window.remainingPercent < (acc.remainingPercent ?? 101)) return window;
          return acc;
        }, undefined);
        const remainingPercent = tightest?.remainingPercent;
        const resetAt =
          remainingPercent === 0
            ? tightest?.resetAt ?? this.now() + quotaConfig.intervalMs
            : tightest?.resetAt;
        this.quota.set(provider.id, {
          checkedAt: this.now(),
          latencyMs,
          httpStatus: response.status,
          remainingPercent,
          resetAt,
          status: tightest?.status,
          windows,
        });
        return false;
      }
      const remainingRaw = quotaConfig.remainingPath
        ? getPath(json, quotaConfig.remainingPath)
        : firstDefined(json, [
            'remaining_percent',
            'remainingPercent',
            'data.remaining_percent',
            'data.remainingPercent',
            'data.remaining',
            'remaining',
            'balance',
          ]);
      const resetRaw = quotaConfig.resetAtPath
        ? getPath(json, quotaConfig.resetAtPath)
        : firstDefined(json, [
            'reset_at',
            'resetAt',
            'resets_at',
            'data.reset_at',
            'data.resetAt',
            'data.resets_at',
          ]);
      const statusRaw = quotaConfig.statusPath
        ? getPath(json, quotaConfig.statusPath)
        : firstDefined(json, ['status', 'data.status']);
      const remainingPercent = normalizePercent(remainingRaw);
      const resetAt = normalizeTimestamp(resetRaw);
      this.quota.set(provider.id, {
        checkedAt: this.now(),
        latencyMs,
        httpStatus: response.status,
        remainingPercent,
        resetAt:
          remainingPercent === 0 && resetAt === undefined
            ? this.now() + quotaConfig.intervalMs
            : resetAt,
        status: normalizeStatus(statusRaw),
      });
      return false;
    } catch (error) {
      this.quota.set(provider.id, {
        checkedAt: this.now(),
        latencyMs: Math.round(performance.now() - started),
        error: (error as Error).message,
      });
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 读一个额度窗口：上游给「已用」百分比时换算成剩余，
   * 保证 isExhausted / 面板口径始终是「剩多少」。
   */
  private readQuotaWindow(json: unknown, window: QuotaWindowConfig): QuotaWindowSnapshot {
    const usedRaw = window.usedPercentPath ? getPath(json, window.usedPercentPath) : undefined;
    const usedPercent = normalizePercent(usedRaw);
    const remainingRaw =
      usedPercent !== undefined
        ? 100 - usedPercent
        : window.remainingPercentPath
          ? getPath(json, window.remainingPercentPath)
          : undefined;
    return {
      key: window.key,
      label: window.label,
      remainingPercent: normalizePercent(remainingRaw),
      resetAt: window.resetAtPath ? normalizeTimestamp(getPath(json, window.resetAtPath)) : undefined,
      status: window.statusPath ? normalizeStatus(getPath(json, window.statusPath)) : undefined,
    };
  }

  async runKeepaliveAll(force = false): Promise<void> {
    if (!this.registry) return;
    const now = this.now();
    await Promise.all(
      this.registry.providers.map(async (provider) => {
        if (provider.config.type !== 'openai-compatible') return;
        const config = provider.config as OpenAIProviderConfig;
        const keepaliveConfig = config.keepalive;
        if (!keepaliveConfig?.enabled) return;
        const last = this.lastKeepaliveAt.get(provider.id) ?? 0;
        if (!force && now - last < keepaliveConfig.intervalMs) return;
        if (this.isExhausted(provider.id)) return;
        this.lastKeepaliveAt.set(provider.id, now);
        await this.runKeepalive(provider, config, keepaliveConfig);
      }),
    );
  }

  private async runKeepalive(
    provider: ProviderRuntime,
    providerConfig: OpenAIProviderConfig,
    keepaliveConfig: NonNullable<OpenAIProviderConfig['keepalive']>,
  ): Promise<void> {
    const key = provider.keys.attemptOrder()[0];
    if (!key || key.key === null) return;
    const model =
      provider.models.find(
        (item) => item.id === keepaliveConfig.model || item.upstream === keepaliveConfig.model,
      ) ?? provider.models[0];
    if (!model) return;
    const started = performance.now();
    provider.keys.markAttempt(key);
    const request: CanonicalRequest = {
      model: model.id,
      messages: [
        {
          role: 'user',
          parts: [{ type: 'text', text: keepaliveConfig.prompt }],
        },
      ],
      stream: false,
      maxTokens: keepaliveConfig.maxTokens,
    };
    try {
      await provider.adapter.chat(request, model, {
        key: key.key,
        signal: AbortSignal.timeout(Math.min(providerConfig.timeouts.ttfbMs, 60000)),
      });
      provider.keys.markSuccess(key);
      this.keepalive.set(provider.id, {
        lastAt: this.now(),
        ok: true,
        latencyMs: Math.round(performance.now() - started),
      });
    } catch (error) {
      const upErr =
        error instanceof UpstreamError
          ? error
          : new UpstreamError((error as Error).message, { category: 'server' });
      provider.keys.markFailure(
        key,
        upErr.category,
        this.config?.routing.cooldowns ?? {
          authMs: 600000,
          rateLimitMs: 60000,
          paymentMs: 1800000,
          serverMs: 15000,
          networkMs: 10000,
          emptyStreamMs: 5000,
          maxMs: 1800000,
        },
        upErr.retryAfterMs,
      );
      this.keepalive.set(provider.id, {
        lastAt: this.now(),
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        error: upErr.message,
      });
      log.warn(`保活失败 ${provider.id}: ${upErr.message}`);
    }
  }
}
