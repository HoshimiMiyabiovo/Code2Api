import { copyFileSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import YAML from 'yaml';
import { z } from 'zod';
import {
  RETRY_CATEGORIES,
  parseConfig,
  type KeyConfig,
  type ModelConfig,
  type ModelPricing,
  type ProviderConfig,
  type QuotaConfig,
  type QoderProviderConfig,
  type ResolvedConfig,
  type Timeouts,
  type ZcodeProviderConfig,
} from '../config.js';
import { GatewayError } from '../errors.js';
import { encryptSecret, isSecretEncryptionAvailable } from './secrets.js';

const DEFAULT_TIMEOUTS: Timeouts = {
  connectMs: 30000,
  ttfbMs: 60000,
  idleMs: 120000,
  totalMs: 600000,
};

const envNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, '环境变量名不合法');

const keyLabelSchema = z.string().trim().min(1, '密钥 label 不能为空').max(64);

const modelInputSchema = z.object({
  id: z.string().trim().min(1, '模型 id 不能为空').max(128),
  upstream: z.string().trim().min(1).max(128).optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  capabilities: z
    .object({
      tools: z.boolean().default(true),
      vision: z.boolean().default(false),
      reasoning: z.boolean().default(false),
    })
    .default({}),
  pricing: z
    .object({
      inputPerMtok: z.number().nonnegative().optional(),
      outputPerMtok: z.number().nonnegative().optional(),
      cacheReadPerMtok: z.number().nonnegative().optional(),
      cacheWritePerMtok: z.number().nonnegative().optional(),
    })
    .optional(),
  reasoningEffort: z.string().trim().min(1).max(32).optional(),
  source: z.enum(['config', 'upstream']).optional(),
});

const keyInputSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('keep'), label: keyLabelSchema }),
  z.object({ action: z.literal('remove'), label: keyLabelSchema }),
  z.object({ action: z.literal('set_env'), label: keyLabelSchema, keyEnv: envNameSchema }),
  z.object({
    action: z.literal('set_key'),
    label: keyLabelSchema,
    key: z.string().trim().min(1, '密钥不能为空').max(4096),
  }),
  z.object({
    action: z.literal('new'),
    label: keyLabelSchema,
    mode: z.enum(['env', 'key']),
    keyEnv: envNameSchema.optional(),
    key: z.string().trim().min(1).max(4096).optional(),
  }),
]);

const channelInputSchema = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9._-]+$/, '渠道 id 仅支持字母、数字、. _ -'),
  type: z.enum(['openai-compatible', 'mock', 'opencode', 'zcode', 'qoder']),
  priority: z.number().int().default(100),
  enabled: z.boolean().default(true),
  baseUrl: z.string().trim().url('base_url 必须是完整 URL').max(2048).optional(),
  authHeader: z.enum(['bearer', 'x-api-key']).default('bearer'),
  tokenLimitField: z.enum(['max_tokens', 'max_completion_tokens']).default('max_tokens'),
  sendStreamOptions: z.boolean().default(true),
  syncModels: z.boolean().default(true),
  freeOnly: z.boolean().optional(),
  modelsUrl: z
    .string()
    .trim()
    .max(2048)
    .optional()
    .refine(
      (value) => !value || /^https?:\/\/\S+$/.test(value),
      'models_url 必须是 http(s) 完整 URL',
    ),
  userAgent: z
    .string()
    .trim()
    .max(256)
    .regex(/^[\x20-\x7e]*$/, 'User-Agent 仅支持可见 ASCII')
    .optional(),
  sessionHeader: z
    .string()
    .trim()
    .max(64)
    .regex(/^[A-Za-z0-9-]*$/, '会话头名称仅支持字母、数字和连字符')
    .optional(),
  defaultReasoningEffort: z.string().trim().min(1).max(32).optional(),
  reasoningField: z.string().trim().max(128).optional(),
  reasoningOffField: z.string().trim().max(128).optional(),
  reasoningBudgetField: z.string().trim().min(1).max(128).optional(),
  command: z.string().trim().min(1).max(1024).optional(),
  args: z.array(z.string().trim().min(1).max(2048)).max(32).optional(),
  env: z
    .record(z.string().trim().min(1).max(4096))
    .refine(
      (value) => Object.keys(value).every((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)),
      '环境变量名仅支持字母、数字与下划线，且不能以数字开头',
    )
    .optional(),
  flavor: z.enum(['opencode', 'kilo', 'codearts']).optional(),
  codeartsDataDir: z.string().trim().min(1).max(1024).optional(),
  modelFilter: z.array(z.string().trim().min(1).max(256)).max(64).optional(),
  modelPrefixes: z
    .record(z.string())
    .optional()
    .refine(
      (value) =>
        !value ||
        Object.entries(value).every(
          ([pattern, prefix]) =>
            pattern.trim().length > 0 &&
            pattern.length <= 128 &&
            !/\s/.test(pattern) &&
            prefix.trim().length > 0 &&
            prefix.length <= 64 &&
            !/\s/.test(prefix),
        ),
      'model_prefixes 需为 glob → 前缀 的映射，键值均不能含空白',
    ),
  mode: z
    .union([
      z.enum(['plan', 'build', 'edit', 'yolo', 'guarded']),
      z.enum(['default', 'accept_edits', 'dont_ask', 'plan', 'bypass_permissions', 'auto']),
    ])
    .optional(),
  workspace: z.string().trim().min(1).max(1024).optional(),
  workspaceRoots: z.array(z.string().trim().min(1).max(1024)).max(32).optional(),
  agent: z.string().trim().min(1).max(128).optional(),
  permissionMode: z.enum(['ask', 'allow', 'deny']).default('ask'),
  autoModels: z.boolean().default(true),
  maxWorkers: z.number().int().min(1).max(8).optional(),
  maxConcurrentSessions: z.number().int().min(1).max(64).optional(),
  idleTtlMs: z.number().int().positive().optional(),
  memoryBudgetMb: z.number().int().min(0).optional(),
  firstByteTimeoutMs: z.number().int().min(0).max(86400000).optional(),
  streamHeartbeatMs: z.number().int().min(0).max(3600000).optional(),
  eventDebugFrames: z.number().int().min(0).max(1000).optional(),
  quota: z
    .object({
      enabled: z.boolean().default(true),
      url: z.string().trim().url('额度接口必须是完整 URL').max(2048),
      intervalMs: z.number().int().min(1000).max(86400000).default(60000),
      timeoutMs: z.number().int().min(100).max(600000).default(10000),
      windows: z
        .array(
          z
            .object({
              key: z.string().trim().min(1).max(32),
              label: z.string().trim().min(1).max(32).optional(),
              usedPercentPath: z.string().trim().min(1).max(256).optional(),
              remainingPercentPath: z.string().trim().min(1).max(256).optional(),
              resetAtPath: z.string().trim().min(1).max(256).optional(),
              statusPath: z.string().trim().min(1).max(256).optional(),
            })
            .refine(
              (window) => Boolean(window.usedPercentPath || window.remainingPercentPath),
              { message: '额度窗口需要「已用百分比路径」或「剩余百分比路径」' },
            ),
        )
        .max(8)
        .default([]),
    })
    .optional(),
  keys: z.array(keyInputSchema).default([]),
  models: z.array(modelInputSchema).default([]),
});

const channelEnabledInputSchema = z.object({
  enabled: z.boolean(),
});

const retryInputSchema = z.object({
  enabled: z.boolean(),
  maxRetries: z.number().int().min(0).max(20),
  initialDelayMs: z.number().int().min(1).max(3600000),
  maxDelayMs: z.number().int().min(1).max(3600000),
  jitterRatio: z.number().min(0).max(1),
  retryOn: z.array(z.enum(RETRY_CATEGORIES)),
  respectRetryAfter: z.boolean(),
  maxTotalWaitMs: z.number().int().min(1).max(3600000),
  streamContinuation: z
    .object({
      enabled: z.boolean(),
      maxContinuations: z.number().int().min(0).max(5),
      overlapWindow: z.number().int().min(0).max(8192),
    })
    .optional(),
});

const healthInputSchema = z
  .object({
    enabled: z.boolean(),
    intervalMs: z.number().int().min(1000).max(86400000),
    timeoutMs: z.number().int().min(100).max(600000),
    conclusionTtlMs: z.number().int().min(1000).max(86400000),
    adaptiveBatch: z.boolean(),
    batchSize: z.number().int().min(1).max(32),
    minBatchSize: z.number().int().min(1).max(32),
  })
  .refine((v) => v.minBatchSize <= v.batchSize, {
    message: '最小批量不能大于批量上限',
  });

const privacyInputSchema = z.object({
  mode: z.enum(['off', 'audit', 'token']),
  identity: z.boolean(),
  protectConfigSecrets: z.boolean(),
  providers: z.object({
    include: z.array(z.string().trim().min(1).max(64)).max(64),
    exclude: z.array(z.string().trim().min(1).max(64)).max(64),
  }),
  tokenRetentionDays: z.number().int().min(1).max(3650),
  maxVaultEntries: z.number().int().min(10).max(100000),
});

export type ChannelInput = z.infer<typeof channelInputSchema>;
export type ChannelEnabledInput = z.infer<typeof channelEnabledInputSchema>;
export type RetryInput = z.infer<typeof retryInputSchema>;
export type HealthInput = z.infer<typeof healthInputSchema>;
export type PrivacyInput = z.infer<typeof privacyInputSchema>;
type KeyInput = z.infer<typeof keyInputSchema>;
type ModelInput = z.infer<typeof modelInputSchema>;

export interface SaveChannelResult {
  config: ResolvedConfig;
  warnings: string[];
}

type YamlDocument = ReturnType<typeof YAML.parseDocument>;

function bad(message: string, status = 400, type = 'invalid_request_error'): never {
  throw new GatewayError(message, { status, type, code: 'config_invalid' });
}

const ZCODE_MODES: readonly string[] = ['plan', 'build', 'edit', 'yolo', 'guarded'];
const QODER_MODES: readonly string[] = [
  'default',
  'accept_edits',
  'dont_ask',
  'plan',
  'bypass_permissions',
  'auto',
];

export function parseChannelInput(raw: unknown): ChannelInput {
  const result = channelInputSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('；');
    bad(`渠道配置校验失败：${details}`);
  }
  return result.data;
}

export function parseChannelEnabledInput(raw: unknown): ChannelEnabledInput {
  const result = channelEnabledInputSchema.safeParse(raw);
  if (!result.success) {
    bad('渠道开关参数校验失败：enabled 必须是布尔值');
  }
  return result.data;
}

export function parseRetryInput(raw: unknown): RetryInput {
  const result = retryInputSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('；');
    bad(`重试配置校验失败：${details}`);
  }
  if (result.data.maxDelayMs < result.data.initialDelayMs) {
    bad('重试配置校验失败：maxDelayMs 不能小于 initialDelayMs');
  }
  return result.data;
}

export function parseHealthInput(raw: unknown): HealthInput {
  const result = healthInputSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('；');
    bad(`探活配置校验失败：${details}`);
  }
  return result.data;
}

export function parsePrivacyInput(raw: unknown): PrivacyInput {
  const result = privacyInputSchema.safeParse(raw);
  if (!result.success) {
    const details = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('；');
    bad(`隐私守卫配置校验失败：${details}`);
  }
  return result.data;
}

function modelToConfig(model: ModelInput): ModelConfig {
  const pricing = model.pricing;
  const hasPricing =
    pricing &&
    (pricing.inputPerMtok !== undefined ||
      pricing.outputPerMtok !== undefined ||
      pricing.cacheReadPerMtok !== undefined ||
      pricing.cacheWritePerMtok !== undefined);
  return {
    id: model.id,
    upstream: model.upstream ?? model.id,
    contextWindow: model.contextWindow,
    maxOutputTokens: model.maxOutputTokens,
    capabilities: {
      tools: model.capabilities.tools,
      vision: model.capabilities.vision,
      reasoning: model.capabilities.reasoning,
    },
    pricing: hasPricing ? pricing : undefined,
    reasoningEffort: model.reasoningEffort,
    source: 'config',
  };
}

function resolveEnvKey(label: string, keyEnv: string): KeyConfig {
  const value = process.env[keyEnv];
  return {
    label,
    key: value ?? null,
    keyEnv,
    missingEnv: value ? undefined : keyEnv,
  };
}

function mergeKeys(
  existing: KeyConfig[],
  specs: KeyInput[],
  creating: boolean,
): KeyConfig[] {
  const existingByLabel = new Map(existing.map((key) => [key.label, key]));
  const usedLabels = new Set<string>();
  const result: KeyConfig[] = [];

  const encryptValue = (label: string, plain: string): string => {
    if (!isSecretEncryptionAvailable()) {
      bad(
        `无法加密保存密钥 ${label}：当前环境未启用密钥加密，请改用环境变量（key_env）`,
      );
    }
    try {
      return encryptSecret(plain);
    } catch (error) {
      bad(`加密保存密钥 ${label} 失败：${(error as Error).message}`);
    }
  };

  for (const spec of specs) {
    if (usedLabels.has(spec.label)) {
      bad(`密钥 label 重复：${spec.label}`);
    }
    usedLabels.add(spec.label);
    const current = existingByLabel.get(spec.label);
    switch (spec.action) {
      case 'keep':
        if (!current) bad(`密钥 ${spec.label} 不存在，无法保留`);
        // 历史明文 key 在任意一次保存时顺带迁移为密文，避免继续落盘。
        if (!current.keyEnv && !current.keyEnc && current.key) {
          result.push({
            ...current,
            keyEnc: encryptValue(spec.label, current.key),
          });
        } else {
          result.push({ ...current });
        }
        break;
      case 'remove':
        if (!current) bad(`密钥 ${spec.label} 不存在，无法删除`);
        break;
      case 'set_env':
        if (!current) bad(`密钥 ${spec.label} 不存在，无法修改`);
        result.push(resolveEnvKey(spec.label, spec.keyEnv));
        break;
      case 'set_key':
        if (!current) bad(`密钥 ${spec.label} 不存在，无法修改`);
        result.push({
          label: spec.label,
          key: spec.key,
          keyEnc: encryptValue(spec.label, spec.key),
        });
        break;
      case 'new':
        if (creating === false && current) {
          bad(`密钥 ${spec.label} 已存在，请使用修改操作`);
        }
        if (spec.mode === 'env') {
          if (!spec.keyEnv) bad(`新密钥 ${spec.label} 缺少环境变量名`);
          result.push(resolveEnvKey(spec.label, spec.keyEnv));
        } else {
          if (!spec.key) bad(`新密钥 ${spec.label} 缺少密钥值`);
          result.push({
            label: spec.label,
            key: spec.key,
            keyEnc: encryptValue(spec.label, spec.key),
          });
        }
        break;
    }
  }

  for (const label of existingByLabel.keys()) {
    if (!usedLabels.has(label)) {
      bad(`缺少现有密钥 ${label} 的处理方式（保留 / 更换 / 删除）`);
    }
  }
  return result;
}

/**
 * 把渠道草稿解析为完整的 ProviderConfig（供保存与探测共用）。
 * existing 传入当前已保存的同 id 渠道时按 update 语义合并字段与密钥。
 */
export function buildProvider(input: ChannelInput, existing?: ProviderConfig): ProviderConfig {
  if (existing && existing.type !== input.type) {
    bad('不支持修改渠道类型');
  }
  if (input.type === 'mock' && input.keys.length > 0) {
    bad('mock 渠道不需要密钥');
  }
  const modelIds = new Set<string>();
  const models = input.models.map((model) => {
    if (modelIds.has(model.id)) bad(`模型 id 重复：${model.id}`);
    modelIds.add(model.id);
    return modelToConfig(model);
  });
  const base = {
    id: input.id,
    priority: input.priority,
    enabled: input.enabled,
    models,
  };
  if (input.type === 'mock') {
    if (input.keys.length > 0) bad('mock 渠道不需要密钥');
    return { ...base, type: 'mock' };
  }
  if (input.type === 'opencode') {
    if (input.keys.length > 0) bad('opencode 渠道不需要密钥');
    for (const model of models) {
      if (!model.upstream.includes('/')) {
        bad(`opencode 模型 ${model.id} 的 upstream 必须是 providerID/modelID`);
      }
    }
    const existingOc = existing?.type === 'opencode' ? existing : null;
    return {
      ...base,
      type: 'opencode',
      flavor: input.flavor ?? existingOc?.flavor ?? 'opencode',
      codeartsDataDir: input.codeartsDataDir ?? existingOc?.codeartsDataDir,
      modelFilter: input.modelFilter ?? existingOc?.modelFilter ?? [],
      modelPrefixes: input.modelPrefixes ?? existingOc?.modelPrefixes,
      command: input.command ?? existingOc?.command ?? 'opencode',
      args: existingOc?.args ?? [],
      env: existingOc?.env ?? {},
      workspace: input.workspace ?? existingOc?.workspace ?? './workspace',
      workspaceRoots: input.workspaceRoots ?? existingOc?.workspaceRoots ?? [],
      hostname: existingOc?.hostname ?? '127.0.0.1',
      port: existingOc?.port,
      baseUrl: input.baseUrl
        ? input.baseUrl.replace(/\/+$/, '')
        : existingOc?.baseUrl,
      username: existingOc?.username ?? 'opencode',
      passwordEnv: existingOc?.passwordEnv ?? 'OPENCODE_SERVER_PASSWORD',
      agent: input.agent ?? existingOc?.agent ?? 'build',
      permissionMode: input.permissionMode ?? existingOc?.permissionMode ?? 'ask',
      autoModels: input.autoModels ?? existingOc?.autoModels ?? true,
      maxWorkers: input.maxWorkers ?? existingOc?.maxWorkers ?? 1,
      maxConcurrentSessions:
        input.maxConcurrentSessions ?? existingOc?.maxConcurrentSessions ?? 4,
      idleTtlMs: input.idleTtlMs ?? existingOc?.idleTtlMs ?? 900000,
      memoryBudgetMb: input.memoryBudgetMb ?? existingOc?.memoryBudgetMb ?? 0,
      questionTimeoutMs: existingOc?.questionTimeoutMs ?? 7200000,
      taskTimeoutMs: existingOc?.taskTimeoutMs ?? 1800000,
      firstByteTimeoutMs: input.firstByteTimeoutMs ?? existingOc?.firstByteTimeoutMs ?? 120000,
      streamHeartbeatMs: input.streamHeartbeatMs ?? existingOc?.streamHeartbeatMs ?? 10000,
      eventDebugFrames: input.eventDebugFrames ?? existingOc?.eventDebugFrames ?? 20,
      startupTimeoutMs: existingOc?.startupTimeoutMs ?? 60000,
      restartBudget: existingOc?.restartBudget ?? 3,
    };
  }
  if (input.type === 'zcode') {
    if (input.keys.length > 0) bad('zcode 渠道不需要密钥');
    for (const model of models) {
      if (!model.upstream.includes('/')) {
        bad(`zcode 模型 ${model.id} 的 upstream 必须是 providerId/modelId`);
      }
    }
    if (input.mode && !ZCODE_MODES.includes(input.mode)) {
      bad(`zcode 渠道 mode 仅支持 ${ZCODE_MODES.join(' / ')}`);
    }
    const existingZc = existing?.type === 'zcode' ? existing : null;
    const zcodeMode = input.mode
      ? (input.mode as ZcodeProviderConfig['mode'])
      : (existingZc?.mode ?? 'build');
    return {
      ...base,
      type: 'zcode',
      command: input.command ?? existingZc?.command ?? 'node',
      args: input.args ?? existingZc?.args ?? [],
      env: input.env ?? existingZc?.env ?? {},
      workspace: input.workspace ?? existingZc?.workspace ?? './workspace',
      workspaceRoots: input.workspaceRoots ?? existingZc?.workspaceRoots ?? [],
      mode: zcodeMode,
      maxWorkers: input.maxWorkers ?? existingZc?.maxWorkers ?? 1,
      maxConcurrentSessions:
        input.maxConcurrentSessions ?? existingZc?.maxConcurrentSessions ?? 2,
      idleTtlMs: input.idleTtlMs ?? existingZc?.idleTtlMs ?? 900000,
      questionTimeoutMs: existingZc?.questionTimeoutMs ?? 7200000,
      taskTimeoutMs: existingZc?.taskTimeoutMs ?? 1800000,
      startupTimeoutMs: existingZc?.startupTimeoutMs ?? 60000,
      restartBudget: existingZc?.restartBudget ?? 3,
    };
  }
  if (input.type === 'qoder') {
    if (input.keys.length > 0) bad('qoder 渠道不需要密钥');
    // Qoder 的 model 引用既可以是 providerId/modelKey，也可以直接是模型 key
    // （runtime 的 resolveRef：没有 "/" 时用默认 provider）。不要强制要求斜杠。
    if (input.mode && !QODER_MODES.includes(input.mode)) {
      bad(`qoder 渠道 mode 仅支持 ${QODER_MODES.join(' / ')}`);
    }
    const existingQd = existing?.type === 'qoder' ? existing : null;
    const qoderMode = input.mode
      ? (input.mode as QoderProviderConfig['mode'])
      : (existingQd?.mode ?? 'auto');
    return {
      ...base,
      type: 'qoder',
      command: input.command ?? existingQd?.command ?? 'qodercli',
      args: input.args ?? existingQd?.args ?? [],
      env: input.env ?? existingQd?.env ?? {},
      workspace: input.workspace ?? existingQd?.workspace ?? './workspace',
      workspaceRoots: input.workspaceRoots ?? existingQd?.workspaceRoots ?? [],
      mode: qoderMode,
      maxWorkers: input.maxWorkers ?? existingQd?.maxWorkers ?? 1,
      maxConcurrentSessions:
        input.maxConcurrentSessions ?? existingQd?.maxConcurrentSessions ?? 2,
      idleTtlMs: input.idleTtlMs ?? existingQd?.idleTtlMs ?? 900000,
      questionTimeoutMs: existingQd?.questionTimeoutMs ?? 7200000,
      taskTimeoutMs: existingQd?.taskTimeoutMs ?? 1800000,
      startupTimeoutMs: existingQd?.startupTimeoutMs ?? 90000,
      restartBudget: existingQd?.restartBudget ?? 3,
    };
  }
  if (!input.baseUrl) bad('openai-compatible 渠道需要填写 base_url');
  const existingOa = existing?.type === 'openai-compatible' ? existing : null;
  const keys = mergeKeys(existingOa?.keys ?? [], input.keys, !existing);
  return {
    ...base,
    type: 'openai-compatible',
    baseUrl: input.baseUrl.replace(/\/+$/, ''),
    authHeader: input.authHeader,
    tokenLimitField: input.tokenLimitField,
    sendStreamOptions: input.sendStreamOptions,
    extraHeaders: existingOa?.extraHeaders ?? {},
    userAgent:
      input.userAgent !== undefined ? input.userAgent || undefined : existingOa?.userAgent,
    modelsUrl:
      input.modelsUrl !== undefined ? input.modelsUrl || undefined : existingOa?.modelsUrl,
    sessionHeader:
      input.sessionHeader !== undefined
        ? input.sessionHeader || undefined
        : existingOa?.sessionHeader,
    modelPrefixes: input.modelPrefixes ?? existingOa?.modelPrefixes,
    timeouts: existingOa?.timeouts ?? DEFAULT_TIMEOUTS,
    syncModels: existingOa?.syncModels ?? true,
    freeOnly: input.freeOnly ?? existingOa?.freeOnly ?? false,
    defaultReasoningEffort: existingOa?.defaultReasoningEffort,
    reasoningField:
      input.reasoningField !== undefined
        ? input.reasoningField || undefined
        : existingOa?.reasoningField,
    reasoningOffField:
      input.reasoningOffField !== undefined
        ? input.reasoningOffField || undefined
        : existingOa?.reasoningOffField,
    reasoningBudgetField: existingOa?.reasoningBudgetField,
    quota:
      input.quota !== undefined ? quotaFromInput(input.quota, existingOa?.quota) : existingOa?.quota,
    keepalive: existingOa?.keepalive,
    keys,
  };
}

/**
 * 面板提交的额度探针配置 → 运行时配置。
 * headers 与老的单窗口路径面板不编辑，保存时沿用原值，避免静默丢配置。
 */
function quotaFromInput(
  input: NonNullable<ChannelInput['quota']>,
  existing: QuotaConfig | undefined,
): QuotaConfig {
  return {
    enabled: input.enabled,
    url: input.url,
    intervalMs: input.intervalMs,
    timeoutMs: input.timeoutMs,
    headers: existing?.headers ?? {},
    remainingPath: existing?.remainingPath,
    resetAtPath: existing?.resetAtPath,
    statusPath: existing?.statusPath,
    windows: input.windows.map((window) => ({
      key: window.key,
      label: window.label,
      usedPercentPath: window.usedPercentPath,
      remainingPercentPath: window.remainingPercentPath,
      resetAtPath: window.resetAtPath,
      statusPath: window.statusPath,
    })),
  };
}

function pricingToRaw(pricing: ModelPricing | undefined): Record<string, number> | undefined {
  if (!pricing) return undefined;
  const raw: Record<string, number> = {};
  if (pricing.inputPerMtok !== undefined) raw.input_per_mtok = pricing.inputPerMtok;
  if (pricing.outputPerMtok !== undefined) raw.output_per_mtok = pricing.outputPerMtok;
  if (pricing.cacheReadPerMtok !== undefined) raw.cache_read_per_mtok = pricing.cacheReadPerMtok;
  if (pricing.cacheWritePerMtok !== undefined) {
    raw.cache_write_per_mtok = pricing.cacheWritePerMtok;
  }
  return Object.keys(raw).length > 0 ? raw : undefined;
}

function modelsToRaw(models: ModelConfig[]): Record<string, unknown>[] {
  return models.map((model) => {
    const raw: Record<string, unknown> = { id: model.id };
    if (model.upstream && model.upstream !== model.id) raw.upstream = model.upstream;
    if (model.contextWindow !== undefined) raw.context_window = model.contextWindow;
    if (model.maxOutputTokens !== undefined) raw.max_output_tokens = model.maxOutputTokens;
    raw.capabilities = {
      tools: model.capabilities.tools,
      vision: model.capabilities.vision,
      reasoning: model.capabilities.reasoning,
    };
    const pricing = pricingToRaw(model.pricing);
    if (pricing) raw.pricing = pricing;
    if (model.reasoningEffort) raw.reasoning_effort = model.reasoningEffort;
    return raw;
  });
}

function providerToRaw(provider: ProviderConfig): Record<string, unknown> {
  const raw: Record<string, unknown> = {
    id: provider.id,
    type: provider.type,
    priority: provider.priority,
    enabled: provider.enabled,
  };
  if (provider.type === 'openai-compatible') {
    raw.base_url = provider.baseUrl;
    raw.auth_header = provider.authHeader;
    raw.token_limit_field = provider.tokenLimitField;
    raw.send_stream_options = provider.sendStreamOptions;
    raw.sync_models = provider.syncModels;
    raw.free_only = provider.freeOnly;
    if (provider.userAgent) raw.user_agent = provider.userAgent;
    if (provider.modelsUrl) raw.models_url = provider.modelsUrl;
    if (provider.sessionHeader) raw.session_header = provider.sessionHeader;
    if (provider.modelPrefixes && Object.keys(provider.modelPrefixes).length > 0) {
      raw.model_prefixes = provider.modelPrefixes;
    }
    if (provider.defaultReasoningEffort) {
      raw.default_reasoning_effort = provider.defaultReasoningEffort;
    }
    if (provider.reasoningField) raw.reasoning_field = provider.reasoningField;
    if (provider.reasoningOffField) raw.reasoning_off_field = provider.reasoningOffField;
    if (provider.reasoningBudgetField) {
      raw.reasoning_budget_field = provider.reasoningBudgetField;
    }
    if (provider.quota) {
      raw.quota = {
        enabled: provider.quota.enabled,
        url: provider.quota.url,
        interval_ms: provider.quota.intervalMs,
        timeout_ms: provider.quota.timeoutMs,
        ...(Object.keys(provider.quota.headers).length > 0
          ? { headers: provider.quota.headers }
          : {}),
        ...(provider.quota.remainingPath
          ? { remaining_path: provider.quota.remainingPath }
          : {}),
        ...(provider.quota.resetAtPath
          ? { reset_at_path: provider.quota.resetAtPath }
          : {}),
        ...(provider.quota.statusPath
          ? { status_path: provider.quota.statusPath }
          : {}),
        ...(provider.quota.windows.length > 0
          ? {
              windows: provider.quota.windows.map((window) => ({
                key: window.key,
                ...(window.label ? { label: window.label } : {}),
                ...(window.usedPercentPath
                  ? { used_percent_path: window.usedPercentPath }
                  : {}),
                ...(window.remainingPercentPath
                  ? { remaining_percent_path: window.remainingPercentPath }
                  : {}),
                ...(window.resetAtPath ? { reset_at_path: window.resetAtPath } : {}),
                ...(window.statusPath ? { status_path: window.statusPath } : {}),
              })),
            }
          : {}),
      };
    }
    if (provider.keepalive) {
      raw.keepalive = {
        enabled: provider.keepalive.enabled,
        interval_ms: provider.keepalive.intervalMs,
        ...(provider.keepalive.model ? { model: provider.keepalive.model } : {}),
        max_tokens: provider.keepalive.maxTokens,
        prompt: provider.keepalive.prompt,
      };
    }
    if (Object.keys(provider.extraHeaders).length > 0) {
      raw.extra_headers = provider.extraHeaders;
    }
    raw.timeouts = {
      connect_ms: provider.timeouts.connectMs,
      ttfb_ms: provider.timeouts.ttfbMs,
      idle_ms: provider.timeouts.idleMs,
      total_ms: provider.timeouts.totalMs,
    };
    raw.keys = provider.keys.map((key) => {
      if (key.keyEnc) return { label: key.label, key_enc: key.keyEnc };
      if (key.keyEnv) return { label: key.label, key_env: key.keyEnv };
      if (key.key) return { label: key.label, key: key.key };
      throw new Error(
        `渠道 ${provider.id} 密钥 ${key.label} 既无 key_enc、key_env，也无明文 key`,
      );
    });
  } else if (provider.type === 'opencode') {
    if (provider.flavor !== 'opencode') raw.flavor = provider.flavor;
    if (provider.codeartsDataDir) raw.codearts_data_dir = provider.codeartsDataDir;
    if (provider.modelFilter.length > 0) raw.model_filter = provider.modelFilter;
    if (provider.modelPrefixes && Object.keys(provider.modelPrefixes).length > 0) {
      raw.model_prefixes = provider.modelPrefixes;
    }
    raw.command = provider.command;
    if (provider.args.length > 0) raw.args = provider.args;
    raw.workspace = provider.workspace;
    if (provider.workspaceRoots.length > 0) raw.workspace_roots = provider.workspaceRoots;
    raw.hostname = provider.hostname;
    if (provider.port !== undefined) raw.port = provider.port;
    if (provider.baseUrl) raw.base_url = provider.baseUrl;
    raw.username = provider.username;
    raw.password_env = provider.passwordEnv;
    raw.agent = provider.agent;
    raw.permission_mode = provider.permissionMode;
    raw.auto_models = provider.autoModels;
    raw.max_workers = provider.maxWorkers;
    raw.max_concurrent_sessions = provider.maxConcurrentSessions;
    raw.idle_ttl_ms = provider.idleTtlMs;
    raw.memory_budget_mb = provider.memoryBudgetMb;
    raw.question_timeout_ms = provider.questionTimeoutMs;
    raw.task_timeout_ms = provider.taskTimeoutMs;
    raw.first_byte_timeout_ms = provider.firstByteTimeoutMs;
    raw.stream_heartbeat_ms = provider.streamHeartbeatMs;
    raw.event_debug_frames = provider.eventDebugFrames;
    raw.startup_timeout_ms = provider.startupTimeoutMs;
    raw.restart_budget = provider.restartBudget;
  } else if (provider.type === 'zcode') {
    raw.command = provider.command;
    if (provider.args.length > 0) raw.args = provider.args;
    if (Object.keys(provider.env).length > 0) raw.env = provider.env;
    raw.workspace = provider.workspace;
    if (provider.workspaceRoots.length > 0) raw.workspace_roots = provider.workspaceRoots;
    raw.mode = provider.mode;
    raw.max_workers = provider.maxWorkers;
    raw.max_concurrent_sessions = provider.maxConcurrentSessions;
    raw.idle_ttl_ms = provider.idleTtlMs;
    raw.question_timeout_ms = provider.questionTimeoutMs;
    raw.task_timeout_ms = provider.taskTimeoutMs;
    raw.startup_timeout_ms = provider.startupTimeoutMs;
    raw.restart_budget = provider.restartBudget;
  } else if (provider.type === 'qoder') {
    raw.command = provider.command;
    if (provider.args.length > 0) raw.args = provider.args;
    if (Object.keys(provider.env).length > 0) raw.env = provider.env;
    raw.workspace = provider.workspace;
    if (provider.workspaceRoots.length > 0) raw.workspace_roots = provider.workspaceRoots;
    raw.mode = provider.mode;
    raw.max_workers = provider.maxWorkers;
    raw.max_concurrent_sessions = provider.maxConcurrentSessions;
    raw.idle_ttl_ms = provider.idleTtlMs;
    raw.question_timeout_ms = provider.questionTimeoutMs;
    raw.task_timeout_ms = provider.taskTimeoutMs;
    raw.startup_timeout_ms = provider.startupTimeoutMs;
    raw.restart_budget = provider.restartBudget;
  }
  raw.models = modelsToRaw(provider.models);
  return raw;
}

function collectWarnings(config: ResolvedConfig): string[] {
  const warnings: string[] = [];
  for (const provider of config.providers) {
    if (provider.type !== 'openai-compatible') continue;
    for (const key of provider.keys) {
      if (key.missingEnv) {
        warnings.push(
          `渠道 ${provider.id} 密钥 ${key.label} 缺少环境变量 ${key.missingEnv}，暂时不可用`,
        );
      }
      if (key.keyError) {
        warnings.push(
          `渠道 ${provider.id} 密钥 ${key.label} 解密失败（${key.keyError}），暂时不可用`,
        );
      }
    }
  }
  return warnings;
}

function readConfigDocument(configPath: string): {
  doc: YamlDocument;
  config: ResolvedConfig;
} {
  let text: string;
  try {
    text = readFileSync(configPath, 'utf8');
  } catch (error) {
    bad(`无法读取配置文件：${(error as Error).message}`, 500, 'config_read_error');
  }
  let doc: YamlDocument;
  try {
    doc = YAML.parseDocument(text);
  } catch (error) {
    bad(`配置文件 YAML 解析失败：${(error as Error).message}`, 500, 'config_read_error');
  }
  if (doc.errors.length > 0) {
    bad(`配置文件 YAML 解析失败：${doc.errors[0]?.message ?? '未知错误'}`, 500, 'config_read_error');
  }
  let config: ResolvedConfig;
  try {
    config = parseConfig(doc.toJS());
  } catch (error) {
    bad((error as Error).message, 500, 'config_invalid');
  }
  return { doc, config };
}

function writeConfigDocument(
  configPath: string,
  doc: YamlDocument,
): ResolvedConfig {
  const output = doc.toString({ lineWidth: 0 });
  let finalConfig: ResolvedConfig;
  try {
    finalConfig = parseConfig(YAML.parse(output));
  } catch (error) {
    bad(`配置序列化后校验失败：${(error as Error).message}`, 500, 'config_invalid');
  }

  try {
    copyFileSync(configPath, `${configPath}.bak`);
  } catch (error) {
    bad(`无法备份配置文件：${(error as Error).message}`, 500, 'config_write_error');
  }
  const tempPath = `${configPath}.tmp-${process.pid}`;
  try {
    writeFileSync(tempPath, output, 'utf8');
    renameSync(tempPath, configPath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // ignore cleanup failure
    }
    bad(`写入配置文件失败：${(error as Error).message}`, 500, 'config_write_error');
  }
  return finalConfig;
}

function persistProviders(
  configPath: string,
  doc: YamlDocument,
  providers: ProviderConfig[],
): ResolvedConfig {
  const rawProviders = providers.map(providerToRaw);
  const baseRaw = doc.toJS() as Record<string, unknown>;
  try {
    parseConfig({ ...baseRaw, providers: rawProviders });
  } catch (error) {
    bad((error as Error).message, 400, 'config_invalid');
  }

  doc.set('providers', rawProviders);
  return writeConfigDocument(configPath, doc);
}

let writeQueue: Promise<unknown> = Promise.resolve();

function exclusive<T>(task: () => T): Promise<T> {
  const run = writeQueue.then(task, task);
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export function upsertChannel(
  configPath: string,
  input: ChannelInput,
  mode: 'create' | 'update',
): Promise<SaveChannelResult> {
  return exclusive(() => {
    const { doc, config } = readConfigDocument(configPath);
    const existing = config.providers.find((provider) => provider.id === input.id);
    if (mode === 'create' && existing) {
      bad(`渠道 ${input.id} 已存在`, 409, 'conflict');
    }
    if (mode === 'update' && !existing) {
      bad(`渠道 ${input.id} 不存在`, 404, 'not_found');
    }
    if (input.models.length === 0 && !(input.type === 'opencode' && input.autoModels)) {
      bad('至少配置一个模型（opencode 可开启自动发现）');
    }
    const provider = buildProvider(input, existing);
    const providers =
      mode === 'create'
        ? [...config.providers, provider]
        : config.providers.map((item) => (item.id === input.id ? provider : item));
    const nextConfig = persistProviders(configPath, doc, providers);
    return { config: nextConfig, warnings: collectWarnings(nextConfig) };
  });
}

export function deleteChannel(configPath: string, id: string): Promise<SaveChannelResult> {
  return exclusive(() => {
    const { doc, config } = readConfigDocument(configPath);
    if (!config.providers.some((provider) => provider.id === id)) {
      bad(`渠道 ${id} 不存在`, 404, 'not_found');
    }
    if (config.providers.length <= 1) {
      bad('至少保留一个渠道');
    }
    const providers = config.providers.filter((provider) => provider.id !== id);
    const nextConfig = persistProviders(configPath, doc, providers);
    return { config: nextConfig, warnings: collectWarnings(nextConfig) };
  });
}

/**
 * 只切换渠道的 enabled 开关：列表页快速启停，不经过完整渠道表单，
 * 避免把密钥/模型等字段重新拼装一遍。写盘后由调用方热加载，
 * 停用会关闭该渠道的适配器，桥接类渠道的本地进程（如 kilo.exe）随之停止。
 */
export function setChannelEnabled(
  configPath: string,
  id: string,
  enabled: boolean,
): Promise<SaveChannelResult> {
  return exclusive(() => {
    const { doc, config } = readConfigDocument(configPath);
    const existing = config.providers.find((provider) => provider.id === id);
    if (!existing) {
      bad(`渠道 ${id} 不存在`, 404, 'not_found');
    }
    if (existing.enabled === enabled) {
      return { config, warnings: collectWarnings(config) };
    }
    const providers: ProviderConfig[] = config.providers.map((provider) =>
      provider.id === id ? ({ ...provider, enabled } as ProviderConfig) : provider,
    );
    const nextConfig = persistProviders(configPath, doc, providers);
    return { config: nextConfig, warnings: collectWarnings(nextConfig) };
  });
}

export function updateRetryPolicy(
  configPath: string,
  input: RetryInput,
): Promise<SaveChannelResult> {
  return exclusive(() => {
    const { doc, config } = readConfigDocument(configPath);
    const continuation = input.streamContinuation ?? config.routing.retry.streamContinuation;
    const retryRaw = {
      enabled: input.enabled,
      max_retries: input.maxRetries,
      initial_delay_ms: input.initialDelayMs,
      max_delay_ms: input.maxDelayMs,
      jitter_ratio: input.jitterRatio,
      retry_on: input.retryOn,
      respect_retry_after: input.respectRetryAfter,
      max_total_wait_ms: input.maxTotalWaitMs,
      stream_continuation: {
        enabled: continuation.enabled,
        max_continuations: continuation.maxContinuations,
        overlap_window: continuation.overlapWindow,
      },
    };
    const baseRaw = doc.toJS() as Record<string, unknown>;
    const routingRaw =
      baseRaw.routing && typeof baseRaw.routing === 'object'
        ? (baseRaw.routing as Record<string, unknown>)
        : {};
    try {
      parseConfig({
        ...baseRaw,
        routing: { ...routingRaw, retry: retryRaw },
      });
    } catch (error) {
      bad((error as Error).message, 400, 'config_invalid');
    }
    doc.setIn(['routing', 'retry'], retryRaw);
    const nextConfig = writeConfigDocument(configPath, doc);
    return { config: nextConfig, warnings: collectWarnings(nextConfig) };
  });
}

export function updateHealthPolicy(
  configPath: string,
  input: HealthInput,
): Promise<SaveChannelResult> {
  return exclusive(() => {
    const { doc } = readConfigDocument(configPath);
    const healthRaw = {
      enabled: input.enabled,
      interval_ms: input.intervalMs,
      timeout_ms: input.timeoutMs,
      conclusion_ttl_ms: input.conclusionTtlMs,
      adaptive_batch: input.adaptiveBatch,
      batch_size: input.batchSize,
      min_batch_size: input.minBatchSize,
    };
    const baseRaw = doc.toJS() as Record<string, unknown>;
    try {
      parseConfig({ ...baseRaw, health: healthRaw });
    } catch (error) {
      bad((error as Error).message, 400, 'config_invalid');
    }
    doc.set('health', healthRaw);
    const nextConfig = writeConfigDocument(configPath, doc);
    return { config: nextConfig, warnings: collectWarnings(nextConfig) };
  });
}

export function updatePrivacyPolicy(
  configPath: string,
  input: PrivacyInput,
): Promise<SaveChannelResult> {
  return exclusive(() => {
    const { doc } = readConfigDocument(configPath);
    const privacyRaw = {
      mode: input.mode,
      identity: input.identity,
      protect_config_secrets: input.protectConfigSecrets,
      providers: {
        include: input.providers.include,
        exclude: input.providers.exclude,
      },
      token_retention_days: input.tokenRetentionDays,
      max_vault_entries: input.maxVaultEntries,
    };
    const baseRaw = doc.toJS() as Record<string, unknown>;
    try {
      parseConfig({ ...baseRaw, privacy: privacyRaw });
    } catch (error) {
      bad((error as Error).message, 400, 'config_invalid');
    }
    doc.set('privacy', privacyRaw);
    const nextConfig = writeConfigDocument(configPath, doc);
    return { config: nextConfig, warnings: collectWarnings(nextConfig) };
  });
}
