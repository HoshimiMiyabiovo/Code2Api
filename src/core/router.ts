import type {
  CanonicalRequest,
  CanonicalResponse,
  CapabilityRequirement,
  StreamEvent,
} from '../canonical.js';
import { estimateRequestTokens } from '../canonical.js';
import type {
  CooldownConfig,
  ModelConfig,
  ModelPricing,
  ProviderConfig,
  RetryCategory,
  RetryPolicyConfig,
  StreamContinuationConfig,
} from '../config.js';
import { ClientAbortError, GatewayError, UpstreamError, isAbortError, type FailureCategory } from '../errors.js';
import { log } from '../logger.js';
import type { ModelEntry, ProviderRuntime, Registry } from '../providers/registry.js';
import type { KeyRuntime } from './keys.js';
import { isModelBlacklisted, resolveModelAlias } from './model-rules.js';
import type { PrivacyGuard } from './privacy.js';

interface Candidate {
  provider: ProviderRuntime;
  model: ModelConfig;
  key: KeyRuntime;
}

function satisfiesCapabilities(
  model: ModelConfig,
  requires: CapabilityRequirement,
): boolean {
  if (requires.tools && !model.capabilities.tools) return false;
  if (requires.vision && !model.capabilities.vision) return false;
  if (requires.reasoning && !model.capabilities.reasoning) return false;
  return true;
}

function describeRequirements(requires: CapabilityRequirement): string {
  const parts: string[] = [];
  if (requires.tools) parts.push('tools');
  if (requires.vision) parts.push('vision');
  if (requires.reasoning) parts.push('reasoning');
  return parts.join('、') || '无';
}

function jitteredBackoff(policy: RetryPolicyConfig, retry: number): number {
  const exponential = Math.min(
    policy.initialDelayMs * 2 ** Math.min(retry - 1, 10),
    policy.maxDelayMs,
  );
  const jitter = 1 - policy.jitterRatio + 2 * policy.jitterRatio * Math.random();
  return Math.min(exponential * jitter, policy.maxDelayMs);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new ClientAbortError());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      reject(new ClientAbortError());
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function coolingExhausted(
  error: GatewayError,
  attempts: number,
  retries: number,
  waitedMs: number,
  elapsedMs: number,
): GatewayError {
  const detail =
    attempts > 0 || retries > 0
      ? `（已重试等待 ${retries} 轮共 ${Math.round(waitedMs)}ms，总耗时 ${(elapsedMs / 1000).toFixed(1)}s，本轮上游尝试 ${attempts} 次）`
      : '（渠道冷却剩余时长超出单请求等待预算，本轮未尝试上游）';
  return new GatewayError(`${error.message}${detail}`, {
    status: error.status,
    type: error.type,
    code: error.code,
    retryAfterMs: error.retryAfterMs,
    retryAfterSeconds: error.retryAfterSeconds,
    attempts,
  });
}

export interface NonStreamOutcome {
  response: CanonicalResponse;
  providerId: string;
  keyLabel: string;
  upstreamModel: string;
  pricing?: ModelPricing;
  attempts: number;
  latencyMs: number;
}

export interface StreamOutcome {
  first: StreamEvent;
  events: AsyncGenerator<StreamEvent, void, void>;
  providerId: string;
  providerType: ProviderConfig['type'];
  keyLabel: string;
  upstreamModel: string;
  pricing?: ModelPricing;
  attempts: number;
  ttfbMs: number;
}

interface ContinuationTracker {
  /** 已经发给客户端的正文（去重比对基准）。 */
  text: string;
  sawToolCall: boolean;
  sawFinish: boolean;
  attempts: number;
}

const CONTINUATION_TOOL_ID = 'call_code2api_continue';
const CONTINUATION_TOOL_NAME = '__code2api_continue';

/**
 * 续写流可能把已输出内容重说一遍（甚至从中间某点开始）。
 * 只裁掉与已知文本确实重合的部分；完全新内容原样放出。
 */
function stripKnownPrefix(delta: string, known: string, window: number): string {
  if (!known || !delta) return delta;
  if (known.startsWith(delta)) return '';
  if (delta.startsWith(known)) return delta.slice(known.length);
  const max = Math.min(known.length, delta.length, Math.max(0, window));
  for (let n = max; n > 0; n -= 1) {
    if (delta.startsWith(known.slice(known.length - n))) return delta.slice(n);
  }
  return delta;
}

/**
 * 续写请求：把已输出正文装进一次内部工具调用，再补一个空工具结果。
 * 模型看到「自己刚调用了携带这些文字的工具」，会从断点继续；
 * 同时屏蔽调用方工具，避免续写时又发起新的工具调用。
 */
function buildContinuationRequest(
  request: CanonicalRequest,
  emittedText: string,
): CanonicalRequest {
  return {
    ...request,
    messages: [
      ...request.messages,
      {
        role: 'assistant',
        parts: [
          {
            type: 'tool_call',
            id: CONTINUATION_TOOL_ID,
            name: CONTINUATION_TOOL_NAME,
            argumentsJson: JSON.stringify({ text: emittedText }),
          },
        ],
      },
      {
        role: 'tool',
        parts: [
          { type: 'tool_result', toolCallId: CONTINUATION_TOOL_ID, content: [] },
        ],
      },
    ],
    tools: undefined,
    toolChoice: undefined,
  };
}

export interface AttemptFailureInfo {
  providerId: string;
  keyLabel: string;
  category: FailureCategory;
  status?: number;
  message: string;
}

export interface ProviderAvailability {
  isExhausted(providerId: string): boolean;
  retryAfterSeconds(providerId: string): number | undefined;
}

function statusFor(error: UpstreamError): number {
  switch (error.category) {
    case 'bad_request':
      return 400;
    case 'model_not_found':
      return 404;
    case 'rate_limit':
      return 429;
    case 'payment':
      return 402;
    case 'timeout':
      return 504;
    case 'busy':
      return 409;
    default:
      return 502;
  }
}

function typeFor(status: number): string {
  if (status === 400 || status === 404) return 'invalid_request_error';
  if (status === 409) return 'session_busy';
  if (status === 429) return 'rate_limit_error';
  if (status === 402) return 'insufficient_quota';
  return 'upstream_error';
}

export class Router {
  constructor(
    private readonly registry: Registry,
    private readonly maxAttempts: number,
    private readonly cooldowns: CooldownConfig,
    private readonly retryPolicy: RetryPolicyConfig,
    private readonly onAttemptFailure?: (info: AttemptFailureInfo) => void,
    private readonly modelAliases: Record<string, string> = {},
    private readonly modelBlacklist: string[] = [],
    private readonly availability?: ProviderAvailability,
    private readonly privacy?: PrivacyGuard,
  ) {}

  private resolveRequestedModel(modelId: string): string {
    const resolved = resolveModelAlias(modelId, this.modelAliases);
    if (
      isModelBlacklisted(modelId, this.modelBlacklist) ||
      isModelBlacklisted(resolved, this.modelBlacklist)
    ) {
      throw new GatewayError(`模型 ${modelId} 已被黑名单拦截`, {
        status: 400,
        type: 'invalid_request_error',
        code: 'model_blocked',
      });
    }
    return resolved;
  }

  private buildCandidates(
    modelId: string,
    requires?: CapabilityRequirement,
    estimatedTokens?: number,
    filter?: (entry: ModelEntry) => boolean,
  ): Candidate[] {
    const allEntries: ModelEntry[] = this.registry.candidates(modelId);
    const enabledEntries = allEntries.filter((entry) => entry.provider.enabled);
    if (enabledEntries.length === 0) {
      if (allEntries.length > 0) {
        throw new GatewayError(`模型 ${modelId} 的渠道均已禁用`, {
          status: 503,
          type: 'no_available_channel',
          code: 'model_unavailable',
        });
      }
      throw new GatewayError(`未知模型: ${modelId}`, {
        status: 404,
        type: 'invalid_request_error',
        code: 'model_not_found',
      });
    }

    const entries = this.availability
      ? enabledEntries.filter(
          (entry) => !this.availability?.isExhausted(entry.provider.id),
        )
      : enabledEntries;
    if (entries.length === 0) {
      const retryAfter = enabledEntries
        .map((entry) => this.availability?.retryAfterSeconds(entry.provider.id))
        .filter((value): value is number => typeof value === 'number');
      throw new GatewayError(`模型 ${modelId} 的渠道额度均已耗尽`, {
        status: 429,
        type: 'rate_limit_error',
        code: 'quota_exhausted',
        retryAfterSeconds:
          retryAfter.length > 0 ? Math.min(...retryAfter) : undefined,
      });
    }

    const scoped = filter ? entries.filter((entry) => filter(entry)) : entries;
    if (filter && scoped.length === 0) {
      throw new GatewayError(`模型 ${modelId} 没有可续写的渠道`, {
        status: 503,
        type: 'no_available_channel',
        code: 'model_unavailable',
      });
    }

    const capable =
      requires && (requires.tools || requires.vision || requires.reasoning)
        ? scoped.filter((entry) => satisfiesCapabilities(entry.model, requires))
        : scoped;
    if (capable.length === 0) {
      throw new GatewayError(
        `模型 ${modelId} 没有支持所需能力（${describeRequirements(requires ?? {})}）的渠道`,
        {
          status: 400,
          type: 'invalid_request_error',
          code: 'capability_mismatch',
        },
      );
    }

    const contextCapable =
      estimatedTokens !== undefined && estimatedTokens > 0
        ? capable.filter(
            (entry) =>
              !entry.model.contextWindow || estimatedTokens <= entry.model.contextWindow,
          )
        : capable;
    if (contextCapable.length === 0) {
      const smallest = capable
        .map((entry) => entry.model.contextWindow)
        .filter((window): window is number => typeof window === 'number')
        .sort((a, b) => a - b)[0];
      // 消息里带英文标准措辞：DSH 等客户端按文案识别上下文溢出（isContextWindowExceededError），
      // 识别后自动压缩历史并重试；纯中文文案不会被识别。
      throw new GatewayError(
        `Request is too large for this model's context window: estimated ${estimatedTokens} tokens, ` +
          `model ${modelId} context window ${smallest ?? 'unknown'}. ` +
          `请求约 ${estimatedTokens} tokens，超出模型 ${modelId} 的上下文窗口${smallest ? `（最小 ${smallest}）` : ''}`,
        {
          status: 400,
          type: 'invalid_request_error',
          code: 'context_window_exceeded',
        },
      );
    }

    const candidates: Candidate[] = [];
    let earliest: number | null = null;
    for (const entry of contextCapable) {
      const keys = entry.provider.keys.attemptOrder();
      if (keys.length === 0) {
        const cooldown = entry.provider.keys.earliestCooldown();
        if (cooldown !== null && (earliest === null || cooldown < earliest)) {
          earliest = cooldown;
        }
        continue;
      }
      for (const key of keys) {
        candidates.push({ provider: entry.provider, model: entry.model, key });
      }
    }

    if (candidates.length === 0) {
      throw new GatewayError(`模型 ${modelId} 当前无可用渠道`, {
        status: 503,
        type: 'no_available_channel',
        code: 'channels_cooling',
        retryAfterMs:
          earliest !== null ? Math.max(0, earliest - Date.now()) : undefined,
        retryAfterSeconds:
          earliest !== null
            ? Math.max(1, Math.ceil((earliest - Date.now()) / 1000))
            : undefined,
      });
    }
    return candidates.slice(0, this.maxAttempts);
  }

  private toGatewayError(
    error: UpstreamError,
    candidate: Candidate,
    attempts: number,
  ): GatewayError {
    const status = statusFor(error);
    const keyPart =
      candidate.key.label === 'no-auth' ? '' : ` / ${candidate.key.label}`;
    return new GatewayError(`${error.message}（渠道 ${candidate.provider.id}${keyPart}）`, {
      status,
      type: typeFor(status),
      code: error.category,
      retryAfterSeconds:
        error.retryAfterMs !== undefined
          ? Math.max(1, Math.ceil(error.retryAfterMs / 1000))
          : undefined,
      providerId: candidate.provider.id,
      keyLabel: candidate.key.label,
      attempts,
    });
  }

  private handleFailure(
    candidate: Candidate,
    error: unknown,
    signal: AbortSignal,
    attempts: number,
  ): UpstreamError {
    if (
      isAbortError(error) ||
      signal.aborted ||
      (error instanceof UpstreamError && error.category === 'cancelled')
    ) {
      throw new ClientAbortError();
    }
    const upErr =
      error instanceof UpstreamError
        ? error
        : new UpstreamError((error as Error)?.message ?? 'unknown upstream error', {
            category: 'server',
          });
    candidate.provider.keys.markFailure(
      candidate.key,
      upErr.category,
      this.cooldowns,
      upErr.retryAfterMs,
    );
    log.warn(
      `上游失败 ${candidate.provider.id}/${candidate.key.label} [${upErr.category}]: ${upErr.message}`,
    );
    try {
      this.onAttemptFailure?.({
        providerId: candidate.provider.id,
        keyLabel: candidate.key.label,
        category: upErr.category,
        status: upErr.status,
        message: upErr.message,
      });
    } catch (error) {
      log.error(`记录上游失败尝试出错: ${(error as Error).message}`);
    }
    if (!upErr.retryable) {
      throw this.toGatewayError(upErr, candidate, attempts);
    }
    return upErr;
  }

  private exhausted(
    last: { candidate: Candidate; error: UpstreamError } | null,
    attempts: number,
    elapsedMs?: number,
  ): GatewayError {
    if (!last) {
      return new GatewayError('没有可用的上游尝试', { status: 502, attempts });
    }
    const status = statusFor(last.error);
    const elapsedPart =
      elapsedMs !== undefined ? `，总耗时 ${(elapsedMs / 1000).toFixed(1)}s` : '';
    return new GatewayError(
      `所有渠道均失败（尝试 ${attempts} 次${elapsedPart}）: ${last.error.message}`,
      {
        status,
        type: typeFor(status),
        code: last.error.category,
        retryAfterSeconds:
          last.error.retryAfterMs !== undefined
            ? Math.max(1, Math.ceil(last.error.retryAfterMs / 1000))
            : undefined,
        providerId: last.candidate.provider.id,
        keyLabel: last.candidate.key.label,
        attempts,
      },
    );
  }

  private maxTotalAttempts(): number {
    return (
      this.maxAttempts +
      (this.retryPolicy.enabled ? this.retryPolicy.maxRetries : 0)
    );
  }

  private remainingWait(startedAt: number): number {
    return Math.max(0, this.retryPolicy.maxTotalWaitMs - (Date.now() - startedAt));
  }

  private canRetryFailure(
    error: UpstreamError,
    retries: number,
    attempts: number,
    startedAt: number,
  ): boolean {
    const policy = this.retryPolicy;
    if (!policy.enabled) return false;
    if (retries >= policy.maxRetries) return false;
    if (!policy.retryOn.includes(error.category as RetryCategory)) return false;
    if (attempts >= this.maxTotalAttempts()) return false;
    // 预算按墙钟计时（含上游尝试本身的耗时）：上游单次尝试动辄几十秒时，
    // 只累计“睡眠等待”会让一个请求被放大到数分钟才报错。
    return Date.now() - startedAt < policy.maxTotalWaitMs;
  }

  private failureDelay(
    error: UpstreamError,
    candidates: Candidate[],
    retries: number,
    startedAt: number,
  ): number | null {
    const policy = this.retryPolicy;
    let providerDelay =
      policy.respectRetryAfter &&
      error.retryAfterMs !== undefined &&
      error.retryAfterMs > 0
        ? error.retryAfterMs
        : 0;
    if (error.category === 'rate_limit') {
      const now = Date.now();
      const cooldowns = candidates
        .map((candidate) => candidate.provider.keys.earliestCooldown(now))
        .filter((value): value is number => typeof value === 'number')
        .map((until) => until - now);
      if (cooldowns.length > 0) {
        providerDelay = Math.max(providerDelay, Math.min(...cooldowns));
      }
    }
    const delay = Math.max(jitteredBackoff(policy, retries + 1), providerDelay);
    if (delay > this.remainingWait(startedAt)) return null;
    return Math.max(1, Math.round(delay));
  }

  private coolingDelay(
    error: GatewayError,
    retries: number,
    startedAt: number,
  ): number | null {
    const policy = this.retryPolicy;
    if (!policy.enabled || retries >= policy.maxRetries) return null;
    const coolingMs =
      error.retryAfterMs ??
      (error.retryAfterSeconds !== undefined
        ? error.retryAfterSeconds * 1000
        : undefined);
    if (coolingMs === undefined) return null;
    const delay = Math.max(
      jitteredBackoff(policy, retries + 1),
      coolingMs + 100,
    );
    if (delay > this.remainingWait(startedAt)) return null;
    return Math.max(1, Math.round(delay));
  }

  private retryLog(modelId: string, delay: number, retries: number, waitedMs: number, reason: string): void {
    const limit = this.retryPolicy.maxRetries;
    log.warn(
      `模型 ${modelId} ${reason}，${delay}ms 后重试（第 ${retries + 1}/${limit} 次，已等待 ${waitedMs}ms）`,
    );
  }

  private async runAttempts<T>(
    modelId: string,
    requires: CapabilityRequirement | undefined,
    estimatedTokens: number,
    signal: AbortSignal,
    attempt: (candidate: Candidate, attempts: number) => Promise<T>,
    filter?: (entry: ModelEntry) => boolean,
  ): Promise<{ result: T; attempts: number }> {
    let last: { candidate: Candidate; error: UpstreamError } | null = null;
    let attempts = 0;
    let retries = 0;
    let waitedMs = 0;
    const startedAt = Date.now();

    for (;;) {
      let candidates: Candidate[];
      try {
        candidates = this.buildCandidates(modelId, requires, estimatedTokens, filter);
      } catch (error) {
        if (error instanceof GatewayError && error.code === 'channels_cooling') {
          const delay = this.coolingDelay(error, retries, startedAt);
          if (delay !== null) {
            this.retryLog(modelId, delay, retries, waitedMs, '渠道冷却中');
            await sleep(delay, signal);
            retries += 1;
            waitedMs += delay;
            continue;
          }
          throw coolingExhausted(error, attempts, retries, waitedMs, Date.now() - startedAt);
        }
        throw error;
      }

      for (const candidate of candidates) {
        if (signal.aborted) throw new ClientAbortError();
        if (attempts >= this.maxTotalAttempts()) {
          throw this.exhausted(last, attempts);
        }
        attempts += 1;
        candidate.provider.keys.markAttempt(candidate.key);
        try {
          const result = await attempt(candidate, attempts);
          candidate.provider.keys.markSuccess(candidate.key);
          return { result, attempts };
        } catch (error) {
          last = {
            candidate,
            error: this.handleFailure(candidate, error, signal, attempts),
          };
        }
      }

      if (!last) {
        throw new GatewayError('没有可用的上游尝试', { status: 502, attempts });
      }
      if (!this.canRetryFailure(last.error, retries, attempts, startedAt)) {
        throw this.exhausted(last, attempts, Date.now() - startedAt);
      }
      const delay = this.failureDelay(last.error, candidates, retries, startedAt);
      if (delay === null) {
        throw this.exhausted(last, attempts, Date.now() - startedAt);
      }
      this.retryLog(
        modelId,
        delay,
        retries,
        waitedMs,
        `上游 ${last.error.category}`,
      );
      await sleep(delay, signal);
      retries += 1;
      waitedMs += delay;
    }
  }

  async complete(
    request: CanonicalRequest,
    signal: AbortSignal,
  ): Promise<NonStreamOutcome> {
    const modelId = this.resolveRequestedModel(request.model);
    const estimatedTokens =
      estimateRequestTokens(request) + (request.maxTokens ?? 0);
    const { result } = await this.runAttempts(
      modelId,
      request.requires,
      estimatedTokens,
      signal,
      async (candidate, attempts) => {
        const started = performance.now();
        const outbound = this.privacy
          ? this.privacy.prepareRequest(request, candidate.provider.id, candidate.provider.type).request
          : request;
        const raw = await candidate.provider.adapter.chat(
          outbound,
          candidate.model,
          { key: candidate.key.key, signal },
        );
        const response = this.privacy
          ? this.privacy.restoreResponse(raw, candidate.provider.id)
          : raw;
        return {
          response,
          providerId: candidate.provider.id,
          keyLabel: candidate.key.label,
          upstreamModel: candidate.model.upstream,
          pricing: candidate.model.pricing,
          attempts,
          latencyMs: Math.round(performance.now() - started),
        };
      },
    );
    return result;
  }

  private async openStreamAttempt(
    request: CanonicalRequest,
    signal: AbortSignal,
    filter?: (entry: ModelEntry) => boolean,
  ): Promise<StreamOutcome> {
    const modelId = this.resolveRequestedModel(request.model);
    const estimatedTokens =
      estimateRequestTokens(request) + (request.maxTokens ?? 0);
    const { result } = await this.runAttempts(
      modelId,
      request.requires,
      estimatedTokens,
      signal,
      async (candidate, attempts) => {
        const started = performance.now();
        let iterator: AsyncGenerator<StreamEvent, void, void> | null = null;
        try {
          const outbound = this.privacy
            ? this.privacy.prepareRequest(request, candidate.provider.id, candidate.provider.type).request
            : request;
          iterator = candidate.provider.adapter.chatStream(outbound, candidate.model, {
            key: candidate.key.key,
            signal,
          });
          const firstResult = await iterator.next();
          if (firstResult.done) {
            throw new UpstreamError('上游在首包前结束', {
              category: 'empty_stream',
              retryable: true,
            });
          }
          const first = firstResult.value;
          const ttfbMs = Math.round(performance.now() - started);
          const committed = iterator;
          const rawEvents = (async function* () {
            yield first;
            yield* committed;
          })();
          const events = this.privacy
            ? this.privacy.restoreEvents(rawEvents, candidate.provider.id)
            : rawEvents;
          return {
            first,
            events,
            providerId: candidate.provider.id,
            providerType: candidate.provider.type,
            keyLabel: candidate.key.label,
            upstreamModel: candidate.model.upstream,
            pricing: candidate.model.pricing,
            attempts,
            ttfbMs,
          };
        } catch (error) {
          if (iterator) {
            try {
              await iterator.return(undefined);
            } catch {
              // ignore cleanup errors
            }
          }
          throw error;
        }
      },
      filter,
    );
    return result;
  }

  async openStream(
    request: CanonicalRequest,
    signal: AbortSignal,
  ): Promise<StreamOutcome> {
    const outcome = await this.openStreamAttempt(request, signal);
    const cfg = this.retryPolicy.streamContinuation;
    if (!cfg?.enabled || cfg.maxContinuations <= 0) return outcome;
    // CLI 桥接渠道只吃 user/system 文本，工具调用式续写无法还原上下文。
    if (outcome.providerType !== 'openai-compatible') return outcome;
    const initial = outcome.events;
    outcome.events = this.withContinuation(request, outcome, initial, signal, cfg);
    return outcome;
  }

  private continuableError(
    error: unknown,
    tracker: ContinuationTracker,
    cfg: StreamContinuationConfig,
    signal: AbortSignal,
  ): UpstreamError | null {
    if (signal.aborted || isAbortError(error)) return null;
    if (!(error instanceof UpstreamError)) return null;
    if (
      error.category === 'cancelled' ||
      error.category === 'bad_request' ||
      error.category === 'auth' ||
      error.category === 'model_not_found' ||
      error.category === 'payment'
    ) {
      return null;
    }
    if (tracker.sawFinish || tracker.sawToolCall) return null;
    // 没有任何正文时续写会从零重来，交给普通错误路径。
    if (tracker.text.length === 0) return null;
    if (tracker.attempts >= cfg.maxContinuations) return null;
    return error;
  }

  private async *withContinuation(
    request: CanonicalRequest,
    outcome: StreamOutcome,
    initial: AsyncGenerator<StreamEvent, void, void>,
    signal: AbortSignal,
    cfg: StreamContinuationConfig,
  ): AsyncGenerator<StreamEvent, void, void> {
    const tracker: ContinuationTracker = {
      text: '',
      sawToolCall: false,
      sawFinish: false,
      attempts: 0,
    };
    let source = initial;
    let continuation = false;

    for (;;) {
      try {
        for await (let event of source) {
          if (event.type === 'text_delta') {
            const text = continuation
              ? stripKnownPrefix(event.text, tracker.text, cfg.overlapWindow)
              : event.text;
            if (!text) continue;
            tracker.text += text;
            if (text !== event.text) event = { type: 'text_delta', text };
            yield event;
            continue;
          }
          if (event.type === 'tool_call_delta') {
            tracker.sawToolCall = true;
            // 续写请求已屏蔽调用方工具，续写流里的工具增量一律丢弃。
            if (continuation) continue;
            yield event;
            continue;
          }
          if (event.type === 'finish') tracker.sawFinish = true;
          yield event;
        }
        return;
      } catch (error) {
        // 已经收到终止帧，后面的关闭/清理错误不应再污染客户端。
        if (tracker.sawFinish) return;
        const upErr = this.continuableError(error, tracker, cfg, signal);
        if (!upErr) throw error;
        const contRequest = buildContinuationRequest(request, tracker.text);
        tracker.attempts += 1;
        log.warn(
          `模型 ${request.model} 流式中断（${upErr.category}），尝试续写 ` +
            `${tracker.attempts}/${cfg.maxContinuations}`,
        );
        let next: StreamOutcome;
        try {
          next = await this.openStreamAttempt(
            contRequest,
            signal,
            (entry) => entry.provider.type === 'openai-compatible',
          );
        } catch (contError) {
          log.warn(`续写失败：${(contError as Error).message}`);
          throw error;
        }
        outcome.attempts += next.attempts;
        outcome.providerId = next.providerId;
        outcome.providerType = next.providerType;
        outcome.keyLabel = next.keyLabel;
        outcome.upstreamModel = next.upstreamModel;
        outcome.pricing = next.pricing;
        source = next.events;
        continuation = true;
      }
    }
  }
}
