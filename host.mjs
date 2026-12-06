/**
 * llm-error-retry — 大模型请求错误「休眠后重试」宿主插件（DSH Profile Bundle 化）。
 *
 * 宿主半始终是**这一个文件**（host.mjs），不再按版本改名。DSH 的模块热重载靠
 * HMR 监视目录：把插件所在目录加入 `hmr.config.root` 后，就地改这个文件即可热重载，
 * 无需再复制成 host.v2.mjs / host.v3.mjs…（旧做法是换文件名绕过 ESM 缓存，代价是
 * 目录里堆满历史版本）。装插件时用包名（dsh-llm-error-retry）而不是文件路径，
 * 让它经 profile 的 node_modules 软链解析到真实目录。
 *
 * 相比 v19（0.20.0）：内置默认配置改为作者当前线上配置——8 条规则均 5s × 5
 * （429 / 400 / msg~finish_reason: error / msg~Provider returned an empty response /
 * TRANSPORT / 524 / msg~病态重复 / TIMEOUT），honorRetryAfterMaxMs 10s、首字超时 90s、
 * notMultimodal.maxNotices 3；代码兜底默认与包内 cordis.patch.yml 同步，新装即按这套规则
 * 工作，不用再手工改补丁行或界面。
 *
 * 0.21.0：**内置默认规则回到列表里**。0.20.x 读到规则文件就整体替换生效集，
 * 于是老部署的 rules.json（只有用户当时存的那几条）把 0.20.0 新写的 8 条默认挡在外面——
 * 它们既不在界面上，也删不掉，看起来像「默认配置丢了」。现在规则文件带 `configVersion`：
 * 读到旧文件（无此字段）就按 `code` 去重把默认补在后面并就地升级；此后列表即权威，
 * 界面删掉一条再保存不会再被补回来；另加「恢复默认规则」一键换回部署默认。
 * 行为由 scripts/selfcheck.mjs 覆盖（真跑 apply() 与配置路由，不只是断言源码字符串）。
 *
 * 0.20.1：修 0.20.0 发布时漏改的 status.json 版本号——它当时写死 '0.19.0'，
 * 于是重载后快照仍报旧版本，把「没热重载」与「版本号忘了改」混成一件事。现在从
 * 同目录 package.json 读，读不到退 'unknown'；scripts/validate.mjs 加了对应断言。
 *
 * 相比 v15：新增「首字超时」（first-token timeout）。请求发出后若在设定时间内没有收到
 * 模型的第一个输出（文本 / 思考 / 工具调用都算输出），判定上游卡死，中断本次请求并按
 * 机器码 TIMEOUT 上报，让下面那套规则引擎接手（有 TIMEOUT 规则就休眠重试，没有就直接
 * 结束本轮并在聊天区显示超时）。
 *   - 为什么需要：宿主 pi-ai 适配器只有「流空闲」watchdog（profile.streamIdleTimeoutMs，
 *     按块间隔计时、由 profile 配置），既不区分「首字还没来」，插件也改不了它。
 *   - 接缝为什么是 llm/stream：它是 waterfall，next() 返回下游真正的流，包一层即可在
 *     「第一次拉取」处起表；请求对象自身被 Object.freeze 且带 markAgentLoopRequest 的
 *     对象身份标记，改写 options.signal 既改不下去、也会弄丢标记。
 *   - 为什么产出**合成 finish chunk**而不是抛异常：从中间件里抛会直接穿出 agent-loop
 *     （llm/src/index.ts 明确「middleware 失败仍抛出」），不经过 request-error 瀑布；
 *     而 finish.kind === 'error' 会走宿主正常失败路径（agent.ts 派发 agent/request-error），
 *     本插件据此重试、UI 据此渲染失败行。
 *   - 已知限制：生成器停在 await 上时 return() 要排队等那个 await，所以「放弃消费」不等于
 *     立刻断开 HTTP 连接；上游会在自身 idle watchdog 或轮次信号 abort 时收尾。
 *   - 只约束 agent 主请求：带 purpose（compaction / session-title）或无 sessionId 的调用
 *     不设超时——压缩中途被打断会伤上下文，标题生成也没必要中断。
 *
 * 相比 v13：服务端 Retry-After 改为**有上限地**采信（honorRetryAfterMaxMs，默认 60s）。
 * 上游对 429 常回 `Retry-After: 3600`（一小时），照做会让会话整小时不动，用户规则里
 * 自己写的休眠时长也被悄悄改写。现在提示只能把等待**调大**、且不超过该上限；超出时
 * 按规则自己的 delayMs 重试，并在事件里记录原始要求与截断原因。上限 0 = 完全忽略提示。
 *
 * 相比 v12：Retry-After 采信上限从补丁行 YAML 挪进 GUI 设置分区（独立输入框，秒级），
 * 保存写入 rules.json 的 honorRetryAfterMaxMs，与规则一起立即生效；文件值优先于补丁行，
 * 坏值只忽略该字段、不连累规则整体。
 *
 * 相比 v11：补上「跨轮自动重启」。v11 的轮内接力已生效（截断后在同一轮里续步），
 * 但当模型在截断过的轮里最终以 stop 说完、轮次仍以粘性的 max-tokens 结束时，
 * goal-round-driver 见到该 reason 会 disarm 当前目标（它源码如此），没有任何人
 * 开下一轮——会话就此中断，直到用户手动发「继续」。实测 session-8c98ee18
 * turn 25（2026-10-11）：31 次轮内接力把任务推进 1.5 小时后，turn/end 粘在
 * max-tokens 上，goal  disarm，闲置 65 分钟等人工。v12 在 turn/end=max-tokens 且
 * 该轮确有实质推进（有工具调用或新增文本 >40 字）时，自动 followup(「继续」)
 * 开启新轮；连续重启上限 restartTurns（默认 10，正常收尾即清零），无推进则停，
 * 防止模型只会复读「继续」时空转。
 *
 * 相比 v10：把两类接力分开计数。v10 让「截断续写」与「工具步接力」共用 maxContinues
 * 上限并共用 delayMs 休眠；但工具步接力不是额外重试，只是把宿主本来就会做的那一步补
 * 回来（宿主对普通轮的工具循环既无次数上限也不休眠），真实 agentic 轮常有几十上百步
 * 工具调用，共用预算会在第 5 步后把工具结果永远卡在对话外面。v11 中 maxContinues 只
 * 约束「截断→续写→又截断」，工具步接力无上限、零休眠。
 *
 * 相比 v9：修正「输出截断自动继续」只接力一步就停的问题。v9 在 agent/turn-stopping 里
 * 读的是「最后一步」的 finish；而被截断那一步之后，模型通常还会正常完成一步（执行工具
 * 调用），于是 finishKind 变成 'tool-calls'，续写条件再也满足不了，轮次以 max-tokens
 * 收尾、那一步的工具结果也永远不会回到模型。改为：上一步被截断（max-tokens），
 * 或上一步刚执行完工具调用、模型还欠一个回答（tool-calls）就继续接力，直到模型自己
 * 说完（stop）。续写预算仍按轮累计，不随步重置。
 *
 * 相比 v8：新增「输出截断自动继续」——模型达到输出 token 上限被截断时，自动注入一条
 * 提示让模型接着输出，无需人工发送「继续」。
 *   - 为什么不走 agent/request-error：max-tokens 不是失败。pi-ai 把它映射成
 *     { kind: 'max-tokens' }（llm-pi-ai/src/stream.ts），agent-loop 收到后把 step
 *     结算为 StepEndReason（agent.ts），而 request-error 瀑布只在 error/aborted 时触发，
 *     所以任何规则码都命中不了它。
 *   - 为什么必须在 turn-stopping 接力：宿主的 turnEnds 对 max-tokens 是粘性的
 *     （agent.ts「once any step hits the ceiling, later steps that complete normally
 *     must not downgrade the turn outcome」）。一旦粘住，宿主在每个后续 step 收尾时都会
 *     派发 turn-stopping，并在没人投递新 step 时 break——普通「工具调用后自动继续」
 *     正是在这里失效的。插件在这里补回宿主本该做的判断。
 *   - 实现：agent/assistant-stream 记录每个 agent 最近一步的 finish，agent/turn-stopping
 *     需要接力时 agent.steer(...) 追加一步——与 agent-loop 自身的 /loop 模式
 *     （其 turn-stopping 测试）同一个钩子。
 *   - 防跑飞：每轮「截断→续写→又截断」以 maxContinues 次封顶；续写若没有写出任何
 *     新文本（模型在同一位置原地空转），立即停止并记录会话事件。工具步接力不受此限。
 *
 * 相比 v7：重试链序号不再记在进程内存里（换个会话就读不出「第几次」），改为从会话
 * 日志续——扫同一 session 已持久化的 llm/retry-started 事件得出链号与 retryId，
 * 会话因此可以被正常打开、重放。
 *
 * 0.23.0（本版）：新增「空响应幽灵文案」剥离（config.emptyResponseGhost）。上游网关
 * （crowllm/逆向 DeepSeek 网页链路实测）偶尔把「模型空转」占位文案当正文回：正常
 * finish + usage 收尾之后，追加一条 content='The model returned an empty response.
 * Please retry.'（有时不带尾句）的 delta。这句话作为**成功响应的正文**到达——
 * stopReason 非 error，pi-ai 内置重试（只对 error 生效）与 request-error 瀑布都够不着；
 * pi-ai 的 EMPTY_RESPONSE 判定（mapStopReason）只认「stop 且无内容块」，有这句占位
 * 文本就判不上，于是它被存进对话、占位话术学进上下文。处置在 llm/stream 层：文本块
 * 整块缓冲到 block-end 按全文逐字判定（幽灵可能分多个增量到达），命中即整块丢弃；
 * 剥离后整步无内容且 finish 为 stop/tool-calls 时合成 EMPTY_RESPONSE 错误 finish，
 * 走宿主失败路径交给规则引擎（默认规则含 `EMPTY_RESPONSE` 5s×5）。保留了工具调用时
 * 只剥文本不合成——工具循环照常回喂，不耗重试预算。判定是逐字精确匹配，模型自己
 * 复述这类句子不会被剥。关掉它（enabled: false）退回原样透传。
 *
 * 0.22.0：新增「思考陷入病态重复」的可配置回复内容（config.reasoningLoop）。
 * 适配器的思考循环守卫（dsh-providers-hub 的 sse loop guard）以机器码 REASONING_LOOP
 * 中止本轮时，先把一条可编辑的提示追加进会话（说明上一轮那段推理在打转、要换一种思路），
 * 再照常按规则决定是否原地重试；同一条链上注入到 maxNotices 之后不再重试，直接放行给
 * 下游路由换模型（model-failover 对退化类失败的处置就是换模型）。关掉它退回纯规则行为：
 * 由 msg~病态重复 / REASONING_LOOP 这类规则码自己决定重试次数与休眠。
 *
 * 配置来源（高→低）：<数据目录>/rules.json（界面保存）→ 补丁行 config.rules → 代码兜底默认（8 条规则 5s×5）。
 * 界面：GUI「设置」→「LLM 错误重试」；备用页 http://127.0.0.1:3080/llm-error-retry
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'llm-error-retry'
export const inject = ['timer', 'agents', 'sessions']

/**
 * 本插件版本，写进 status.json 供「活进程到底加载了哪一版」取证。
 * 从同目录 package.json 读，避免发布时手工同步漏改（0.20.0 就漏过一次，
 * status.json 一直报 0.19.0，把「没热重载」和「版本号没改」混成同一个现象）。
 * 读不到时退回 'unknown'：版本号只用于诊断，不能让插件因此起不来。
 */
const PLUGIN_VERSION = (() => {
  try {
    const manifest = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'package.json'), 'utf8'))
    return typeof manifest.version === 'string' && manifest.version.trim() !== '' ? manifest.version : 'unknown'
  } catch {
    return 'unknown'
  }
})()

/**
 * 规则文件格式版本。1（缺省）= 0.20.x 及更早写出的文件，里面只有用户自己加/改过的规则；
 * 2 = 完整列表，文件里有什么就生效什么。
 *
 * 为什么要这个标记：0.20.x 的 `loadRulesFile()` 一旦发现文件存在就**整体替换**生效规则集，
 * 于是更早版本保存过的 rules.json（只有当时那几条）会把 0.20.x 新写的 8 条内置默认完全
 * 挡在外面——它们既不在界面上，也删不掉，用户看到的是「默认配置凭空消失」。
 * 2 号文件由本版本首次读到 1 号文件时合并写出（见 `mergeRulesWithDefaults`），此后
 * 列表即权威：删掉一条再保存，它不会再被内置默认复活。
 */
const CONFIG_VERSION = 2

/** 内置默认规则（与包内 cordis.patch.yml 同步）：一律 5 秒 × 5 次休眠重试。 */
export const DEFAULT_RULES = [
  { code: '429', delayMs: 5_000, maxRetries: 5 },
  { code: '400', delayMs: 5_000, maxRetries: 5 },
  { code: 'msg~finish_reason: error', delayMs: 5_000, maxRetries: 5 },
  { code: 'msg~Provider returned an empty response', delayMs: 5_000, maxRetries: 5 },
  { code: 'TRANSPORT', delayMs: 5_000, maxRetries: 5 },
  { code: '524', delayMs: 5_000, maxRetries: 5 },
  { code: 'msg~病态重复', delayMs: 5_000, maxRetries: 5 },
  { code: 'TIMEOUT', delayMs: 5_000, maxRetries: 5 },
  { code: 'EMPTY_RESPONSE', delayMs: 5_000, maxRetries: 5 },
]
const MIN_DELAY_MS = 100
/** 规则 delayMs 与 maxTokens.delayMs 的允许上限（配置校验用）。 */
const MAX_DELAY_MS = 3_600_000
const MAX_RETRIES_LIMIT = 1000
const EVENT_LOG_LIMIT = 20
const UI_PATH = '/llm-error-retry'
/**
 * 服务端 Retry-After 高于规则 delayMs 时，最多允许推迟多久再试。
 * 默认 10s：上游常回 `Retry-After: 3600`（一小时），照做会让会话整小时不动，
 * 而用户设规则时的意图是「自己定节奏」。调大（最大 1h）表示更顺从服务端。
 */
const DEFAULT_HONOR_RETRY_AFTER_MAX_MS = 10_000
/**
 * 首字超时：请求发出后多久还没收到模型的第一个输出 chunk 就判定卡死。
 * 默认 90s 且默认开启——正常模型不会一分半说不出一个字，而卡死的请求可以挂到天亮。
 */
const DEFAULT_FIRST_TOKEN_TIMEOUT = { enabled: true, timeoutMs: 90_000 }
/** 首字超时的允许范围：太小会把排队/长思考误判成卡死。 */
const MIN_FIRST_TOKEN_TIMEOUT_MS = 1_000
const MAX_FIRST_TOKEN_TIMEOUT_MS = 3_600_000
/** 算作「模型已经开口」的 chunk：文本、思考、工具调用增量都算输出。 */
const FIRST_TOKEN_CHUNKS = new Set(['text-delta', 'reasoning-delta', 'tool-call-delta'])
/**
 * 上游把「模型空转」占位文案当正文回（0.23.0 新增，见文件头）。crowllm/逆向 DeepSeek
 * 网页链路实测（2026-12-04）：finish_reason=tool_calls + usage 正常收尾之后，追加一条
 * content='The model returned an empty response. Please retry.' 的 delta（有时不带
 * 尾句），这句话作为**成功响应的正文**到达——stopReason 非 error，pi-ai 内置重试与
 * request-error 瀑布都够不着；pi-ai 的 EMPTY_RESPONSE 判定（mapStopReason）只认
 * 「stop 且无内容块」，有这句占位文本就判不上，于是它被存进对话、占位话术学进上下文。
 * 逐字匹配（trim + 小写）这些已知话术；不在清单里的模型输出一律不动——宁可漏放一次
 * 占位，不误伤真内容（模型自己复述这类句子不会被剥）。
 */
const GHOST_TEXTS = new Set([
  'the model returned an empty response. please retry.',
  'the model returned an empty response.',
])
/** 空响应幽灵文案的判定与处置配置：enabled 剥离开关；synthetic 剥离后整步无内容时合成 EMPTY_RESPONSE 错误。 */
const DEFAULT_EMPTY_RESPONSE_GHOST = { enabled: true, synthetic: true }
/**
 * 「当前模型不支持多模态」失败的兜底：不把这次失败直接抛给用户。
 * 处置两步，都在本轮内完成，轮次继续跑而不是以 error 收尾：
 *   1. 把当前请求里还没省略的图片标记为 `offloaded`（与宿主 compaction-image-offload
 *      共用同一份持久决定 `image/offload`），请求装配随即把它们投影成一段说明文字
 *      （含只读路径），重发时请求里不再有图片字节；
 *   2. 追加一条模型可见的自动提示，告诉模型图片用不了、改用文字或工具返回的描述继续。
 * 两步都成功就地返回 retry（同一步重发）：模型看到的是「没有图片 + 一句说明」的请求。
 *   - 为什么要先省略图片再重试：图片字节还在时换个口气重发必然同样失败，白烧一步。
 *   - 省略只影响模型可见的请求；人类对话里用户贴的原图仍在（surface 替换是模型侧的）。
 *   - 找不到可省略的图片（例如图片来自请求外部）时退回旧行为：只注入提示并放行给下游，
 *     model-failover 会把该模型标记为失败、换成组内支持多模态的模型。
 *   - maxNotices 限制每轮最多注入几条，防止模型被判定失败后仍被反复路由回来。
 */
const DEFAULT_NOT_MULTIMODAL = {
  enabled: true,
  offloadImages: true,
  maxNotices: 3,
  text: '【自动提示】上一条请求没有送达：当前模型不支持多模态（图片）输入，请求里的图片已替换为占位说明。请不要依赖图片，改用文字、坐标、文件内容或工具返回的文字描述继续当前任务；确实需要看图时，请切换到支持多模态的模型。',
}
/** 每轮最多注入几条提示的上限。 */
const MAX_NOTICES_LIMIT = 10
/** 上游「模型不支持多模态」的文案判定（各网关措辞略有差异，只认核心短语）。 */
const NOT_MULTIMODAL_PATTERN = /not[\s_-]*multimodal/i
/** 自动提示消息的来源标记（区分人工输入与插件注入）。 */
const NOTICE_SOURCE = 'llm-error-retry-notice'
/** 自动续写注入消息的来源标记（区分人工输入与插件注入）。 */
const CONTINUATION_SOURCE = 'llm-error-retry-continuation'

/**
 * 「思考陷入病态重复」的处置：模型没坏，坏的是这一段推理在原地打转。直接报错等于把
 * 一次可以自己纠正的退化丢给用户，所以先把一条**可配置**的提示追加进会话（告诉模型
 * 上一轮在重复、换一种思路），再交给规则引擎决定要不要原地重试。
 * maxNotices 是每条链的注入上限：注入完仍然重复，说明换提示也救不回来，交给下游路由
 * 换模型比再烧几遍延时有用。
 */
const DEFAULT_REASONING_LOOP = {
  enabled: true,
  maxNotices: 1,
  text: '【自动提示】上一轮思考陷入重复（同一段推理反复出现）已被中止——这不是任务完成，也不是输出长度上限。请换一种思路，不要重复刚才那段推理，直接推进任务；若再次陷入同一种循环，会改由其它模型继续。',
}
/** 「思考重复」提示的来源标记（区分人工输入与插件注入）。 */
const LOOP_NOTICE_SOURCE = 'llm-error-retry-loop-notice'
/** 适配器给「思考陷入病态重复」的机器码（dsh-providers-hub 的 sse loop guard）。 */
const REASONING_LOOP_CODE = 'REASONING_LOOP'
/**
 * 病态重复的文案判据。机器码可能被中间层改写成 UNKNOWN（AggregateError、别家路由的
 * 门面转发），而报文里那句「病态重复」带不走，所以两条都认。
 */
const REASONING_LOOP_PATTERN = /病态重复|思考(?:陷入|.{0,6})重复|repetitive reasoning|degenerat(?:e|ion) loop/i

const DEFAULT_MAX_TOKENS = {
  enabled: true,
  text: '继续',
  maxContinues: 5,
  delayMs: 3000,
  restartTurns: 10,
  restartDelayMs: 1200,
}
const MAX_CONTINUES_LIMIT = 50
/** 跨轮重启判「有实质推进」的最低新增文本字数。 */
const RESTART_PROGRESS_MIN_CHARS = 40

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 日志与状态文件里的 agent 短名：session-<uuid> 只截前 8 位会只剩 "session-"，无法区分。 */
function shortId(agentId) {
  const text = String(agentId)
  const stripped = text.startsWith('session-') ? text.slice(8) : text
  return stripped.slice(0, 8)
}

/**
 * 从会话日志推导同一策略链已有的最大 retry 与 retryId。
 *
 * 读侧（session-format-v3-to-v4 的 relationships）要求同一
 * (turn, step, provider, policyKey) 链上 retryId 恒定、retry 严格 +1。内存计数一旦归零
 * （agent/disposed、进程重建、epoch 变化、规则保存后清空）就会把同一条链重新写成
 * retry=1 + 新 retryId，整个会话因此打不开，只能从日志本身续号。
 *
 * @param session - 本次请求所属的会话（日志是唯一的持久事实来源）。
 * @param turn - 当前轮次。
 * @param step - 当前步。
 * @param provider - 当前请求的 provider。
 * @param policyKey - 本插件写出的策略键（含规则码）。
 * @returns 该链已有的 retry（无则 0）、retryId（无则 undefined），以及日志是否读得到。
 *   readable=false 时调用方不得写 llm/retry：续不上号就会写坏重试链。
 */
function deriveRetryChain(session, turn, step, provider, policyKey) {
  let retry = 0
  let retryId
  let events
  try {
    events = session.ownEvents()
  } catch (error) {
    // 读不到日志就没法续号：调用方据此**不写**会话事件，否则会重演本函数要防的
    // 「同一条链重新从 retry=1 开始」，整个会话因此打不开。
    return { retry, retryId, readable: false, reason: String((error && error.message) || error) }
  }
  for (const event of events) {
    if (event === null || typeof event !== 'object' || event.type !== 'llm/retry') continue
    const data = event.data
    if (data === null || typeof data !== 'object') continue
    if (data.turn !== turn || data.step !== step) continue
    if (String(data.provider) !== String(provider) || data.policyKey !== policyKey) continue
    if (typeof data.retry === 'number' && Number.isFinite(data.retry) && data.retry > 0) retry = data.retry
    if (typeof data.retryId === 'string' && data.retryId.length > 0) retryId = data.retryId
  }
  return { retry, retryId, readable: true }
}

/** Parse one rule code string into its matcher shape. */
function parseRuleCode(code) {
  // `msg~` 是显式前缀，先于 '=' 判定：`msg~a=b` 取整个 "a=b" 作子串，
  // 而字段值里的 '~'（type=rate~limit）不受影响。
  if (/^msg~/i.test(code)) {
    const text = code.slice(4).trim()
    if (!text) return undefined
    return { kind: 'message', text: text.toLowerCase() }
  }
  const eq = code.indexOf('=')
  if (eq >= 0) {
    const field = code.slice(0, eq).trim()
    const value = code.slice(eq + 1).trim()
    if (!field || !value) return undefined
    return { kind: 'field', field, value }
  }
  if (/^[0-9]+$/.test(code)) return { kind: 'numeric', digits: code }
  return { kind: 'machine', tag: code.toUpperCase() }
}

function normalizeCode(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string') return value.trim()
  return ''
}

/**
 * Validate one `maxTokens` configuration segment for output-truncation continuation.
 * @param {unknown} input - raw `config.maxTokens` from the patch row.
 * @returns {{ enabled: boolean, text: string, maxContinues: number, delayMs: number, restartTurns: number, restartDelayMs: number }} a resolved config.
 * @throws {Error} when a supplied value is of the wrong type or out of range.
 */
export function validateMaxTokens(input) {
  if (input === undefined || input === null) return { ...DEFAULT_MAX_TOKENS }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('llm-error-retry: maxTokens must be an object of { enabled, text, maxContinues, delayMs, restartTurns, restartDelayMs }')
  }
  const enabled = input.enabled === undefined ? DEFAULT_MAX_TOKENS.enabled : input.enabled
  if (typeof enabled !== 'boolean') throw new Error('llm-error-retry: maxTokens.enabled must be a boolean')
  const text = input.text === undefined || input.text === null ? DEFAULT_MAX_TOKENS.text : String(input.text)
  if (text.trim().length === 0) throw new Error('llm-error-retry: maxTokens.text must be non-empty')
  const maxContinues = input.maxContinues === undefined
    ? DEFAULT_MAX_TOKENS.maxContinues
    : Number(input.maxContinues)
  if (!Number.isInteger(maxContinues) || maxContinues < 0 || maxContinues > MAX_CONTINUES_LIMIT) {
    throw new Error(`llm-error-retry: maxTokens.maxContinues must be an integer 0..${MAX_CONTINUES_LIMIT}`)
  }
  const delayMs = input.delayMs === undefined ? DEFAULT_MAX_TOKENS.delayMs : Number(input.delayMs)
  if (!Number.isFinite(delayMs) || delayMs < 0 || delayMs > MAX_DELAY_MS) {
    throw new Error(`llm-error-retry: maxTokens.delayMs must be a number within 0..${MAX_DELAY_MS}`)
  }
  const restartTurns = input.restartTurns === undefined
    ? DEFAULT_MAX_TOKENS.restartTurns
    : Number(input.restartTurns)
  if (!Number.isInteger(restartTurns) || restartTurns < 0 || restartTurns > MAX_CONTINUES_LIMIT) {
    throw new Error(`llm-error-retry: maxTokens.restartTurns must be an integer 0..${MAX_CONTINUES_LIMIT}`)
  }
  const restartDelayMs = input.restartDelayMs === undefined ? DEFAULT_MAX_TOKENS.restartDelayMs : Number(input.restartDelayMs)
  if (!Number.isFinite(restartDelayMs) || restartDelayMs < 0 || restartDelayMs > MAX_DELAY_MS) {
    throw new Error(`llm-error-retry: maxTokens.restartDelayMs must be a number within 0..${MAX_DELAY_MS}`)
  }
  return { enabled, text, maxContinues, delayMs, restartTurns, restartDelayMs }
}

/**
 * Build one identified user message asking the model to continue its truncated output.
 * Branded ids are type-level only, so a hand-built message satisfies the Session contract.
 * @param {string} text - continuation prompt content.
 * @returns {{ id: string, role: 'user', content: Array<{ type: 'text', text: string }>, source: { kind: string } }} the message.
 */
function createContinuationMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: CONTINUATION_SOURCE },
  })
}

/**
 * Validate the `honorRetryAfterMaxMs` deployment setting.
 * @param {unknown} input - raw value from the patch row.
 * @returns {number} the accepted cap in milliseconds.
 * @throws {Error} when the value is not a finite number in range.
 */
export function validateHonorRetryAfter(input) {
  if (input === undefined || input === null) return DEFAULT_HONOR_RETRY_AFTER_MAX_MS
  const value = Number(input)
  if (!Number.isFinite(value) || value < 0 || value > MAX_DELAY_MS) {
    throw new Error(`llm-error-retry: honorRetryAfterMaxMs must be a number within 0..${MAX_DELAY_MS}`)
  }
  return value
}

/**
 * Validate the `firstTokenTimeout` deployment setting.
 * @param {unknown} input - raw value from the patch row or rules file.
 * @returns {{ enabled: boolean, timeoutMs: number }} a resolved setting.
 * @throws {Error} when a supplied value is of the wrong type or out of range.
 */
export function validateFirstTokenTimeout(input) {
  if (input === undefined || input === null) return { ...DEFAULT_FIRST_TOKEN_TIMEOUT }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('llm-error-retry: firstTokenTimeout must be an object of { enabled, timeoutMs }')
  }
  const enabled = input.enabled === undefined ? DEFAULT_FIRST_TOKEN_TIMEOUT.enabled : input.enabled
  if (typeof enabled !== 'boolean') throw new Error('llm-error-retry: firstTokenTimeout.enabled must be a boolean')
  const timeoutMs = input.timeoutMs === undefined ? DEFAULT_FIRST_TOKEN_TIMEOUT.timeoutMs : Number(input.timeoutMs)
  if (!Number.isFinite(timeoutMs) || timeoutMs < MIN_FIRST_TOKEN_TIMEOUT_MS || timeoutMs > MAX_FIRST_TOKEN_TIMEOUT_MS) {
    throw new Error(`llm-error-retry: firstTokenTimeout.timeoutMs must be a number within ${MIN_FIRST_TOKEN_TIMEOUT_MS}..${MAX_FIRST_TOKEN_TIMEOUT_MS}`)
  }
  return { enabled, timeoutMs }
}

/**
 * Validate the `emptyResponseGhost` deployment setting.
 * @param {unknown} input - raw value from the patch row or rules file.
 * @returns {{ enabled: boolean, synthetic: boolean }} a resolved setting.
 * @throws {Error} when a supplied value is of the wrong type.
 */
export function validateEmptyResponseGhost(input) {
  if (input === undefined || input === null) return { ...DEFAULT_EMPTY_RESPONSE_GHOST }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('llm-error-retry: emptyResponseGhost must be an object of { enabled, synthetic }')
  }
  const enabled = input.enabled === undefined ? DEFAULT_EMPTY_RESPONSE_GHOST.enabled : input.enabled
  if (typeof enabled !== 'boolean') throw new Error('llm-error-retry: emptyResponseGhost.enabled must be a boolean')
  const synthetic = input.synthetic === undefined ? DEFAULT_EMPTY_RESPONSE_GHOST.synthetic : input.synthetic
  if (typeof synthetic !== 'boolean') throw new Error('llm-error-retry: emptyResponseGhost.synthetic must be a boolean')
  return { enabled, synthetic }
}

/**
 * Validate the `notMultimodal` deployment setting.
 * @param {unknown} input - raw value from the patch row or rules file.
 * @returns {{ enabled: boolean, offloadImages: boolean, maxNotices: number, text: string }} a resolved setting.
 * @throws {Error} when a supplied value is of the wrong type or out of range.
 */
export function validateNotMultimodal(input) {
  if (input === undefined || input === null) return { ...DEFAULT_NOT_MULTIMODAL }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('llm-error-retry: notMultimodal must be an object of { enabled, offloadImages, maxNotices, text }')
  }
  const enabled = input.enabled === undefined ? DEFAULT_NOT_MULTIMODAL.enabled : input.enabled
  if (typeof enabled !== 'boolean') throw new Error('llm-error-retry: notMultimodal.enabled must be a boolean')
  const offloadImages = input.offloadImages === undefined ? DEFAULT_NOT_MULTIMODAL.offloadImages : input.offloadImages
  if (typeof offloadImages !== 'boolean') throw new Error('llm-error-retry: notMultimodal.offloadImages must be a boolean')
  const maxNotices = input.maxNotices === undefined ? DEFAULT_NOT_MULTIMODAL.maxNotices : Number(input.maxNotices)
  if (!Number.isInteger(maxNotices) || maxNotices < 1 || maxNotices > MAX_NOTICES_LIMIT) {
    throw new Error(`llm-error-retry: notMultimodal.maxNotices must be an integer within 1..${MAX_NOTICES_LIMIT}`)
  }
  const text = input.text === undefined ? DEFAULT_NOT_MULTIMODAL.text : input.text
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('llm-error-retry: notMultimodal.text must be a non-empty string')
  }
  return { enabled, offloadImages, maxNotices, text }
}

/**
 * Validate the `reasoningLoop` deployment setting.
 * @param {unknown} input - raw value from the patch row or rules file.
 * @returns {{ enabled: boolean, maxNotices: number, text: string }} a resolved setting.
 * @throws {Error} when a supplied value is of the wrong type or out of range.
 */
export function validateReasoningLoop(input) {
  if (input === undefined || input === null) return { ...DEFAULT_REASONING_LOOP }
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('llm-error-retry: reasoningLoop must be an object of { enabled, maxNotices, text }')
  }
  const enabled = input.enabled === undefined ? DEFAULT_REASONING_LOOP.enabled : input.enabled
  if (typeof enabled !== 'boolean') throw new Error('llm-error-retry: reasoningLoop.enabled must be a boolean')
  const maxNotices = input.maxNotices === undefined ? DEFAULT_REASONING_LOOP.maxNotices : Number(input.maxNotices)
  if (!Number.isInteger(maxNotices) || maxNotices < 1 || maxNotices > MAX_NOTICES_LIMIT) {
    throw new Error('llm-error-retry: reasoningLoop.maxNotices must be an integer within 1..' + MAX_NOTICES_LIMIT)
  }
  const text = input.text === undefined ? DEFAULT_REASONING_LOOP.text : input.text
  if (typeof text !== 'string' || text.trim().length === 0) {
    throw new Error('llm-error-retry: reasoningLoop.text must be a non-empty string')
  }
  return { enabled, maxNotices, text }
}

/**
 * 判断一次失败是不是「当前模型不支持多模态」。
 * @param {unknown} failure - the normalized LlmFailure carried by the event.
 * @returns {boolean} true when the upstream rejected the request for lack of multimodal support.
 */
function isNotMultimodalFailure(failure) {
  if (failure === null || typeof failure !== 'object') return false
  const message = typeof failure.message === 'string' ? failure.message : ''
  return NOT_MULTIMODAL_PATTERN.test(message)
}

/**
 * 判断一次失败是不是「思考陷入病态重复」。
 * @param {unknown} failure - the normalized LlmFailure carried by the event.
 * @returns {boolean} true when the model's reasoning was aborted as repetitive.
 */
function isReasoningLoopFailure(failure) {
  if (failure === null || typeof failure !== 'object') return false
  if (String(failure.code ?? '').toUpperCase() === REASONING_LOOP_CODE) return true
  const message = typeof failure.message === 'string' ? failure.message : ''
  return REASONING_LOOP_PATTERN.test(message)
}

/**
 * Validate a rule list.
 * @param {unknown} input - raw `rules` array from the patch row, rules file, or the UI.
 * @returns {Array<{ code: string, tag: string, delayMs: number, maxRetries: number, match: object }>} rules with their parsed matchers.
 * @throws {Error} when an entry is malformed, duplicated, or out of range.
 */
export function validateRules(input) {
  if (input !== undefined && !Array.isArray(input)) throw new Error('llm-error-retry: rules must be an array of { code, delayMs, maxRetries }')
  const out = []
  const seen = new Set()
  for (const [index, raw] of (input ?? []).entries()) {
    if (raw === null || typeof raw !== 'object') {
      throw new Error(`llm-error-retry: rules[${index}] must be an object with { code, delayMs, maxRetries }`)
    }
    const code = normalizeCode(raw.code)
    if (!code) throw new Error(`llm-error-retry: rules[${index}].code must be non-empty (e.g. 429 / RATE_LIMIT / code=insufficient_quota)`)
    const match = parseRuleCode(code)
    if (match === undefined) throw new Error(`llm-error-retry: rule "${code}": the "msg~…" and "field=value" forms need a non-empty value after the marker`)
    const tag = code.toUpperCase()
    if (seen.has(tag)) throw new Error(`llm-error-retry: duplicate rule code: ${code}`)
    seen.add(tag)
    const delayMs = Number(raw.delayMs)
    if (!Number.isFinite(delayMs) || delayMs < MIN_DELAY_MS || delayMs > MAX_DELAY_MS) {
      throw new Error(`llm-error-retry: rule "${code}": delayMs must be a number within ${MIN_DELAY_MS}..${MAX_DELAY_MS}`)
    }
    const maxRetries = Number(raw.maxRetries)
    if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_RETRIES_LIMIT) {
      throw new Error(`llm-error-retry: rule "${code}": maxRetries must be an integer 0..${MAX_RETRIES_LIMIT}`)
    }
    out.push({ code, tag, delayMs, maxRetries, match })
  }
  return out
}

/**
 * 把内置默认规则补到一份旧格式（`configVersion` 不是 2）的规则集后面。
 *
 * 只按 `code` 去重：用户自己配过同一个错误码就以用户的为准（连同它的 delayMs 与
 * maxRetries），默认的那条不再出现。顺序保持「用户的在前、补进来的在后」——`matchAgainst`
 * 按顺序取第一条命中，把默认塞到前面会改变用户已有规则的优先级。
 *
 * 这两个入参都必须是 `validateRules` 的产物（带 `tag` 与 `match`）。
 * @param {Array<object>} fileRules - validated rules read from the rules file.
 * @param {Array<object>} defaults - validated built-in default rules.
 * @returns {{ rules: Array<object>, added: string[] }} merged list plus the codes appended.
 */
export function mergeRulesWithDefaults(fileRules, defaults) {
  const seen = new Set(fileRules.map((rule) => rule.tag))
  const merged = [...fileRules]
  const added = []
  for (const rule of defaults) {
    if (seen.has(rule.tag)) continue
    seen.add(rule.tag)
    merged.push(rule)
    added.push(rule.code)
  }
  return { rules: merged, added }
}

function scalarEq(actual, value) {
  return (typeof actual === 'string' || typeof actual === 'number' || typeof actual === 'boolean')
    && String(actual) === value
}

function fieldHit(field, value, failure, message) {
  if (scalarEq(failure[field], value)) return true
  const jsonStart = message.indexOf('{')
  const jsonEnd = message.lastIndexOf('}')
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(message.slice(jsonStart, jsonEnd + 1))
      if (parsed !== null && typeof parsed === 'object' && scalarEq(parsed[field], value)) return true
    } catch {}
  }
  try {
    return new RegExp('"' + escapeRegExp(field) + '"\\s*:\\s*"?' + escapeRegExp(value) + '"?').test(message)
  } catch {
    return false
  }
}

function matchAgainst(rules, failure) {
  if (failure === null || typeof failure !== 'object') return undefined
  const code = typeof failure.code === 'string' ? failure.code : ''
  const upperCode = code.toUpperCase()
  const message = typeof failure.message === 'string' ? failure.message : ''
  for (const rule of rules) {
    if (rule.match.kind === 'field') {
      if (fieldHit(rule.match.field, rule.match.value, failure, message)) return rule
    } else if (rule.match.kind === 'numeric') {
      const digits = rule.match.digits
      if (typeof failure.status === 'number' && String(failure.status) === digits) return rule
      if (upperCode === digits || upperCode === 'HTTP_' + digits) return rule
      if (new RegExp('\\b' + digits + '\\b').test(message)) return rule
    } else if (rule.match.kind === 'message') {
      if (message.toLowerCase().includes(rule.match.text)) return rule
    } else if (upperCode === rule.match.tag) {
      return rule
    }
  }
  return undefined
}

function describeFailure(failure) {
  const code = typeof failure.code === 'string' && failure.code ? failure.code : 'UNKNOWN'
  return typeof failure.status === 'number' ? `${code} (HTTP ${failure.status})` : code
}

/** Detach a serializable LlmFailure snapshot (scalars only, message bounded) for the durable session event. */
function snapshotFailure(failure) {
  const message = typeof failure.message === 'string' && failure.message.length > 0
    ? failure.message.slice(0, 400)
    : 'llm request failed'
  const code = typeof failure.code === 'string' && failure.code.length > 0 ? failure.code : 'UNKNOWN'
  return {
    message,
    code,
    ...typeof failure.status === 'number' ? { status: failure.status } : {},
    ...typeof failure.providerRetryAfterMs === 'number' && Number.isFinite(failure.providerRetryAfterMs)
      ? { providerRetryAfterMs: failure.providerRetryAfterMs } : {},
    ...typeof failure.requestId === 'string' && failure.requestId.length > 0
      ? { requestId: failure.requestId } : {},
  }
}

/**
 * 把一份值嵌进备用页的内联脚本。
 *
 * 直接 `JSON.stringify` 不够：字符串里的 `</script>` 会提前终止脚本块，U+2028/U+2029
 * 在旧引擎里是非法换行。这两类转义后 JSON 语义不变，脚本块也不会被截断。
 * @param {unknown} value - the value to embed as a JavaScript literal.
 * @returns {string} a JSON literal safe inside an inline script block.
 */
function embedJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

/**
 * 渲染备用配置页。
 * @param {Array<{ code: string, delayMs: number, maxRetries: number }>} defaults - deployment default rules for the reset button.
 * @returns {string} the full HTML document.
 */
function renderPage(defaults, loopDefaults = DEFAULT_REASONING_LOOP) {
  return `<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>LLM 错误重试配置</title>
<style>
  :root { color-scheme: dark light; }
  body { font: 14px/1.6 system-ui, "Segoe UI", "Microsoft YaHei", sans-serif; margin: 0; padding: 24px; background: #14161a; color: #e6e6e6; }
  h1 { font-size: 18px; margin: 0 0 4px; }
  .sub { opacity: .65; font-size: 12px; margin-bottom: 16px; }
  table { border-collapse: collapse; width: 100%; max-width: 820px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid rgba(255,255,255,.08); }
  th { font-size: 12px; opacity: .7; font-weight: 500; }
  input[type=text], input[type=number] { background: rgba(255,255,255,.07); color: inherit; border: 1px solid rgba(255,255,255,.18); border-radius: 6px; padding: 4px 8px; font: inherit; width: 100%; box-sizing: border-box; }
  input[type=number] { width: 110px; }
  button { background: rgba(120,160,255,.18); color: #cfe0ff; border: 1px solid rgba(120,160,255,.4); border-radius: 6px; padding: 5px 14px; font: inherit; cursor: pointer; }
  button:hover { background: rgba(120,160,255,.3); }
  button.primary { background: #2f6feb; color: #fff; border-color: #2f6feb; }
  button.link { background: none; border: none; color: #ff9f9f; padding: 4px 8px; }
  .toolbar { display: flex; gap: 10px; margin: 14px 0; align-items: center; flex-wrap: wrap; }
  .notice { font-size: 13px; min-height: 20px; }
  .ok { color: #7cc36f; } .err { color: #ff7b72; } .warn { color: #e3b341; }
  .meta { font-size: 12px; opacity: .6; margin-bottom: 6px; }
  ul.events { list-style: none; padding: 0; margin: 4px 0 0; max-width: 820px; font-size: 12px; opacity: .85; }
  ul.events li { padding: 2px 0; border-bottom: 1px dashed rgba(255,255,255,.06); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .hint { max-width: 820px; font-size: 12px; opacity: .6; margin-top: 8px; }
  .settings { max-width: 820px; margin-top: 18px; padding: 12px 14px; border: 1px solid rgba(255,255,255,.1); border-radius: 8px; }
  .settings-title { font-size: 13px; font-weight: 600; margin-bottom: 8px; }
  .settings-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  .settings-row input[type=number] { width: 110px; }
  .settings-note { font-size: 12px; opacity: .7; }
  .settings-help { font-size: 12px; opacity: .6; margin-top: 8px; line-height: 1.55; }
  .settings-help code { background: rgba(255,255,255,.09); padding: 1px 4px; border-radius: 4px; }
  @media (prefers-color-scheme: light) { body { background: #f6f7f9; color: #1c1e21; } input, button { color: inherit; } }
</style>
</head>
<body>
  <h1>LLM 错误休眠重试 · 配置</h1>
  <div class="sub">插件 llm-error-retry ｜ 命中错误码 → 休眠 → 重新请求 ｜ 优先于内置快速重试</div>
  <div id="meta" class="meta"></div>
  <table>
    <thead><tr><th style="width:260px">错误码 / 条件</th><th style="width:130px">休眠（秒）</th><th style="width:130px">最大重试次数</th><th></th></tr></thead>
    <tbody id="rows"></tbody>
  </table>
  <div class="toolbar">
    <button id="add">＋ 添加规则</button>
    <button id="defaults" title="换成部署默认：补丁行的 config.rules；补丁行没写就是代码里的内置默认">恢复默认规则</button>
    <button id="save" class="primary">保存（立即生效）</button>
    <button id="revert">放弃本地修改</button>
  </div>
  <div id="notice" class="notice"></div>
  <div class="settings">
    <div class="settings-title">服务端 Retry-After 采信上限</div>
    <div class="settings-row">
      <input id="honor" type="number" min="0" max="3600" step="1">
      <span class="unit">秒</span>
      <span id="honor-note" class="settings-note"></span>
    </div>
    <div class="settings-help">上游对 429 常回 <code>Retry-After: 3600</code>（一小时）。它只会把等待<b>调大</b>、不会缩短你规则里的休眠；超过此上限就按规则自己的节奏走。填 <code>0</code> = 完全忽略服务端提示。范围 0–3600 秒。</div>
  </div>
  <div class="settings">
    <div class="settings-title">首字超时（模型多久不出第一个字就中断）</div>
    <div class="settings-row">
      <label style="display:flex;align-items:center;gap:6px"><input id="ft-enabled" type="checkbox"> 启用</label>
      <input id="ft-seconds" type="number" min="1" max="3600" step="1">
      <span class="unit">秒</span>
      <span id="ft-note" class="settings-note"></span>
    </div>
    <div class="settings-help">请求发出后，若这段时间内没有收到模型的任何输出（文本、思考、工具调用都算输出），就中断本次请求并上报错误码 <code>TIMEOUT</code>。规则表里若有 <code>TIMEOUT</code> 规则，会按该规则休眠后自动重试；没有则本轮直接以失败结束，聊天区显示超时。范围 1–3600 秒，取消勾选 = 关闭。</div>
  </div>
  <div class="settings">
    <div class="settings-title">模型不支持多模态时（图片传给纯文本模型）</div>
    <div class="settings-row">
      <label style="display:flex;align-items:center;gap:6px"><input id="nm-enabled" type="checkbox"> 自动往上下文注入提示</label>
      <label style="display:flex;align-items:center;gap:6px"><input id="nm-offload" type="checkbox"> 先把图片替换为占位说明</label>
      <input id="nm-max" type="number" min="1" max="10" step="1">
      <span class="unit">条/轮</span>
      <span id="nm-note" class="settings-note"></span>
    </div>
    <div class="settings-help">上游回 <code>The request model is not multimodal</code> 时不把错误抛给用户：先把本请求里还没省略的图片标记为「已省略」（与宿主 compaction-image-offload 共用同一份持久决定，之后装配的请求用占位文字代替图片字节，人类对话里的原图不受影响），再往会话里追加一条模型可见的自动提示，然后<b>同一步重发</b>——本轮继续跑、不以失败收尾，模型会照常给出文字回答或提示你换模型。找不到可省略的图片时退回旧行为：只注入提示并放行给模型路由（model-failover）换模型。范围 1–10 条，取消勾选 = 关闭（恢复直接报错）。</div>
  </div>
  <div class="settings">
    <div class="settings-title">思考陷入病态重复时（模型推理在原地打转）</div>
    <div class="settings-row">
      <label style="display:flex;align-items:center;gap:6px"><input id="loop-enabled" type="checkbox"> 注入回复内容</label>
      <input id="loop-max" type="number" min="1" max="10" step="1">
      <span class="unit">条/轮</span>
      <span id="loop-note" class="settings-note"></span>
    </div>
    <div class="settings-row" style="margin-top:6px">
      <textarea id="loop-text" rows="4" style="width:100%;box-sizing:border-box;font:inherit;padding:6px 8px;border-radius:6px;border:1px solid rgba(127,127,127,.35);background:transparent;color:inherit" placeholder="这段内容会作为一条用户消息追加进会话，然后重发同一请求"></textarea>
    </div>
    <div class="settings-help">上游的思考循环守卫判出「模型陷入病态重复」时会以机器码 <code>REASONING_LOOP</code> 中止本轮。开启后不把这次失败直接抛给用户：先把上面这段内容作为一条<b>模型可见</b>的消息追加进会话（说明上一轮在打转、要换一种思路），再按规则表决定是否同一步重发；本轮注入到上限后不再重试，交给模型路由换模型续跑。规则表里的 <code>msg~病态重复</code> / <code>REASONING_LOOP</code> 决定重试次数与休眠。范围 1–10 条，取消勾选 = 只按规则表重试、不追加任何内容。</div>
  </div>
  <div class="hint">规则码四种形态：① HTTP 状态码数字（429、500…：匹配 HTTP status、失败 code 和 message 中的独立数字）；② 机器码（RATE_LIMIT、QUOTA、SERVER、TRANSPORT、TIMEOUT、EMPTY_RESPONSE…，忽略大小写）；③ <b>字段=值</b>（如 <code>code=insufficient_quota</code>、<code>type=rate_limit_exceeded</code>：匹配 provider 返回 JSON 的字段，含被压平进 message 的响应体）；④ <b>msg~子串</b>（如 <code>msg~finish_reason: error</code>：忽略大小写地子串匹配失败 message，用于没有 status、只有一句文本的失败，例如 provider 用 finish_reason 终止请求时的 <code>Provider finish_reason: error</code>）。多条规则按顺序取第一条命中。delayMs 范围 100~3600000 毫秒；次数 0~1000（0 = 命中即上报）。服务端 Retry-After 更长时按提示推迟，但会被下方「服务端 Retry-After 采信上限」截断——上游的 <code>Retry-After: 3600</code> 不会让你等满一小时。休眠/重试过程显示在会话框重试卡片中。表里就是全部生效规则：默认规则也写在表里、可直接改或删（删掉再保存就不会再被补回来），「恢复默认规则」把列表整份换回补丁行的 config.rules。</div>
  <div class="sub" style="margin-top:18px"><b>最近活动</b></div>
  <ul id="events"><li>加载中…</li></ul>
<script>
(function () {
  var rows = [];
  var DEFAULT_RULES = ${embedJson(defaults)};
  var dirty = false;
  var honorMs = 10000;
  var ftEnabled = true;
  var ftMs = 90000;
  var nmEnabled = true;
  var nmOffload = true;
  var nmMax = 3;
  var loopEnabled = true;
  var loopMax = 1;
  var loopText = '';
  var DEFAULT_LOOP_TEXT = ${embedJson(loopDefaults.text)};
  function $(id) { return document.getElementById(id); }
  function setNotice(text, cls) { var n = $('notice'); n.textContent = text; n.className = 'notice' + (cls ? ' ' + cls : ''); }
  function markDirty() { dirty = true; }
  function honorNote(ms) {
    if (ms === 0) return '忽略服务端提示，只按规则节奏';
    if (ms <= 10000) return '基本按规则节奏（提示最多让它多等 ' + (ms / 1000) + 's）';
    if (ms <= 120000) return '适度的服务端礼貌等待';
    return '较顺从服务端（最长要等 ' + (ms / 1000) + 's）';
  }
  function renderHonor() {
    $('honor').value = honorMs / 1000;
    $('honor-note').textContent = honorNote(honorMs);
  }
  function ftNote(ms, enabled) {
    if (!enabled) return '已关闭：不限制首字等待';
    if (ms <= 30000) return '很激进：长思考模型容易被误判';
    if (ms <= 120000) return '较激进：两分钟内不出字即中断';
    if (ms <= 300000) return '适中';
    return '很宽松：要等 ' + Math.round(ms / 1000) + 's 才判定卡死';
  }
  function renderFirstToken() {
    $('ft-enabled').checked = ftEnabled;
    $('ft-seconds').value = Math.round(ftMs / 1000);
    $('ft-note').textContent = ftNote(ftMs, ftEnabled);
  }
  function nmNote(enabled, offload, max) {
    if (!enabled) return '已关闭：直接报错，不注入提示';
    return (offload ? '先省略图片再同一步重发' : '只注入提示，交给路由换模型') + '；每轮最多 ' + max + ' 条';
  }
  function renderNotMultimodal() {
    $('nm-enabled').checked = nmEnabled;
    $('nm-offload').checked = nmOffload;
    $('nm-max').value = nmMax;
    $('nm-note').textContent = nmNote(nmEnabled, nmOffload, nmMax);
  }
  function loopNote(enabled, max) {
    if (!enabled) return '已关闭：只按规则表重试';
    return '每轮最多注入 ' + max + ' 条，之后交给路由换模型';
  }
  function renderLoop() {
    $('loop-enabled').checked = loopEnabled;
    $('loop-max').value = loopMax;
    $('loop-text').value = loopText;
    $('loop-text').disabled = !loopEnabled;
    $('loop-note').textContent = loopNote(loopEnabled, loopMax);
  }
  function renderRows() {
    var tb = $('rows'); tb.innerHTML = '';
    if (rows.length === 0) {
      var tr = document.createElement('tr');
      var td = document.createElement('td'); td.colSpan = 4; td.style.opacity = .6; td.style.textAlign = 'center';
      td.textContent = '无规则：全部错误交给内置策略处理';
      tr.appendChild(td); tb.appendChild(tr); return;
    }
    rows.forEach(function (r, i) {
      var tr = document.createElement('tr');
      function cell(el) { var td = document.createElement('td'); td.appendChild(el); tr.appendChild(td); }
      var code = document.createElement('input'); code.type = 'text'; code.value = r.code; code.placeholder = '429 / RATE_LIMIT / code=xxx / msg~xxx';
      code.oninput = function () { rows[i].code = code.value; markDirty(); };
      cell(code);
      var delay = document.createElement('input'); delay.type = 'number'; delay.min = '0.1'; delay.step = '1'; delay.value = r.delayMs / 1000;
      delay.oninput = function () { rows[i].delayMs = Math.max(0, Math.round((parseFloat(delay.value) || 0) * 1000)); markDirty(); };
      cell(delay);
      var max = document.createElement('input'); max.type = 'number'; max.min = '0'; max.max = '1000'; max.step = '1'; max.value = r.maxRetries;
      max.oninput = function () { rows[i].maxRetries = Math.max(0, Math.round(Number(max.value) || 0)); markDirty(); };
      cell(max);
      var del = document.createElement('button'); del.className = 'link'; del.textContent = '×'; del.title = '删除该规则';
      del.onclick = function () { rows.splice(i, 1); markDirty(); renderRows(); };
      var tdDel = document.createElement('td'); tdDel.appendChild(del); tr.appendChild(tdDel);
      tb.appendChild(tr);
    });
  }
  function renderEvents(list) {
    var ul = $('events'); ul.innerHTML = '';
    if (!list || list.length === 0) { var li0 = document.createElement('li'); li0.textContent = '暂无记录'; ul.appendChild(li0); return; }
    var labels = { mounted: '挂载', sleeping: '休眠等待中', retrying: '已重新发起请求', cancelled: '休眠被取消', exhausted: '预算耗尽，错误上报', saved: '配置已保存', continuation: '已自动续写', 'continuation-exhausted': '续写次数用尽', 'continuation-stalled': '续写无进展已停止', restart: '已自动重开新轮', 'restart-exhausted': '重开新轮次数用尽', 'restart-stalled': '无实质推进未重开', 'first-token-timeout': '首字超时已中断', 'not-multimodal': '不支持多模态，已省略图片并重发', 'not-multimodal-skip': '不支持多模态，已达提示上限', 'reasoning-loop': '思考陷入病态重复，已注入提示', 'reasoning-loop-skip': '思考重复，已达提示上限，交给路由' };
    list.slice(0, 12).forEach(function (e) {
      var li = document.createElement('li');
      var t = new Date(e.at).toLocaleTimeString();
      var body
      if (e.type === 'mounted' || e.type === 'saved') {
        body = '规则: ' + (e.rules || []).join(', ')
      } else if (e.type.indexOf('continuation') === 0) {
        body = '第 ' + (e.turn !== undefined ? e.turn : '?') + ' 轮 · ' + (e.reason === 'max-tokens' ? '输出被截断' : e.reason === 'tool-calls' ? '工具结果待回喂' : (e.reason || ''))
          + ' · 第 ' + (e.attempts !== undefined ? e.attempts : '?') + ' 次' + (e.maxContinues !== undefined ? '/' + e.maxContinues : '')
      } else if (e.type.indexOf('restart') === 0) {
        body = '第 ' + (e.turn !== undefined ? e.turn : '?') + ' 轮 · max-tokens 收尾 · 第 ' + (e.attempts !== undefined ? e.attempts : '?') + ' 次' + (e.maxRestartTurns !== undefined ? '/' + e.maxRestartTurns : '')
      } else if (e.type === 'first-token-timeout') {
        body = (e.provider || '?') + '/' + (e.model || '?') + ' · ' + Math.round((e.timeoutMs || 0) / 1000) + 's 内无任何输出'
      } else if (e.type === 'not-multimodal' || e.type === 'not-multimodal-skip') {
        body = (e.provider || '?') + ' · 第 ' + (e.notices !== undefined ? e.notices : '?') + ' 条'
          + (e.offloaded !== undefined ? ' · 省略图片 ' + e.offloaded + ' 条消息' : '')
      } else if (e.type === 'reasoning-loop') {
        body = (e.provider || '?') + ' · 第 ' + (e.notices !== undefined ? e.notices : '?') + '/' + (e.maxNotices !== undefined ? e.maxNotices : '?') + ' 条提示，随后按规则重试'
      } else if (e.type === 'reasoning-loop-skip') {
        body = (e.provider || '?') + ' · 本轮已提示 ' + (e.notices !== undefined ? e.notices : '?') + ' 次，不再重试，交给路由换模型'
      } else {
        body = e.failure + ' · 规则「' + e.rule + '」 第 ' + (e.retry || e.attempts || '?') + '/' + (e.maxRetries != null ? e.maxRetries : '?') + ' 次 · 休眠 ' + Math.round((e.delayMs || 0) / 1000) + 's'
      }
      li.textContent = t + ' · ' + (labels[e.type] || e.type) + ' · ' + body;
      ul.appendChild(li);
    });
  }
  function applyState(state) {
    $('meta').textContent = '当前生效：' + state.rules.map(function (r) { return r.code + ' → ' + Math.round(r.delayMs / 1000) + 's ×' + r.maxRetries; }).join('；') + (state.rules.length ? '' : '（无规则）')
      + ' ｜ Retry-After 上限 ' + (Number(state.honorRetryAfterMaxMs) === 0 ? '已忽略' : Math.round(Number(state.honorRetryAfterMaxMs) / 1000) + 's')
      + ' ｜ 首字超时 ' + (state.firstTokenTimeout && state.firstTokenTimeout.enabled === false
          ? '已关闭'
          : Math.round(Number(state.firstTokenTimeout && state.firstTokenTimeout.timeoutMs) || 0) / 1000 + 's')
      + ' ｜ 多模态 ' + (state.notMultimodal && state.notMultimodal.enabled === false
          ? '已关闭'
          : (state.notMultimodal && state.notMultimodal.offloadImages === false ? '仅提示' : '省略图片+提示')
            + ' ' + (Number(state.notMultimodal && state.notMultimodal.maxNotices) || 0) + ' 条/轮')
      + ' ｜ 病态重复 ' + (state.reasoningLoop && state.reasoningLoop.enabled === false
          ? '仅按规则重试'
          : '先提示再重试 ' + (Number(state.reasoningLoop && state.reasoningLoop.maxNotices) || 0) + ' 条/轮')
      + ' ｜ 来源：' + (state.source === 'file' ? '界面保存文件' : 'cordis.patch.yml 默认值')
      + (state.waiting > 0 ? ' ｜ 正在休眠等待: ' + state.waiting : '');
    if (state.waiting > 0) setNotice('有 ' + state.waiting + ' 个请求正在休眠等待重试…', 'warn');
    else if (!dirty) setNotice('');
    renderEvents(state.lastEvents);
  }
  function refresh(keepDraft) {
    return fetch('/llm-error-retry/api/config', { cache: 'no-store' }).then(function (res) {
      return res.text().then(function (text) {
        try { return JSON.parse(text); } catch (e) { throw new Error('HTTP ' + res.status + ' 响应异常：' + (text.length === 0 ? '空响应体' : text.slice(0, 80))); }
      });
    }).then(function (state) {
      if (!keepDraft || !dirty) { rows = (state.rules || []).map(function (r) { return { code: r.code, delayMs: r.delayMs, maxRetries: r.maxRetries }; }); renderRows(); }
      if (!keepDraft || !dirty) { honorMs = Number(state.honorRetryAfterMaxMs) || 0; renderHonor(); }
      if (!keepDraft || !dirty) {
        var ft = state.firstTokenTimeout || {};
        ftEnabled = ft.enabled !== false;
        ftMs = Number(ft.timeoutMs) || 90000;
        renderFirstToken();
      }
      if (!keepDraft || !dirty) {
        var nm = state.notMultimodal || {};
        nmEnabled = nm.enabled !== false;
        nmOffload = nm.offloadImages !== false;
        nmMax = Number(nm.maxNotices) || 3;
        renderNotMultimodal();
      }
      if (!keepDraft || !dirty) {
        var lp = state.reasoningLoop || {};
        loopEnabled = lp.enabled !== false;
        loopMax = Number(lp.maxNotices) || 1;
        loopText = typeof lp.text === 'string' && lp.text !== '' ? lp.text : DEFAULT_LOOP_TEXT;
        renderLoop();
      }
      applyState(state);
    }).catch(function (e) { setNotice('读取失败：' + e, 'err'); });
  }
  $('honor').oninput = function () {
    var sec = Math.min(3600, Math.max(0, Math.round(parseFloat($('honor').value) || 0)));
    honorMs = sec * 1000;
    $('honor-note').textContent = honorNote(honorMs);
    markDirty();
  };
  $('ft-enabled').onchange = function () {
    ftEnabled = $('ft-enabled').checked;
    $('ft-note').textContent = ftNote(ftMs, ftEnabled);
    markDirty();
  };
  $('ft-seconds').oninput = function () {
    var sec = Math.min(3600, Math.max(1, Math.round(parseFloat($('ft-seconds').value) || 0)));
    ftMs = sec * 1000;
    $('ft-note').textContent = ftNote(ftMs, ftEnabled);
    markDirty();
  };
  $('nm-enabled').onchange = function () {
    nmEnabled = $('nm-enabled').checked;
    $('nm-note').textContent = nmNote(nmEnabled, nmOffload, nmMax);
    markDirty();
  };
  $('nm-offload').onchange = function () {
    nmOffload = $('nm-offload').checked;
    $('nm-note').textContent = nmNote(nmEnabled, nmOffload, nmMax);
    markDirty();
  };
  $('nm-max').oninput = function () {
    var n = Math.min(10, Math.max(1, Math.round(parseFloat($('nm-max').value) || 0)));
    nmMax = n;
    $('nm-note').textContent = nmNote(nmEnabled, nmOffload, nmMax);
    markDirty();
  };
  $('loop-enabled').onchange = function () {
    loopEnabled = $('loop-enabled').checked;
    $('loop-text').disabled = !loopEnabled;
    $('loop-note').textContent = loopNote(loopEnabled, loopMax);
    markDirty();
  };
  $('loop-max').oninput = function () {
    loopMax = Math.min(10, Math.max(1, Math.round(parseFloat($('loop-max').value) || 0)));
    $('loop-note').textContent = loopNote(loopEnabled, loopMax);
    markDirty();
  };
  $('loop-text').oninput = function () { loopText = $('loop-text').value; markDirty(); };
  $('add').onclick = function () { rows.push({ code: '', delayMs: 60000, maxRetries: 10 }); markDirty(); renderRows(); };
  $('defaults').onclick = function () {
    rows = DEFAULT_RULES.map(function (r) { return { code: r.code, delayMs: r.delayMs, maxRetries: r.maxRetries }; });
    markDirty(); renderRows();
    setNotice('已填入内置默认 ' + rows.length + ' 条；保存后才生效（会覆盖当前列表）', 'ok');
  };
  $('revert').onclick = function () { dirty = false; refresh(false); setNotice('已放弃本地修改', 'ok'); };
  $('save').onclick = function () {
    var payload = {
      rules: rows.filter(function (r) { return String(r.code).trim() !== ''; }).map(function (r) { return { code: String(r.code).trim(), delayMs: r.delayMs, maxRetries: r.maxRetries }; }),
      honorRetryAfterMaxMs: honorMs,
      firstTokenTimeout: { enabled: ftEnabled, timeoutMs: ftMs },
      notMultimodal: { enabled: nmEnabled, offloadImages: nmOffload, maxNotices: nmMax },
      reasoningLoop: { enabled: loopEnabled, maxNotices: loopMax, text: loopText },
    };
    fetch('/llm-error-retry/api/config', { method: 'POST', cache: 'no-store', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
      .then(function (res) {
        return res.text().then(function (text) {
          var data; try { data = JSON.parse(text); } catch (e) { data = { ok: false, error: 'HTTP ' + res.status + ' 响应异常：' + (text.length === 0 ? '空响应体' : text.slice(0, 80)) }; }
          return { status: res.status, data: data };
        });
      })
      .then(function (out) {
        if (out.status >= 400 || !out.data.ok) { setNotice('保存失败：' + (out.data.error || ('HTTP ' + out.status)), 'err'); return; }
        dirty = false;
        setNotice('已保存并立即生效（持久化到 rules 文件）', 'ok');
        refresh(true);
      })
      .catch(function (e) { setNotice('保存失败：' + e, 'err'); });
  };
  refresh(false);
  setInterval(function () { refresh(true); }, 3000);
})();
</script>
</body>
</html>
`;
}

export function apply(ctx, config = {}) {
  const dataDir = typeof config.dataDir === 'string' && config.dataDir.trim()
    ? config.dataDir
    : join(process.env['DSH_HOME'] || join(homedir(), '.dsh'), 'llm-error-retry')
  try { mkdirSync(dataDir, { recursive: true }) } catch {}
  const statusFile = typeof config.statusFile === 'string' && config.statusFile.trim()
    ? config.statusFile
    : join(dataDir, 'status.json')
  const rulesFile = typeof config.rulesFile === 'string' && config.rulesFile.trim()
    ? config.rulesFile
    : join(dataDir, 'rules.json')
  const yamlRules = validateRules(config.rules === undefined ? DEFAULT_RULES : config.rules)
  const maxTokens = validateMaxTokens(config.maxTokens)
  const yamlHonorRetryAfter = validateHonorRetryAfter(config.honorRetryAfterMaxMs)
  const yamlFirstToken = validateFirstTokenTimeout(config.firstTokenTimeout)
  const yamlNotMultimodal = validateNotMultimodal(config.notMultimodal)
  const yamlReasoningLoop = validateReasoningLoop(config.reasoningLoop)
  const yamlGhost = validateEmptyResponseGhost(config.emptyResponseGhost)

  let rules = yamlRules
  let rulesSource = 'yaml-default'
  /** 迁移时补进规则的默认错误码，供挂载日志说明「这次为什么多出几行」。 */
  let migratedDefaults = []
  /** 服务端 Retry-After 的采信上限：界面保存值优先于补丁行，保存后即时生效。 */
  let honorRetryAfterMaxMs = yamlHonorRetryAfter
  /** 首字超时：界面保存值优先于补丁行，保存后即时生效。 */
  let firstTokenTimeout = yamlFirstToken
  /** 不支持多模态时的自动提示：界面保存值优先于补丁行，保存后即时生效。 */
  let notMultimodal = yamlNotMultimodal
  /** 空响应幽灵文案的判定与处置：界面保存值优先于补丁行，保存后即时生效。 */
  let ghost = yamlGhost
  /** 思考陷入病态重复时的自动提示：界面保存值优先于补丁行，保存后即时生效。 */
  let reasoningLoop = yamlReasoningLoop

  /** 活跃休眠的唤醒回调：finish(value) */
  const waiters = new Set()
  /** 最近事件环形缓冲（新在前） */
  const recent = []
  let disposed = false
  let seq = 0

  /**
   * 写出规则文件。带上 `configVersion: 2`，此后该文件就是完整列表：
   * 读到 2 号文件不再补默认，用户删掉的默认规则不会复活。
   */
  function persistRules() {
    writeFileSync(rulesFile, JSON.stringify({
      configVersion: CONFIG_VERSION,
      rules: rules.map(({ code, delayMs, maxRetries }) => ({ code, delayMs, maxRetries })),
      honorRetryAfterMaxMs,
      firstTokenTimeout,
      notMultimodal,
      reasoningLoop,
      emptyResponseGhost: ghost,
    }, null, 2))
  }

  function loadRulesFile() {
    try {
      if (!existsSync(rulesFile)) { rules = yamlRules; rulesSource = 'yaml-default'; honorRetryAfterMaxMs = yamlHonorRetryAfter; firstTokenTimeout = yamlFirstToken; notMultimodal = yamlNotMultimodal; reasoningLoop = yamlReasoningLoop; ghost = yamlGhost; return }
      const parsed = JSON.parse(readFileSync(rulesFile, 'utf8'))
      // 设置单独校验：坏值只忽略它自己，不连累规则整体回落到 yaml 默认。
      if (parsed.honorRetryAfterMaxMs !== undefined) {
        try { honorRetryAfterMaxMs = validateHonorRetryAfter(parsed.honorRetryAfterMaxMs) } catch {}
      }
      if (parsed.firstTokenTimeout !== undefined) {
        try { firstTokenTimeout = validateFirstTokenTimeout(parsed.firstTokenTimeout) } catch {}
      }
      if (parsed.notMultimodal !== undefined) {
        try { notMultimodal = validateNotMultimodal(parsed.notMultimodal) } catch {}
      }
      if (parsed.reasoningLoop !== undefined) {
        try { reasoningLoop = validateReasoningLoop(parsed.reasoningLoop) } catch {}
      }
      if (parsed.emptyResponseGhost !== undefined) {
        try { ghost = validateEmptyResponseGhost(parsed.emptyResponseGhost) } catch {}
      }

      const fileRules = validateRules(parsed.rules)
      if (parsed.configVersion === CONFIG_VERSION) {
        rules = fileRules
        rulesSource = 'file'
        return
      }
      // 旧文件（0.20.x 及更早写的）只存了用户当时那几条，内置默认既不在生效集也不在界面上。
      // 补进默认并就地升级成 2 号文件，否则「默认配置」对老部署永远不可见。
      const merged = mergeRulesWithDefaults(fileRules, yamlRules)
      rules = merged.rules
      rulesSource = 'file'
      migratedDefaults = merged.added
      try { persistRules() } catch (error) {
        // 写不进去也不影响本次生效：规则已经合并好了。下次启动再试一次迁移。
        ctx.logger.warn(`llm-error-retry: 规则文件迁移到 configVersion ${CONFIG_VERSION} 失败（${String((error && error.message) || error)}）；本次仍按合并后的规则运行`)
      }
    } catch (error) {
      rules = yamlRules
      honorRetryAfterMaxMs = yamlHonorRetryAfter
      firstTokenTimeout = yamlFirstToken
      notMultimodal = yamlNotMultimodal
      reasoningLoop = yamlReasoningLoop
      ghost = yamlGhost

      rulesSource = 'yaml-default（覆盖文件被忽略：' + String((error && error.message) || error) + '）'
    }
  }
  loadRulesFile()

  const record = (event) => {
    seq += 1
    const line = { seq, at: new Date().toISOString(), ...event }
    recent.unshift(line)
    if (recent.length > EVENT_LOG_LIMIT) recent.length = EVENT_LOG_LIMIT
    try {
      writeFileSync(statusFile, JSON.stringify({
        status: 'mounted',
        mountedAt: new Date().toISOString(),
        pid: process.pid,
        version: PLUGIN_VERSION,
        rules: rules.map(({ code, delayMs, maxRetries }) => ({ code, delayMs, maxRetries })),
        rulesSource,
        firstTokenTimeout,
        notMultimodal,
        reasoningLoop,
        ui: UI_PATH,

        waiting: waiters.size,
        lastEvents: recent,
      }, null, 2))
    } catch {}
    return line
  }

  const sleepCancellable = (delayMs, signal) => new Promise((resolve) => {
    if (disposed || signal?.aborted) {
      resolve(false)
      return
    }
    let settled = false
    let cancelTimer = null
    const finish = (value) => {
      if (settled) return
      settled = true
      waiters.delete(finish)
      if (cancelTimer !== null) cancelTimer()
      signal?.removeEventListener('abort', onAbort)
      resolve(value)
    }
    const onAbort = () => finish(false)
    cancelTimer = ctx.timeout(() => finish(true), delayMs)
    signal?.addEventListener('abort', onAbort, { once: true })
    waiters.add(finish)
  })

  // 「当前模型不支持多模态」：不把这次失败直接抛给用户。先把请求里的图片标记为已省略，
  // 再往上下文追加一条模型可见的自动提示，然后同一步重发——本轮继续跑，不以 error 收尾。
  /** agentId -> { turn, count }：按轮计数，换轮自动归零。 */
  const notMultimodalNotices = new Map()

  /** agentId -> { turn, count }：「思考重复」提示按轮计数，换轮自动归零。 */
  const reasoningLoopNotices = new Map()

  /**
   * 处置一次「思考陷入病态重复」失败：先注入可编辑的回复内容，再由规则引擎决定重试。
   *
   * 不复用同一段提示重发：注入的文本要明确告诉模型上一轮在重复、要换一种思路，否则
   * 重发就是同一段思考再烧一遍。注入到 reasoningLoop.maxNotices 之后不再注入，调用方
   * 据此直接放行给下游路由换模型。
   *
   * @param {any} agent - the agent whose reasoning looped.
   * @param {number} turn - the turn that failed.
   * @param {string|undefined} provider - the provider that aborted the stream.
   * @param {unknown} failure - the normalized LlmFailure carried by the event.
   * @returns {'injected'|'handed-over'|false} 'injected' when the notice was appended and the
   *   caller should continue with rule matching; 'handed-over' when this turn already used its
   *   notices and the failure must reach the downstream route; false when not handled here.
   */
  const noteReasoningLoop = (agent, turn, provider, failure) => {
    if (!reasoningLoop.enabled) return false
    if (!isReasoningLoopFailure(failure)) return false
    const agentId = String(agent.id)
    const state = reasoningLoopNotices.get(agentId)
    const count = state !== undefined && state.turn === turn ? state.count : 0
    if (count >= reasoningLoop.maxNotices) {
      record({ type: 'reasoning-loop-skip', agent: shortId(agentId), provider, notices: count })
      ctx.logger.info(`llm-error-retry: 本轮已注入 ${count} 条「思考重复」提示（上限 ${reasoningLoop.maxNotices}），不再原地重试，交给路由换模型`)
      return 'handed-over'
    }
    try {
      agent.session.append('user/message', {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: reasoningLoop.text }],
        source: { kind: LOOP_NOTICE_SOURCE },
      }, { surfaceOp: 'append' })
    } catch (error) {
      ctx.logger.warn(`llm-error-retry: 注入「思考重复」提示失败：${String((error && error.message) || error)}`)
      return false
    }
    reasoningLoopNotices.set(agentId, { turn, count: count + 1 })
    record({ type: 'reasoning-loop', agent: shortId(agentId), provider, notices: count + 1, maxNotices: reasoningLoop.maxNotices })
    ctx.logger.info(`llm-error-retry: 上游因思考陷入病态重复中止本轮，已注入「换一种思路」提示（第 ${count + 1}/${reasoningLoop.maxNotices} 条），随后按规则决定是否重试`)
    return 'injected'
  }

  /**
   * 把当前请求可见的图片全部标记为已省略，使之后装配的请求用占位文字代替图片字节。
   * 与宿主的 compaction-image-offload 共用同一份持久决定（`image/offload` 事件 + 投影）；
   * 该投影未安装时返回 0，把失败留给下游路由，而不是写下无人解释的事件。
   * @param {any} agent - the agent whose session surface is inspected.
   * @returns {number} number of message nodes whose images were newly omitted.
   */
  const offloadAllImages = (agent) => {
    let registered = false
    try {
      registered = ctx.sessions.messageProjections.some((item) => item.type === 'image/offload')
    } catch {
      registered = false
    }
    if (!registered) return 0
    const session = agent.session
    const targets = []
    for (const seq of session.surface.nodes) {
      const event = session.eventAt(seq)
      if (event === undefined) continue
      if (event.type !== 'user/message' && event.type !== 'tool/result') continue
      const message = session.deriveEventMessage(event)
      if (message === null) continue
      const imageIndexes = []
      let imageIndex = 0
      for (const block of message.content) {
        if (block.type !== 'image') continue
        if (block.offloaded !== true) imageIndexes.push(imageIndex)
        imageIndex += 1
      }
      if (imageIndexes.length > 0) targets.push({ seq, imageIndexes })
    }
    if (targets.length === 0) return 0
    try {
      session.append('image/offload', { targets })
    } catch (error) {
      ctx.logger.warn(`llm-error-retry: 标记图片省略失败：${String((error && error.message) || error)}`)
      return 0
    }
    return targets.length
  }

  /**
   * 处置一次「当前模型不支持多模态」失败。
   * @param {any} agent - the failing agent.
   * @param {number} turn - the turn that failed.
   * @param {string|undefined} provider - the provider that rejected the request.
   * @param {unknown} failure - the normalized LlmFailure carried by the event.
   * @returns {'retry'|'handed-over'|false} 'retry' when the same step should be re-issued,
   *   'handed-over' when only the notice was injected and the downstream route must decide,
   *   false when this failure is not handled here.
   */
  const noteNotMultimodal = (agent, turn, provider, failure) => {
    if (!notMultimodal.enabled) return false
    if (!isNotMultimodalFailure(failure)) return false
    const agentId = String(agent.id)
    const state = notMultimodalNotices.get(agentId)
    const count = state !== undefined && state.turn === turn ? state.count : 0
    if (count >= notMultimodal.maxNotices) {
      record({ type: 'not-multimodal-skip', agent: shortId(agentId), provider, notices: count })
      ctx.logger.info(`llm-error-retry: 本轮已注入 ${count} 条「不支持多模态」提示（上限 ${notMultimodal.maxNotices}），不再重复注入`)
      return false
    }
    let offloaded = 0
    if (notMultimodal.offloadImages) {
      // 省略图片是尽力而为：任何意外都不能让错误处理本身抛出去、把失败变成宿主级异常。
      try {
        offloaded = offloadAllImages(agent)
      } catch (error) {
        ctx.logger.warn(`llm-error-retry: 省略图片时出错，退回只注入提示：${String((error && error.message) || error)}`)
        offloaded = 0
      }
    }
    try {
      agent.session.append('user/message', {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: notMultimodal.text }],
        source: { kind: NOTICE_SOURCE },
      }, { surfaceOp: 'append' })
    } catch (error) {
      ctx.logger.warn(`llm-error-retry: 注入「不支持多模态」提示失败：${String((error && error.message) || error)}`)
      return false
    }
    notMultimodalNotices.set(agentId, { turn, count: count + 1 })
    record({ type: 'not-multimodal', agent: shortId(agentId), provider, notices: count + 1, offloaded })
    if (offloaded > 0) {
      ctx.logger.info(`llm-error-retry: 上游判定当前模型不支持多模态，已省略 ${offloaded} 条消息中的图片并注入提示，同一步重发（第 ${count + 1}/${notMultimodal.maxNotices} 条）`)
      return 'retry'
    }
    ctx.logger.info(`llm-error-retry: 上游判定当前模型不支持多模态，无可省略图片，已注入提示并交给下游换模型（第 ${count + 1}/${notMultimodal.maxNotices} 条）`)
    return 'handed-over'
  }

  // prepend：置于水流最外层，命中规则的失败先由本插件处理（否决内置快速重试）。
  const disposeListener = ctx.on('agent/request-error', (payload, next) => {
    if (disposed) return next()
    const { agent, turn, step, provider, failure, signal } = payload
    // 多模态不支持不是「等一等就好」的失败：省略图片 + 注入提示后同一步重发；
    // 连图片都找不到时只留提示，放行给下游路由换模型。
    const multimodal = noteNotMultimodal(agent, turn, provider, failure)
    if (multimodal === 'retry') return Promise.resolve({ kind: 'retry' })
    if (multimodal === 'handed-over') return next()
    // 思考陷入病态重复：模型没坏，是这段推理在原地打转。先注入可配置的回复内容（换一种
    // 思路），再走下面的规则匹配——命中就按规则休眠重试，没命中就放行给下游换模型。
    // 提示到上限后直接放行：同一段思考再烧几遍延时救不回来。
    const loop = noteReasoningLoop(agent, turn, provider, failure)
    if (loop === 'handed-over') return next()
    const rule = matchAgainst(rules, failure)
    if (rule === undefined) return next()

    const agentId = String(agent.id)
    const policyKey = 'llm-error-retry/' + rule.code
    // 序号与 retryId 一律从会话日志续，不用内存计数：内存条目会在 agent/disposed、
    // 进程重建或 epoch 变化时归零，那样同一条链会重新写出 retry=1 + 新 retryId，
    // 读侧随即拒绝整个会话（llm/retry skips its policy attempt sequence）。
    const chain = deriveRetryChain(agent.session, turn, step, provider, policyKey)
    const attempt = chain.retry + 1
    const label = describeFailure(failure)

    if (attempt > rule.maxRetries) {
      record({ type: 'exhausted', agent: shortId(agentId), provider, failure: label, rule: rule.code, attempts: rule.maxRetries })
      ctx.logger.info(`llm-error-retry: ${label} 已达规则 "${rule.code}" 的最大重试次数 (${rule.maxRetries})，错误将向上抛出`)
      // 必须 next() 而不是直接返回 undefined：waterfall 的语义是「不调 next() 就是
      // 短路整条链」。本插件 prepend 在最外层，而它的内层（model-failover 的失败
      // 路由、宿主自己的兜底）全靠这条链往下走——直接返回 undefined 会让所有下游
      // 监听器都没机会接手，这次失败就只会被原样抛回给用户：模型换了组也换不了。
      // 「重试耗尽」这件事只该由本插件决定，不该顺带否决别人的处置。
      return next()
    }

    let delayMs = rule.delayMs
    let honorCapped = false
    // 服务端 Retry-After 更长时按提示推迟，但不超过 honorRetryAfterMaxMs：
    // 上游回 `Retry-After: 3600` 会与规则里用户自定的 10s 差两个数量级。
    // 提示只能把等待**调大**：上限 0 表示完全拒绝提示、保留规则自己的 delayMs。
    const hint = failure.providerRetryAfterMs
    if (typeof hint === 'number' && Number.isFinite(hint) && hint > delayMs) {
      const obeyed = Math.min(hint, honorRetryAfterMaxMs)
      honorCapped = obeyed < hint
      if (obeyed > delayMs) delayMs = obeyed
    }
    const capNote = honorCapped
      ? (delayMs === rule.delayMs
          ? `；服务端要求 ${Math.round(hint / 1000)}s，超过 honorRetryAfterMaxMs，按规则 ${Math.round(delayMs / 1000)}s 重试`
          : `；服务端要求 ${Math.round(hint / 1000)}s，已按 honorRetryAfterMaxMs 截到 ${Math.round(delayMs / 1000)}s`)
      : ''
    ctx.logger.info(`llm-error-retry: ${label} 命中规则 "${rule.code}"，休眠 ${Math.round(delayMs / 1000)}s 后重试（第 ${attempt}/${rule.maxRetries} 次${capNote}）`)
    const entry = record({ type: 'sleeping', agent: shortId(agentId), provider, failure: label, rule: rule.code, retry: attempt, maxRetries: rule.maxRetries, delayMs, ...honorCapped ? { providerRetryAfterMs: hint, cappedBy: honorRetryAfterMaxMs } : {} })

    // 会话框原生重试卡片：调度事件在等待前落盘，醒来后补 started。
    // 同一条链复用既有 retryId：读侧要求一个策略链只对应一个 id。
    const retryId = chain.retryId ?? randomUUID()
    let scheduled = false
    if (!chain.readable) {
      // 续不上号就不落盘：写一条从 1 开始的 llm/retry 会让整个会话打不开，
      // 代价只是这一次失败没有会话内重试卡片。
      ctx.logger.warn(`llm-error-retry: 读不到会话日志（${chain.reason}），本次重试不写会话事件，避免写坏重试链`)
    } else {
      try {
        agent.session.append('llm/retry', {
          retryId,
          turn,
          step,
          provider: String(provider),
          mode: 'normal',
          policyKey,
          retry: attempt,
          maxRetries: rule.maxRetries,
          delayMs,
          failure: snapshotFailure(failure ?? {}),
        })
        scheduled = true
      } catch (error) {
        ctx.logger.warn(`llm-error-retry: llm/retry session append failed: ${String((error && error.message) || error)}`)
      }
    }

    return sleepCancellable(delayMs, signal).then((slept) => {
      if (!slept) {
        record({ type: 'cancelled', agent: entry.agent, provider, failure: label, rule: rule.code, retry: attempt, maxRetries: rule.maxRetries })
        // 取消也要 next()：不调就是短路整条链，下游（失败路由）就再也接不到这次失败。
        return next()
      }
      // 读侧要求 llm/retry-started 必须配对先前的调度事件：调度没落盘就不要补 started。
      if (scheduled) {
        try {
          agent.session.append('llm/retry-started', { retryId, turn, step, retry: attempt })
        } catch (error) {
          ctx.logger.warn(`llm-error-retry: llm/retry-started session append failed: ${String((error && error.message) || error)}`)
        }
      }
      ctx.logger.info(`llm-error-retry: ${label} 休眠结束，重新发起请求（第 ${attempt}/${rule.maxRetries} 次）`)
      record({ type: 'retrying', agent: entry.agent, provider, failure: label, rule: rule.code, retry: attempt, maxRetries: rule.maxRetries })
      return { kind: 'retry' }
    })
  }, { prepend: true })

  // ---- 输出 token 截断自动续写。max-tokens 不是失败：它不经过 request-error 瀑布，
  // 所以只能自己观察每次 attempt 的 finish，再在轮次收尾处投递一条「继续」。
  /** agentId -> { turn, truncations, toolSteps, finishKind, textChars, cutTextChars, sawMaxTokens } */
  const continuations = new Map()

  const disposeCleanup = ctx.on('agent/disposed', ({ agent }) => {
    continuations.delete(String(agent.id))
    restarts.delete(String(agent.id))
    notMultimodalNotices.delete(String(agent.id))
    reasoningLoopNotices.delete(String(agent.id))

  })

  // 记录每个 agent 最近一步的 finish 与累计文本长度。
  // 只有 'start' 帧带 turn（chunk 帧不带），所以轮次边界必须靠 start 帧建立，
  // 否则 chunk 帧写入的 state.turn 是 undefined，与 turn-stopping 的 turn 永远不相等。
  const disposeStreamWatch = ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    if (disposed) return
    const agentId = String(agent.id)
    if (frame.type === 'start') {
      if (frame.turn === undefined) return
      // 每一次续写都是一个新 step → 新的 start 帧；但续写预算属于「一轮」而非「一步」，
      // 所以只有 turn 真的换了新的才重置，否则上一次累计的计数会被抹掉，
      // 上限与「无进展」判定就再也触不到（死循环的根源）。
      const existing = continuations.get(agentId)
      if (existing !== undefined && existing.turn === frame.turn) return
      continuations.set(agentId, {
        turn: frame.turn, truncations: 0, toolSteps: 0, finishKind: undefined,
        textChars: 0, cutTextChars: undefined, sawMaxTokens: false,
      })
      return
    }
    if (frame.type !== 'chunk') return
    const chunk = frame.chunk
    if (chunk === null || typeof chunk !== 'object') return
    const state = continuations.get(agentId)
    if (state === undefined) return
    if (chunk.type === 'text-delta') {
      if (typeof chunk.text === 'string') state.textChars += chunk.text.length
      return
    }
    if (chunk.type === 'finish') {
      state.finishKind = chunk.reason?.kind
      // 宿主把 max-tokens 粘在本轮上（agent.ts「later steps that complete normally
      // must not downgrade the turn outcome」）：一旦粘住，turnEnds 不再为 null，
      // 宿主就不再自动跑「工具调用 → 下一步」的循环。所以本轮一旦被截断过，
      // 后续接力全部由本插件负责，直到模型自己以 stop 收尾。
      if (state.finishKind === 'max-tokens') state.sawMaxTokens = true
    }
  })

  const disposeTurnStopping = ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    if (disposed || !maxTokens.enabled) return
    if (signal?.aborted) return
    const agentId = String(agent.id)
    const state = continuations.get(agentId)
    if (state === undefined || state.turn !== turn) return

    const truncated = state.finishKind === 'max-tokens'
    // 本轮从未被截断：宿主的工具循环本来就正常（turnEnds 为 null 时会继续跑），
    // 这里不要插手，包括以 concludesTurn 正常收束的轮次。
    if (!truncated && !state.sawMaxTokens) return
    if (truncated) {
      // 原地空转：截断→续写→又截断，而续写那一步没写出任何新文本。
      if (state.cutTextChars !== undefined && state.textChars <= state.cutTextChars) {
        record({ type: 'continuation-stalled', agent: shortId(agentId), turn, attempts: state.truncations, reason: 'no progress' })
        ctx.logger.warn(`llm-error-retry: turn ${turn} 自动续写停止：续写一步后未产生新文本，模型原地空转`)
        return
      }
      if (state.truncations >= maxTokens.maxContinues) {
        record({ type: 'continuation-exhausted', agent: shortId(agentId), turn, attempts: state.truncations })
        ctx.logger.info(`llm-error-retry: turn ${turn} 自动续写已达上限 ${maxTokens.maxContinues} 次，停止`)
        return
      }
    } else if (state.finishKind !== 'tool-calls') {
      // 被截断过的轮次里模型自己以 stop 说完，本轮真的结束。
      return
    }

    state.finishKind = undefined
    if (truncated) {
      // 记下当时的文本量，供下次截断判断续写是否真有新产出。
      state.cutTextChars = state.textChars
      state.truncations += 1
      if (maxTokens.delayMs > 0) {
        const slept = await sleepCancellable(maxTokens.delayMs, signal)
        if (!slept) { state.truncations -= 1; return }
      }
      agent.steer(createContinuationMessage(maxTokens.text))
      ctx.logger.info(`llm-error-retry: turn ${turn} 输出被截断，自动注入续写（第 ${state.truncations}/${maxTokens.maxContinues} 次）`)
      record({
        type: 'continuation',
        agent: shortId(agentId),
        turn,
        reason: 'max-tokens',
        attempts: state.truncations,
        textChars: state.textChars,
        maxContinues: maxTokens.maxContinues,
      })
      return
    }

    // 工具步接力：这**不是**额外重试，只是把宿主本来就会做的那一步补回来
    // （宿主对普通轮的工具循环没有任何次数上限，也不会休眠）。所以它不计入
    // maxContinues、不休眠——真实 agentic 轮常有几十上百步工具调用，共用截断
    // 预算会在第 5 步后把工具结果永远卡在对话外面。
    state.toolSteps += 1
    agent.steer(createContinuationMessage(maxTokens.text))
    if (state.toolSteps === 1 || state.toolSteps % 10 === 0) {
      // 首步与每 10 步记一条，避免长工具轮刷满事件环形缓冲。
      record({ type: 'continuation', agent: shortId(agentId), turn, reason: 'tool-calls', attempts: state.toolSteps, toolSteps: state.toolSteps })
      ctx.logger.info(`llm-error-retry: turn ${turn} 工具结果待回喂，自动接力（第 ${state.toolSteps} 步）`)
    }
  })

  // ---- 跨轮自动重启（v12）。turn/end 粘性 max-tokens 会挡住 goal-round-driver 的
  // 自动续轮（它见 max-tokens 即 disarm，goal-round-driver/src/index.ts:333），模型
  // 若在截断过的轮里以 stop 说完，会话就停在原地等人工「继续」。实测 session-8c98ee18
  // turn 25（2026-10-11）：31 次轮内接力推进 1.5 小时后，turn/end 粘 max-tokens、
  // goal disarm、闲置 65 分钟等人工。v12 在轮结束且确有实质推进时，延迟 followup
  // 一条「继续」开启新轮。延迟是必需的：turn/end 派发瞬间 driver 的 phase 仍是
  // running（signal 未 abort），wakeDriver 对这种唤醒既不 latch 也不起新轮
  // （agent.ts send/wakeDriver），必须等它收敛到 idle 后再投。干净收尾（completed）
  // 清零重启计数；连续重启封顶 restartTurns；无推进立即停，防模型只会复读「继续」
  // 时空转烧钱。
  /** agentId -> { restarts: number } */
  const restarts = new Map()

  const disposeSessionWatch = ctx.on('session/event', async (session, event) => {
    if (disposed || !maxTokens.enabled) return
    if (event.type !== 'turn/end') return
    const agentId = String(session.id)
    let state = restarts.get(agentId)
    if (state === undefined) {
      state = { restarts: 0 }
      restarts.set(agentId, state)
    }
    if (event.data.reason.kind === 'completed') {
      if (state.restarts > 0) {
        ctx.logger.info(`llm-error-retry: agent ${shortId(agentId)} 干净收尾，跨轮重启计数清零`)
        state.restarts = 0
      }
      return
    }
    if (event.data.reason.kind !== 'max-tokens') return // aborted/error/blocked 交人工与内置策略
    // 实质推进 = 本轮发生过截断续写、工具接力，或写出了像样的新文本。
    const cont = continuations.get(agentId)
    const progressed = cont !== undefined
      && (cont.sawMaxTokens || cont.toolSteps > 0 || cont.textChars > RESTART_PROGRESS_MIN_CHARS)
    if (!progressed) {
      record({ type: 'restart-stalled', agent: shortId(agentId), turn: event.data.turn, reason: 'no progress' })
      ctx.logger.warn(`llm-error-retry: turn ${event.data.turn} 以 max-tokens 结束但本轮无实质推进，不自动重开新轮`)
      return
    }
    if (state.restarts >= maxTokens.restartTurns) {
      record({ type: 'restart-exhausted', agent: shortId(agentId), turn: event.data.turn, attempts: state.restarts })
      ctx.logger.info(`llm-error-retry: 跨轮自动重启已达上限 ${maxTokens.restartTurns} 次，停手等人工`)
      return
    }
    state.restarts += 1
    const attempt = state.restarts
    // 收敛等待：turn/end 派发瞬间旧 driver 的 phase 仍是 running，此时 followup 的
    // 唤醒既不 latch 也不起新轮（agent.ts wakeDriver 只在 idle 时起轮、只在
    // maintenance/aborted 时 latch）。等它收敛到 idle 后再投，与人工发「继续」同路径。
    if (maxTokens.restartDelayMs > 0) {
      const slept = await sleepCancellable(maxTokens.restartDelayMs, new AbortController().signal)
      if (!slept) { state.restarts -= 1; return }
    }
    const agent = ctx.agents?.get(session.id)
    if (agent === undefined || agent.session !== session) return
    agent.followup(createContinuationMessage(maxTokens.text))
    record({ type: 'restart', agent: shortId(agentId), turn: event.data.turn, attempts: attempt, maxRestartTurns: maxTokens.restartTurns })
    ctx.logger.info(`llm-error-retry: turn ${event.data.turn} 粘性 max-tokens 收尾但有推进，自动开启新轮（第 ${attempt}/${maxTokens.restartTurns} 次）`)
  })

  // ---- 首字超时（v15）。max-tokens 管「说到一半被截断」，这里管「一个字都不说」。
  // llm/stream 是 waterfall：next() 返回下游真正的流。在它外面包一层异步生成器，
  // 在第一次拉取处起表；第一个内容 chunk 到达就撤表。到点不再拉取，而是**产出一个
  // 终止 finish chunk**（kind:'error'，code:'TIMEOUT'）——从中间件抛异常会直接穿出
  // agent-loop（llm/src/index.ts：「middleware 失败仍抛出」），不经过 request-error
  // 瀑布，本插件的规则引擎就没机会重试；合成 finish 则走宿主正常失败路径。
  const TIMED_OUT = Symbol('llm-error-retry/first-token-timeout')
  const ABORTED = Symbol('llm-error-retry/first-token-aborted')

  const guardFirstToken = (inner, timeoutMs, signal, onTimeout) => (async function* () {
    const iterator = inner[Symbol.asyncIterator]()
    let cancelDeadline = null
    let onAbort = null
    try {
      const deadline = new Promise((resolve) => {
        cancelDeadline = ctx.timeout(() => resolve(TIMED_OUT), timeoutMs)
        if (signal !== undefined) {
          onAbort = () => resolve(ABORTED)
          signal.addEventListener('abort', onAbort, { once: true })
        }
      })
      let armed = true
      let pending = iterator.next()
      // 超时后这个 promise 没人再等：先挂一个吞掉的处理器，避免 unhandled rejection。
      pending.then(undefined, () => {})
      while (true) {
        let step
        if (armed) {
          const raced = await Promise.race([pending, deadline])
          if (raced === TIMED_OUT) {
            onTimeout()
            yield {
              type: 'finish',
              reason: {
                kind: 'error',
                failure: {
                  code: 'TIMEOUT',
                  message: `首字超时：${Math.round(timeoutMs / 1000)} 秒内没有收到模型的任何输出`,
                },
              },
            }
            return
          }
          // 轮次被取消：不再计时，等原来那个 next 收尾（适配器会给出 aborted 的 finish）。
          if (raced === ABORTED) { armed = false; step = await pending }
          else step = raced
        } else {
          step = await pending
        }
        if (step.done === true) return
        const chunk = step.value
        if (armed && chunk !== null && typeof chunk === 'object' && FIRST_TOKEN_CHUNKS.has(chunk.type)) {
          armed = false
          if (cancelDeadline !== null) { cancelDeadline(); cancelDeadline = null }
          if (onAbort !== null && signal !== undefined) { signal.removeEventListener('abort', onAbort); onAbort = null }
        }
        yield chunk
        if (chunk !== null && typeof chunk === 'object' && chunk.type === 'finish') return
        pending = iterator.next()
        if (armed) pending.then(undefined, () => {})
      }
    } finally {
      if (cancelDeadline !== null) cancelDeadline()
      if (onAbort !== null && signal !== undefined) signal.removeEventListener('abort', onAbort)
      // 消费者提前停止（超时/宿主取消）时上游可能还挂在某个 await 上：尽力关闭但**不等**——
      // 生成器停在 await 时 return() 要排在那个 await 之后，await 它会让本流永远不结束。
      const close = iterator.return?.bind(iterator)
      if (close !== undefined) {
        try {
          const closing = close()
          if (closing !== undefined && typeof closing.then === 'function') closing.then(undefined, () => {})
        } catch {}
      }
    }
  })()

  // ---- 空响应幽灵文案（0.23.0）。上游把占位话术当正文回：正常 finish 之后再流出
  // 一段 text-delta/block-end。处置必须在流层做——比 agent/assistant-stream（宿主已
  // 消费完、只剩记录）更早，比改 pi-ai 的 EMPTY_RESPONSE 判定（改不动 node_modules
  // 内的另一包）可行。剥离策略：
  //   1. 文本块整块缓冲到 block-end 按全文判定（幽灵可能分多个增量到达，单段逐字
  //      匹配抓不到；也可能幽灵增量后面同块又跟正文），全文恰为 GHOST_TEXTS 之一
  //     （trim + 小写）→ 整块丢弃（含 block-start）；否则按原顺序补发 start/deltas/end。
  //      文本块本身很短（占位话术十几个字），缓冲不构成内存压力。
  //   2. synthetic 开启时：若整步因此变得没有任何内容（无工具调用、无保留正文、无思考）
  //      且 finish 是 stop/tool-calls，把 finish 改写成 EMPTY_RESPONSE 错误，走宿主
  //      失败路径 → agent/request-error → 规则引擎按 `EMPTY_RESPONSE` 规则重试。
  //      replayState 必须去掉：replay 校验按块数比对（replay.ts「block count does not
  //      match assistant content」），剥掉文本块后旧 envelope 已失配；错误 finish 不会
  //      被重放，直接丢弃该字段最稳。
  //   3. 保留了工具调用时只剥幽灵文本、不合成错误——工具循环照常回喂，不耗重试预算。
  // 挂载顺序刻意在首字超时**之后**（waterfall 后注册者先包外层）：ghost 先包住
  // firstToken 的流，缓冲逻辑按原始 chunk（含 block-start）工作；纯幽灵流对 firstToken
  // 是「有首字」，首字计时在 ghost 的剥离之后早已解除，两者互不干扰。
  const ghostText = (text) => {
    if (typeof text !== 'string') return false
    return GHOST_TEXTS.has(text.trim().toLowerCase())
  }

  const stripGhostText = (inner, synthetic, sessionRef) => (async function* () {
    const iterator = inner[Symbol.asyncIterator]()
    let sawToolCall = false
    let sawKeptText = false
    let sawReasoning = false
    /** index -> { start, deltas: string[] } 整块缓冲中的文本块 */
    const bufferedText = new Map()
    let finishChunk = null
    try {
      for await (const chunk of iterator) {
        if (chunk === null || typeof chunk !== 'object') { yield chunk; continue }
        if (chunk.type === 'block-start' && chunk.blockType === 'text') {
          bufferedText.set(chunk.index, { start: chunk, deltas: [] })
          continue
        }
        if (chunk.type === 'text-delta') {
          const buf = bufferedText.get(chunk.index)
          if (buf !== undefined) { buf.deltas.push(chunk.text ?? ''); continue }
          // 无 start 的孤立增量（delta-only 协议）：按单段判定，是幽灵就丢。
          if (ghostText(chunk.text)) continue
          sawKeptText = true
          yield chunk
          continue
        }
        if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
          const buf = bufferedText.get(chunk.index)
          bufferedText.delete(chunk.index)
          if (buf === undefined) {
            // delta-only 协议：没有 start 也没有缓冲，按全文判定。
            if (ghostText(chunk.block.text)) continue
            sawKeptText = true
            yield chunk
            continue
          }
          const full = buf.deltas.join('')
          if (ghostText(full) || ghostText(chunk.block.text)) continue // 整块丢弃
          sawKeptText = true
          yield buf.start
          for (const d of buf.deltas) yield { type: 'text-delta', index: chunk.index, text: d }
          yield chunk
          continue
        }
        if (chunk.type === 'reasoning-delta') sawReasoning = true
        if (chunk.type === 'tool-call-delta') sawToolCall = true
        if (chunk.type === 'finish') { finishChunk = chunk; continue }
        yield chunk
      }
      // 流结束仍有未收尾的缓冲块（上游异常截断）：按已有全文仲裁。
      for (const [index, buf] of bufferedText) {
        const full = buf.deltas.join('')
        if (ghostText(full)) continue
        sawKeptText = true
        yield buf.start
        for (const d of buf.deltas) yield { type: 'text-delta', index, text: d }
      }
      bufferedText.clear()
      if (finishChunk !== null) {
        const kind = finishChunk.reason?.kind
        const keptAny = sawToolCall || sawKeptText || sawReasoning
        if (synthetic && !keptAny && (kind === 'stop' || kind === 'tool-calls')) {
          const { replayState: _drop, ...finishWithoutReplay } = finishChunk
          record({ type: 'ghost-empty-stripped', agent: shortId(sessionRef ?? 'stream'), finish: kind, synthetic: true })
          ctx.logger.warn(`llm-error-retry: 上游占位文案已剥离，整步无内容，合成 EMPTY_RESPONSE（原 finish: ${kind}）`)
          yield {
            type: 'finish',
            reason: {
              kind: 'error',
              failure: {
                code: 'EMPTY_RESPONSE',
                message: `上游把「模型空转」占位文案当正文回，剥离后整步无内容（原 finish: ${kind}）`,
              },
            },
          }
          return
        }
        if (keptAny) {
          record({ type: 'ghost-text-stripped', agent: shortId(sessionRef ?? 'stream'), finish: kind, keptContent: true })
        }
        yield finishChunk
      }
    } finally {
      const close = iterator.return?.bind(iterator)
      if (close !== undefined) {
        try {
          const closing = close()
          if (closing !== undefined && typeof closing.then === 'function') closing.then(undefined, () => {})
        } catch {}
      }
    }
  })()

  const disposeFirstToken = ctx.on('llm/stream', (options, next) => {
    if (disposed || !firstTokenTimeout.enabled || firstTokenTimeout.timeoutMs <= 0) return next()
    if (options === null || typeof options !== 'object') return next()
    // 只约束 agent 主请求：compaction / session-title 显式带 purpose（压缩中途被打断会
    // 伤上下文），没有 sessionId 的零散调用也无从归属。
    if (options.purpose !== undefined || options.sessionId === undefined) return next()
    const inner = next()
    if (inner === null || inner === undefined || typeof inner[Symbol.asyncIterator] !== 'function') return inner
    const timeoutMs = firstTokenTimeout.timeoutMs
    const provider = String(options.provider ?? '?')
    const model = String(options.model ?? '?')
    return guardFirstToken(inner, timeoutMs, options.signal, () => {
      record({ type: 'first-token-timeout', agent: shortId(options.sessionId), provider, model, timeoutMs })
      ctx.logger.warn(`llm-error-retry: ${provider}/${model} 首字超时：${Math.round(timeoutMs / 1000)}s 内没有收到任何输出，中断本次请求`)
    })
  }, { global: true })

  const disposeGhostStrip = ctx.on('llm/stream', (options, next) => {
    if (disposed || !ghost.enabled) return next()
    if (options === null || typeof options !== 'object') return next()
    // 只约束 agent 主请求：compaction / session-title 显式带 purpose（压缩中途被打断会
    // 伤上下文），没有 sessionId 的零散调用也无从归属。
    if (options.purpose !== undefined || options.sessionId === undefined) return next()
    const inner = next()
    if (inner === null || inner === undefined || typeof inner[Symbol.asyncIterator] !== 'function') return inner
    return stripGhostText(inner, ghost.synthetic, options.sessionId)
  }, { global: true })

  // ---- 网页配置界面。响应绝不手写 content-length（gzip 中间件冲突）；
  // webServer 用 ctx.inject 异步等待（冷启动竞态防护）。
  const sendJson = (res, status, body) => {
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(body))
  }

  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 64 * 1024) { reject(new Error('body too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

  const handleRoute = async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname.replace(/\/+$/, '') || '/'
    if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'HEAD') {
      sendJson(res, 405, { ok: false, error: 'method not allowed' })
      return
    }
    if (path === UI_PATH) {
      if (req.method !== 'GET') { sendJson(res, 405, { ok: false, error: 'method not allowed' }); return }
      res.statusCode = 200
      res.setHeader('content-type', 'text/html; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      res.end(renderPage(yamlRules.map(({ code, delayMs, maxRetries }) => ({ code, delayMs, maxRetries })), reasoningLoop))
      return
    }
    if (path === `${UI_PATH}/api/config`) {
      if (req.method === 'GET' || req.method === 'HEAD') {
        sendJson(res, 200, {
          rules: rules.map(({ code, delayMs, maxRetries }) => ({ code, delayMs, maxRetries })),
          defaults: yamlRules.map(({ code, delayMs, maxRetries }) => ({ code, delayMs, maxRetries })),
          honorRetryAfterMaxMs,
          firstTokenTimeout,
          notMultimodal,
          reasoningLoop,
          source: rulesSource,

          waiting: waiters.size,
          lastEvents: recent.slice(0, 12),
        })
        return
      }
      try {
        const body = JSON.parse(await readBody(req) || '{}')
        const next = validateRules(body.rules)
        // 设置缺省时保留当前值，便于只改规则的旧客户端继续工作。
        const nextHonor = body.honorRetryAfterMaxMs === undefined
          ? honorRetryAfterMaxMs
          : validateHonorRetryAfter(body.honorRetryAfterMaxMs)
        const nextFirstToken = body.firstTokenTimeout === undefined
          ? firstTokenTimeout
          : validateFirstTokenTimeout(body.firstTokenTimeout)
        const nextNotMultimodal = body.notMultimodal === undefined
          ? notMultimodal
          : validateNotMultimodal(body.notMultimodal)
        const nextReasoningLoop = body.reasoningLoop === undefined
          ? reasoningLoop
          : validateReasoningLoop(body.reasoningLoop)
        rules = next
        honorRetryAfterMaxMs = nextHonor
        firstTokenTimeout = nextFirstToken
        notMultimodal = nextNotMultimodal
        reasoningLoop = nextReasoningLoop
        rulesSource = 'file'
        migratedDefaults = []
        // 整份列表落盘（含 configVersion），删掉的默认规则因此不会再被补回来。
        persistRules()
        record({ type: 'saved', source: 'ui', rules: rules.map(({ code, delayMs, maxRetries }) => `${code}->${delayMs}ms x${maxRetries}`), honorRetryAfterMaxMs, firstTokenTimeout: nextFirstToken, notMultimodal: nextNotMultimodal, reasoningLoop: nextReasoningLoop })
        ctx.logger.info(`llm-error-retry: rules saved via UI -> ${rules.map(({ code, delayMs, maxRetries }) => `${code}->${Math.round(delayMs / 1000)}s x${maxRetries}`).join(', ') || '(none, pass-through)'}; Retry-After 采信上限 ${Math.round(nextHonor / 1000)}s${nextHonor === 0 ? '（忽略服务端提示）' : ''}`)
        sendJson(res, 200, { ok: true })
      } catch (error) {
        sendJson(res, 400, { ok: false, error: String((error && error.message) || error) })
      }
      return
    }
    sendJson(res, 404, { ok: false, error: 'not found: ' + path })
  }

  // 补丁重组可能「先建新 fiber、后销旧 fiber」：同名 prefix 路由仍被旧 fiber
  // 占着时 register 抛 duplicate —— 捕获并在旧注册释放后轮询抢回。
  let routeDisposer = null
  let routeRetries = 0
  const tryRegister = (webServer) => {
    if (disposed || routeDisposer !== null) return
    try {
      routeDisposer = webServer.register({ kind: 'prefix', path: UI_PATH, handler: handleRoute })
      ctx.logger.info(`llm-error-retry: config UI mounted at ${UI_PATH}`)
    } catch {
      routeDisposer = null
    }
  }
  ctx.inject(['webServer'], (scope) => {
    tryRegister(scope.webServer)
    if (routeDisposer === null && !disposed) {
      ctx.logger.warn('llm-error-retry: UI route busy (previous generation still unmounting), retrying…')
      const stopRetry = ctx.interval(() => {
        routeRetries += 1
        tryRegister(scope.webServer)
        if (routeDisposer !== null || disposed || routeRetries >= 50) {
          stopRetry()
          if (routeDisposer === null && !disposed) {
            ctx.logger.error('llm-error-retry: UI route registration gave up after retries; retry rules still active')
          }
        }
      }, 200)
      scope.effect(() => stopRetry, 'llm-error-retry: route retry timer')
    }
  })

  record({ type: 'mounted', rules: rules.map(({ code, delayMs, maxRetries }) => `${code}->${delayMs}ms x${maxRetries}`) })
  if (migratedDefaults.length > 0) {
    ctx.logger.info(`llm-error-retry: 旧的规则文件缺少内置默认，已补入 ${migratedDefaults.length} 条（${migratedDefaults.join(', ')}）并升级为 configVersion ${CONFIG_VERSION}；原有规则的位置与参数不变`)
  }
  ctx.logger.info(`llm-error-retry: mounted with ${rules.length} rule(s) [source: ${rulesSource}] -> ${rules.map(({ code, delayMs, maxRetries }) => `${code}->${Math.round(delayMs / 1000)}s x${maxRetries}`).join(', ') || '(none, pass-through)'}; 首字超时 ${firstTokenTimeout.enabled ? Math.round(firstTokenTimeout.timeoutMs / 1000) + 's' : '已关闭'}`)

  ctx.effect(() => () => {
    disposed = true
    disposeListener()
    disposeCleanup()
    disposeStreamWatch()
    disposeTurnStopping()
    disposeSessionWatch()
    disposeFirstToken()
    disposeGhostStrip()
    if (routeDisposer !== null) routeDisposer()
    for (const wake of waiters) wake(false)
    waiters.clear()
  }, 'llm-error-retry: unmount listener, UI route, and release pending retry waits')
}
