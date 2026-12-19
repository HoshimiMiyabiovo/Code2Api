# Changelog

本文件记录 Code2Api 的重要变更。版本号遵循 SemVer，格式参考 Keep a Changelog。

## [Unreleased]

### 新增

- 多窗口额度探针（OpenCode Go 三窗口）：`quota` 新增 `windows` 列表，每个窗口用 JSON 路径取百分比（`used_percent_path` = 上游「已用」百分比，探针换算成剩余；`remaining_percent_path` = 已是剩余）、`reset_at_path` 重置时间、`status_path` 窗口状态。快照新增 `quota.windows`，顶层 `remainingPercent`/`resetAt`/`status` 指向最紧的窗口，因此 `isExhausted` / `retryAfterSeconds` 与路由跳过逻辑沿用同一口径（已用 0% 不会被误判成耗尽）。面板渠道表单新增「额度探针」（启用 / URL / 间隔 / 超时 + 窗口行编辑，含「填入 OpenCode Go 额度预设」），渠道卡片按窗口展示「5h 68% · 每周 66% · 每月（已限流）」，admin `channelView` 回显 quota（不含 headers）以便编辑回填，config-editor 保存时把 windows 回写 YAML 并保留原有 headers / 单窗口老字段。config.yaml 的 OpenCodeGo 已配置 `GET /inference/go/v1/usage` 三窗口。新增 fake 上游回归 `test/quota-windows.test.ts`（已用转剩余、最紧窗口、耗尽跳路由、面板保存回写 YAML），不消耗真实额度。
- 断流续写：openai-compatible 渠道的流式回答在中途断开（`stream_cut` / 网络 / 超时等，且已输出正文、未出现工具调用、未收到终止帧）时，自动用内部工具调用 `__code2api_continue` 携带已输出文本、再补一个空 `tool_result` 续写，同时屏蔽调用方工具；续写流若重说已输出内容会按最长重合前缀裁掉，只把新增增量发给客户端。单个请求最多续写次数、去重窗口可通过 `routing.retry.stream_continuation`（`enabled` / `max_continuations` / `overlap_window`，默认 2 次 / 512 字符）调整，面板「重试与限流回避」可直接修改并热加载；CLI 桥接渠道、已出现工具调用、仅有思考无正文时不续写。新增 fake 回归（重复文本去重、正确续接、工具调用不续写、次数上限、关闭开关）。
- 探测结论有效期与自适应批量：`health` 新增 `conclusion_ttl_ms`（默认 10 分钟）、`adaptive_batch`、`batch_size`、`min_batch_size`。健康 / 额度探测结论超过有效期后读作「未探测」——面板显示「探活已过期」，额度耗尽结论不再参与路由（`isExhausted` / `retryAfterSeconds` 返回未耗尽），等下一轮探测续上；探活与额度轮询按批量上限并发，每批结束后按限流（429 / 402）比例收缩下一批（≥75% → 1/4、≥50% → 1/2、≥25% → 3/4，不低于下限）。新增 admin 端点 GET/PUT `/admin/api/health` 与面板「探活与可用性」（保存热加载），补 TTL 与批量收缩 fake 回归。
- 面板渠道列表新增「启用」开关（每个渠道一个）：新增 admin 端点 `POST /admin/api/channels/:id/enabled`，只改配置里的 `enabled` 并热加载，不用再进编辑弹窗改完整表单。停用后该渠道立即退出路由，桥接类渠道（kilo/opencode/codearts/zcode/qoder）拉起的本地进程会被关闭——用于「要用 Kilo 客户端时先关掉网关的 kilo 渠道」这类互斥场景；配置持久化，重启后保持。补 fake opencode 回归（停用后请求 503、配置回显 false、重新启用恢复、未知渠道 404、非法 body 400）。
- Qoder 渠道支持模型目录探测：qoder daemon 协议实测有 `daemon.get_models`（IDE 0.5.18 内嵌 runtime 1.1.86），网关在 `daemon.initialize` + `daemon.authenticate` 之后调用它读账号可见模型（返回 `modelId/displayName/maxInputTokens/maxOutputTokens/isReasoning/isVl/isDefault/isEnabled/efforts`，缺字段一律降级不报错）。`POST /admin/api/channels/probe-models` 现在也支持 `type: qoder`：用表单草稿临时拉起 CLI、只读目录后关停，不 `open_session`、不消耗模型额度；面板「探测上游」对 qoder 可见，候选按钮显示 `displayName（modelId）`，点选即把 `modelId` 同时填进模型 ID 与上游；「检测本机 Qoder 并填入」之后会自动探测并把默认模型（无默认则第一个）预填进当前模型卡片——不用再猜 upstream 该写什么。fake qoder server 补 `daemon.get_models`，新增「qoder 草稿可探测、只读不建会话」回归。
- 面板 Qoder 渠道新增「检测本机 Qoder 并填入」：新增 admin 端点 GET `/admin/api/qoder/detect`，只读扫描 `QODER_HOME`、系统/用户安装目录及常见盘符下的 Qoder 安装，识别 `.qoder-versions/<版本>` 并取最高版本，返回可直接填入表单的 `Qoder.exe`、内嵌 `qoder-worker-runtime.obf.mjs` 与 `ELECTRON_RUN_AS_NODE=1`；模型上游输入框提示 qoder 可填模型 key（留空=用模型 ID），需要指定 provider 时才用 `providerId/modelKey`。找不到安装时返回明确错误，引导手工填路径。
- 隐私守卫（`privacy` 配置节 + 面板「隐私守卫」）：出站请求里的密钥 / 口令 / JWT / 私钥 / 连接串 / Bearer 等敏感值被替换为稳定占位符 `⟦p:<类别>:<8位哈希>⟧`，真值经 AES-256-GCM / DPAPI 加密后只存本地 SQLite 保管库（`privacy_vault`），上游模型永远不见明文；返回（含流式 delta 与工具参数）里的占位符在网关还原成真值再交给客户端，对 agent 透明。占位符 = HMAC(真值)，HMAC 密钥加密持久化在 `privacy_meta`，同一真值跨请求 / 跨重启映射同一占位符，不打散上游 prompt cache。三态模式 off / audit（只检测记录）/ token（替换+还原），默认 off；身份类检测（用户名/uid/邮箱/用户目录）单独开关；`protect_config_secrets` 精确匹配网关自身配置的密钥/口令（零误报）；按渠道 include/exclude 生效，桥接渠道（opencode/zcode/qoder）默认不启用（内部工具循环不在网关视野）。流式文本跨 delta 缓冲还原、工具参数按 index 聚合后整体还原；审计事件落 `privacy_events`（只存掩码样本，不存明文），面板展示检出/替换/还原统计与保管库。加密不可用时 token 自动降级 audit。新增 admin 端点 GET/PUT `/admin/api/privacy`（保存热加载）。补 17 项 fake 回归（检测规则、令牌化往返、占位符稳定性、流式逐字符拆分还原、工具参数还原、配置密钥精确保护、audit/off/exclude、tool_result、面板热加载、401）。
- 密钥与管理口令加密落盘：面板保存的渠道密钥写 `key_enc`、`admin.token` 支持 `token_enc`（Windows 用当前用户 DPAPI；设置 `CODE2API_MASTER_KEY` 时用 AES-256-GCM），`config.yaml` 及其备份不再出现明文 `key` / `token`；历史明文在任意一次面板保存时自动迁移，另提供 `npm run migrate-secrets` 批量迁移并自动备份。解密失败只把该密钥标记为不可用并在面板/启动警告，不阻断网关启动。补 AES 往返、篡改检测、密文配置加载与面板保存不落明文的 fake 回归。
- 渠道新增 `model_prefixes`（openai-compatible 与 opencode）：自动发现的模型按 upstream glob 匹配加对外名前缀，如 `"opencode-go/*": "Go/"` 把订阅渠道模型同步为 `Go/<modelID>`，与 `model_filter` 同一套匹配语义（裸 modelID 与 `providerID/modelID` 均可命中）；upstream 保持原始名、手工 models 不受影响，前缀名可直接路由（上游收到原始名）。面板渠道表单新增「模型名前缀规则」（每行 `模式=前缀`，openai/opencode 显示），「探测上游」的候选同样应用前缀规则，点选即填入 `Go/…`。补 fake 回归（opencode 订阅渠道同步前缀、openai 目录同步前缀、探测候选前缀）。
- 面板添加/编辑模型支持一键「探测上游」：新增 admin 端点 `POST /admin/api/channels/probe-models`，用表单里的草稿配置临时构造适配器拉取上游模型目录（openai-compatible 走 `/models`/`models_url`，opencode 系走 `/api/model`、`/api/provider` 并沿用残影过滤与 `model_filter` 白名单），探测是只读预览，不写 YAML、不进 registry；编辑中的渠道服务端自动合并已存密钥（keep/env），密钥明文不出服务端。模型卡片「上游模型名」挂候选 datalist，点选候选或输入命中时自动回填模型 ID/上下文窗口/最大输出/价格/能力（仅回填留空项，能力勾选只升级不覆盖）；zcode/qoder 无模型目录，按钮隐藏并提示手填 `providerId/modelId`。配套 fake 上游回归（openai 目录、opencode 残影过滤、密钥合并、0 模型草稿可探测而保存仍要求至少一个模型）。
- openai-compatible 渠道支持上游会话头与标识改写：`session_header` 按会话注入稳定 ID（如 OpenCode Go 的 `x-opencode-session`），`user_agent` 覆盖上游 User-Agent，`models_url` 覆盖模型目录地址（chat 与 models 路径不同的上游）。会话 ID 优先取客户端 `x-code2api-session` / `x-opencode-session` / `metadata.session_id`；缺失时按首条用户消息指纹生成 `ses_<32 位摘要>`，同一会话跨轮稳定；Responses 的一次性 `resp_*` 不会被当成会话 ID，避免每轮换 ID 导致上游 prompt cache 失效。面板渠道表单新增三个字段与「填入 OpenCode Go 预设」，并补 fake 上游回归（会话透传/生成、UA 改写、`models_url`）。
- 请求内自动重试（429 回避）：对限流、5xx、超时、网络错误、空首包按指数退避 + 抖动重试；优先采用上游 `Retry-After`；所有渠道冷却时等待最早恢复而不是立即 503；流式仅在首包前重试；客户端取消会中断等待。
- 面板新增“重试与限流回避”设置，可实时修改并热加载；配置项位于 `routing.retry`。
- 新渠道类型 `zcode`：把本机 ZCode CLI 以 `app-server`（stdio NDJSON「ZCode Protocol」）方式拉起为任务级渠道。worker 池（会话亲和/空闲回收/重启预算）、会话绑定与台账增量去重（独立 `zc_*` 表）、`part.delta` 文本/推理增量归一化、`turn.completed` 用量透传、权限请求进面板「待处理提问」。凭据复用桌面端共享登录态（`~/.zcode/v2/credentials.json`），无自动模型发现（`models` 必填，upstream 为 `providerId/modelId`）。
- 新渠道类型 `qoder`：把 Qoder CLI 以 daemon（`--sdk`，stdio NDJSON）方式拉起为任务级渠道。默认复用 IDE 内嵌执行端（`Qoder.exe` + `ELECTRON_RUN_AS_NODE=1` 跑自带 `qoder-worker-runtime.obf.mjs`，与 IDE 拉起方式一致），也可指向独立 `qodercli`。`daemon.initialize`（协议版本 2）握手就绪探针、`daemon.open_session` 多会话、`stream_event`/`streamlined_text`/`assistant` 兜底归一化、`result` 用量透传（snake_case 兼容）、`can_use_tool` 反向请求进面板「待处理提问」（`bypass_permissions` 自动放行）、`daemon.list_sessions` 存在性检查 + 台账重放、oneshot `daemon.close_session` 收尾、空闲期 `keep_alive` 心跳。凭据（IDE 登录态复用 vs `QODER_PERSONAL_ACCESS_TOKEN`）与 upstream 真实取值待真实冒烟校准；无自动模型发现（`models` 必填）。
- opencode/codearts 渠道新增 `/event` 原始帧 debug 日志：每次事件流连接打印前 N 帧（`event_debug_frames`，默认 20，0=关闭），日志单行、脱敏（token/password/authorization 等键替换为 `***`）并截断；解析失败、缺 `type`、提取不到 sessionID、无订阅者等丢弃路径会带帧号与原因打印（debug 级别，`CODE2API_LOG_LEVEL=debug` 开启）。事件流结束时始终输出「收到 N 帧 / 丢弃 M 帧」汇总。
- opencode/codearts 渠道新增首包看门狗（面板可配）：`stream_heartbeat_ms`（默认 10s，0=关闭）在上游静默时向客户端发 SSE 注释帧，避免客户端空闲超时先掐断；`first_byte_timeout_ms`（默认 120s，0=关闭）内未收到任何代表模型开始处理的上游事件（用户消息回显不算），中断任务并返回明确超时错误，不再静默等到客户端取消。

### 修复

- 额度窗口百分比把整数 `1` 误当小数占比放大成 `100`：`normalizePercent` 此前对 `0~1`（含边界）一律乘 100，而 OpenCode Go usage 接口返回整数百分比——rolling 窗口「已用 1%」被算成「已用 100%」→ 剩余 0%，面板显示「5h 0%」（真实剩余 99%），且 `isExhausted` 把整条 OpenCodeGo 渠道误判为耗尽、路由与保活跳过直到 rolling 重置。小数换算收紧为 `0 < v < 1` 开区间（0/1 边界按整数百分比处理）；quota-windows fake 的 rolling 窗口改用边界值 `percent: 1` 锁死该歧义（剩余必须 99%）。
- 「新增渠道」对话框点保存“没反应”：模型校验失败只在对话框最底部写一行红字，重复点保存时错误文案相同、DOM 没有任何变化，于是第二次起完全静默；模型下拉在模型还没起名时选项文本是空字符串，看着像一个坏掉的空下拉；只剩一个模型时「移除」被禁用但没有任何提示。现在保存失败会额外弹 toast、把对应输入框（模型 ID / 上下文窗口 / 最大输出 / 价格 / 上游）聚焦并短暂标红框、滚入可视区；模型下拉对未命名模型显示「（未命名模型）」；「移除」禁用时给出“至少保留一个模型”的 tooltip。
- kilo 渠道审批应答走错路由导致“面板点了审批任务永远不继续”：kilo fork（KiloDesktop v1.0.0 实测，app.asar KiloClient SDK 契约）的 v2 permission reply 是 `POST /session/{sessionID}/permissions/{permissionID}`（复数、无 `/reply` 后缀），body 键为 `response`（once/always/reject）；网关此前发的 v1 `POST /api/session/:id/permission/:requestID/reply`（body `{reply}`）在该服务上不存在，每次应答都 404——数据库中 6 条 kilo 审批记录全部 `expired`、0 条 `answered`，挂起项被“应答遇 404 → 清挂起项返回 410”路径吞掉，用户点审批只看到一条失效提示，任务永不恢复。permission reply（面板应答与自动审批两条路径）与 form→question 的 question reply 一并改走 v2 契约。fake opencode server 镜像真实行为：kilo 下 v1 permission/question reply 返回 404、新增 v2 permissions 路由严格校验 body `{response}`、kilo 的 permission.asked 事件改为真实 payload 形状（`permission`/`patterns`/`metadata`，无 `action`/`resources`），补“kilo 审批挂起面板应答走 v2”与“原版面板审批走 v1”回归（共 121 项 fake 测试通过）。
- 上游持续故障时单请求不再“卡几分钟”：路由重试预算 `max_total_wait_ms` 从“只累计睡眠等待”改为按墙钟计时（计入每次上游尝试本身的耗时，超时类尝试动辄 30~60s），预算耗尽立即返回最后一次错误，单请求最坏时长被封顶在“预算 + 一次尝试”量级（此前 60s 超时 × 4 次尝试 + 冷却等待可放大到 5 分钟以上，叠加客户端自动重试观感十几分钟）。503/耗尽错误信息补充“总耗时”字段。补 fake 回归：挂死上游（ttfb 60ms 超时 + 100ms 网络冷却 + 300ms 预算）下 ≤2 次尝试、~0.6s 内快速失败。
- 密钥冷却指数递增收窄到 429：超时/网络错误/5xx 属上游故障，改用固定基数冷却（`network_ms`/`server_ms`），不再随连续失败翻倍——修复单 key 渠道（如 OpenCodeGo）连续挂几轮后一次冷却 80~120s、渠道长时间“无可用渠道”并拖垮后续请求的问题。补 keys 单测回归。
- OpenCodeGo 渠道 `ttfb_ms` 60s→30s（config.yaml）：免费端点故障时首包超时是单次尝试成本的大头，flash 模型 30s 足够；需重启网关生效（或面板里改）。
- qoder 渠道按真实 0.5.17 daemon 协议对齐（fake server 之前按网关假设回包，掩盖了这些契约差异）：`daemon.open_session` 的 session id 位于 `control_response` 信封顶层而非 payload；`daemon.list_sessions` 的字段是 `local_session_id`；反向请求（`can_use_tool` / `fetch_job_token`）用 `request.subtype` 而非 `type`；`control_response.error` 必须是字符串（对象会被 strict zod 整帧丢弃、导致 CLI 悬挂）；`daemon.close_session` 从信封读 session_id。修复后 oneshot 才能真正释放会话，多轮会话不再每轮误判失效并重放台账。
- qoder 凭据改走 `daemon.authenticate`：真实 runtime 不读 `QODER_PERSONAL_ACCESS_TOKEN`（只会在派生进程环境里删除它），网关现在从渠道 env 读取 PAT / service account key，显式以 `{type:'accessToken'|'serviceAccount',...}` 认证，失败再回退 `{type:'qodercli'}` 复用本机登录态；认证失败在启动期直接报错，不再等每个任务 502。认证方法与结果经 admin API/面板渠道悬浮提示透出。fake qoder server 同步改成真实协议形状并补认证、会话连续性、close_session 回归。
- qoder fake server 的 state 落盘（`writeFileSync` 非原子）在高负载的全量测试下会被测试读到截断 JSON（`Unexpected end of JSON input`），`qoder.test.ts` 统一改为轮询容错读取。
- OpenAI Chat 输入现在保留 assistant 历史里的 `reasoning_content` 并转发给 openai-compatible 上游（DeepSeek 思考模式的多轮请求要求原样带回，否则 400 `reasoning_content ... must be passed back`）；上游拒绝该字段时沿用既有 400 降级逻辑自动剥离并重试。补 fake 上游回归。
- CodeArts 渠道流式对话一直无输出、最终被客户端取消：IDE 内核（v126.11.1 实测）的 SSE 负载是 `{type, properties}`，与原版/kilo 的 `{type, data}` 不同；网关此前只读 `data`，导致 `message.part.updated` / `session.idle` 全部被静默丢弃，上游实际已生成完整回复，客户端却干等到超时。事件解析现在统一把 `properties` 归一化为 `data`，fake CodeArts server 也改为真实负载格式并补流式回归。
- 事件归一化进一步兼容真实形态：支持 `{directory, payload:{type, properties}}` 信封（最多剥 3 层）、`{type, data}` / `{type, properties}` 混合、`data` 与 `properties` 同时存在；sessionID 现在会从顶层、`data/properties`、`info`、`part`、`message`、`session`、`request`、`form`、`params` 等多处递归提取（深度 4），避免因为换一层包装就整条流静默。补 envelope fake 回归与归一化/脱敏单元测试。
- 提问挂起期间客户端空闲超时掐断连接导致“没法过几小时再回答”：审批/提问挂起时 opencode/zcode 渠道现在周期性发 SSE 心跳注释帧（`: keepalive`，客户端语义忽略但字节不断，间隔 = max(3s, min(15s, 提问上限/8))），`question_timeout_ms` 默认从 10 分钟放宽到 2 小时（config.yaml 里的显式值需手动调整或用新默认重建渠道）。挂起结束/任务终态时心跳停止。
- kilo 渠道审批应答 404（`PermissionNotFoundError`）：任务失败/中断/超时后 kilo 会丢弃未决审批与提问，但网关的挂起项此前只在任务成功路径清理，用户对着死请求点“继续”就拿到裸 502。现在终态路径统一清理挂起项；应答遇到 404 时清除陈旧挂起并返回 410「该审批/提问请求已失效（对应任务已结束或服务端已丢弃），请重新发起对话」。
- kilo 渠道审批/提问应答 400（`Missing key at ["reply"]`）：kilo fork 的 permission reply body 键是 `{ reply }`（SDK 实测枚举 once/always/reject 与原版一致），原版 opencode 是 `{ decision }`；form 在 kilo 下不存在，等价物是 question 路由（`/api/session/:id/question/:requestID/reply`，body 为 `{ answers: [...] }`）。网关按 flavor 分支发送；fake opencode server 按风味严格校验应答 body 并新增 question 路由。
- kilo 渠道对话挂死不执行：kilo fork 的 v1 `POST /api/session/:id/prompt` 只把输入入队（实测仅发 `session.next.prompted` 事件、不调度 agent loop），网关必须改走 v2 `POST /session/:id/message`（parts 形式）触发执行。kilo 的事件流与原版不同（`message.part.updated` 以 part 累积全文推送、`message.updated` 带消息级用量，无 `session.text.delta`/`session.step.ended`），网关按风味差分映射为文本/推理增量并回填用量；synthetic 占位 part 忽略；part 更新对 user 消息同样会发（包含整段注入的系统提示词），按 messageID→role 过滤只透传 assistant 消息，修复“用户提示词被当模型输出流回”的泄漏。fake opencode server 新增 v2 路由与事件流镜像（含 user part 泄漏回归断言）。
- kilo 渠道推理档位探测不到：kilo fork 的 `/api/model` 恒返回空 variants 数组（与原版 opencode 不同），档位实际经会话级 `model.variant` 生效（实测任意 effort 值回显、缺省 `"default"` 即非思考）。网关现在对 kilo 将客户端 `reasoning_effort` 直接映射为会话 variant（小写透传），发现时把 kilo 模型的 `reasoning` 能力标记为 true（否则带 effort 的请求会被能力过滤拦下）。fake opencode server 镜像 kilo 的 variant 回显行为并新增回归测试。
- kilo 渠道会话桥接 400（`Missing key at ["prompt"]`）：kilo fork 的 `/api/session/:id/prompt` 请求体是 `{ prompt }`（SDK 参数表实测：id/prompt/delivery/resume），原版 opencode 是 `{ text, delivery }`；网关按 flavor 分支发送，kilo 不传 `delivery`（追加 prompt 由其内置 prompt-queue 排队）。fake opencode server 按风味严格校验 prompt 请求体，防回归。
- 密钥冷却不再滚雪球：上游明确给出 `Retry-After` 时直接按上游窗口冷却（仍受 `cooldowns.max_ms` 封顶），不再与本地指数退避取 max——修复单 key 渠道在上游限流窗口仅数十秒时本地冷却被连续失败指数放大到分钟级、且 `Retry-After` 永远无法收缩冷却的问题。指数封顶从 `2^5` 收紧为 `2^3`（最多 8 倍基数）。
- 所有渠道冷却耗尽返回 503 时，错误信息附带诊断（本轮重试等待轮数/时长、上游尝试次数），请求台账不再显示误导性的 `attempts: 0`（此前等待循环里真实发生并失败的上游尝试被记账丢失）。
- zcode 渠道 `session/requestRuntimePreferences` 应答改为 `{nativeSearchEnhancementsEnabled: false}`：CLI v0.17.1 对该应答做 strict zod 校验（必填 boolean、拒绝未知键），旧的 `{presentationSurface: 'terminal'}` 会让 `session/create` 永远失败（`ensureReady` ZodError）。fake server 补上同款严格握手作为回归测试。
- zcode worker `waitReady` 不再把「进程退出」产生的拒绝误判为「协议存活→就绪」，启动期崩溃现在会带退出原因直接失败。
- zcode worker 的 stderr 尾部（logTail）透出到 admin API 与面板渠道行悬浮提示，便于排障。

### 说明

- 独立 CLI（app-server 模式）的 Provider Registry 与桌面端内嵌实例不同：桌面端注入自己的凭据库，独立 CLI 只读共享 `~/.zcode/v2/credentials.json`，缺少账号 identity 凭据时所有 `account:*` provider 均 `entitled:false`，任何 `session/create` 模型校验都会失败。需要 CLI 自身完成一次 `zcode login`（浏览器授权写入共享登录态）后账号 provider 才会注册。

## [0.1.0] - 2026-11-20

首个可用版本。

### 新增

- 协议入口：`/v1/chat/completions`（流式/非流式、工具调用）、`/v1/models`、`/v1/messages`（流式/工具、thinking 开关）、`/v1/messages/count_tokens`、`/v1/responses`（流式/非流式、工具调用、`previous_response_id`）。
- 渠道类型：mock、openai-compatible、opencode（CLI 任务级）。
- key 池：轮询、按 401/402/429/5xx/网络错误分级冷却、故障转移、最大尝试次数、全局并发闸、客户端密钥。
- 模型目录：上游 `/models` 与 opencode `/api/model` 自动同步；手工模型优先；别名/通配、黑名单、推理能力推断、上下文窗口回填。
- opencode 桥接：自动拉起或连接已有 serve、worker 池（会话亲和/空闲回收/RSS 预算）、会话账本与增量去重、事件归一化、form/permission 挂起恢复、面板待处理提问。
- 工作区：渠道默认 `workspace`；新增请求头 `x-code2api-workspace` 与 `workspace_roots` 白名单（绝对路径、已存在、真实路径校验）；新会话创建时绑定工作区，已绑定会话换目录返回 400；面板可配置根目录。
- 运行时治理：主动探活、通用额度探针、保活、请求与用量/费用统计、SQLite 持久化、数据库导出（`VACUUM INTO`）。
- 管理面板：渠道/密钥/模型增删改与热加载、模型目录、请求日志、统计、提问处理。
- 运维：`start.cmd`（单实例守卫、缺配置自动生成、先 build 后启动）；`config.example.yaml`；fake/mock 自动化测试。

### 变更

- 渠道表的模型列改为「N 个模型」可展开，避免长模型列表把表格行撑高。
- opencode 模型发现只接受 `type === 'chat'`，过滤旧版配置遗留的空壳免费模型。
- 面板静态资源按请求读取，修改 `public/` 无需重启。

### 说明

- 历史数据默认永久保留：面板时间范围仅影响查询，不删除数据。
- 自动化测试不调用真实上游，不消耗渠道额度。

> AI生成
