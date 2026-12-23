/**
 * 行为自检：规则文件迁移、默认规则可见性、删除后不复活。
 *
 * 为什么不是纯静态断言：这三件事全在 `apply()` 的启动路径上，而那里依赖 `ctx`
 * （logger / effect / on / inject）。用一份最小 ctx 桩把 `apply()` 真跑起来，
 * 观察实际生效的规则集与写出的文件，比断言源码里有没有某个字符串可靠得多。
 *
 * 与 `validate.mjs` 的分工：那边查包形状与语法，这边查行为。CI 两个都跑。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
// 必须走 file:// URL：Windows 上裸的 `D:\…` 被 ESM 解析器当成协议 d:。
const { apply, DEFAULT_RULES, mergeRulesWithDefaults, validateRules, validateReasoningLoop } = await import(pathToFileURL(join(root, 'host.mjs')).href)

let passed = 0
let failed = 0
const results = []

/** 用例可以是同步的，也可以返回 Promise（配置路由的端到端用例要发 HTTP 请求）。 */
async function test(name, fn) {
  try {
    await fn()
    passed += 1
    results.push('  ok   ' + name)
  } catch (error) {
    failed += 1
    results.push('  FAIL ' + name + '\n       ' + String((error && error.message) || error).split('\n').join('\n       '))
  }
}

/** 最小 ctx 桩：只实现 apply() 真正会碰到的方法，全部为空操作。 */
function makeCtx() {
  const logs = []
  const disposers = []
  /** 注册进 webServer 的 prefix 路由：POST 保存要靠它，端到端用例自己发请求。 */
  const routes = []
  /** 事件名 -> 监听器：`agent/request-error` 的用例要自己驱动瀑布。 */
  const listeners = new Map()
  /** 事件名 -> ctx.on 的注册选项：确认走 prepend、两个失败入口一起注册。 */
  const listenerOptions = new Map()
  const ctx = {
    logger: {
      info: (msg) => { logs.push(['info', String(msg)]) },
      warn: (msg) => { logs.push(['warn', String(msg)]) },
      error: (msg) => { logs.push(['error', String(msg)]) },
    },
    on: (event, handler, options) => { listeners.set(event, handler); if (options !== undefined) listenerOptions.set(event, options); return () => { listeners.delete(event); listenerOptions.delete(event) } },
    // Cordis 的 effect 会立刻执行回调，返回的清理函数才在卸载时调用。
    effect: (fn) => { if (typeof fn === 'function') { const cleanup = fn(); if (typeof cleanup === 'function') disposers.push(cleanup) } return () => {} },
    inject: (deps, cb) => {
      // apply() 用 ctx.inject(['webServer'], scope => …) 挂 UI；桩里立刻回调，
      // webServer.register 只把 handler 记下来，不真起端口。
      if (deps.includes('webServer') && typeof cb === 'function') {
        cb({
          webServer: {
            register: ({ path, handler }) => { routes.push({ path, handler }); return () => {} },
          },
          effect: (fn) => { if (typeof fn === 'function') { const cleanup = fn(); if (typeof cleanup === 'function') disposers.push(cleanup) } return () => {} },
        })
      }
      return () => {}
    },
    interval: () => () => {},
    // 退避睡眠走 ctx.timeout，桩必须是真定时器：假定时器会让重试用例永远挂住。
    timeout: (fn, ms) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer) },
    agents: { list: () => [] },
    sessions: {},
    logs,
    routes,
    listeners,
    listenerOptions,
    dispose: () => { for (const d of disposers) { try { d() } catch { /* 桩的清理失败与被测行为无关 */ } } },
  }
  return ctx
}

/**
 * 假 agent + 假 session：`agent/request-error` 的用例靠它观察注入了什么。
 * `ownEvents()` 返回空数组——重试链号由此从 1 起算，不需要真会话日志。
 */
function makeAgent(id = 'agent-under-test') {
  const appended = []
  const agent = {
    id,
    session: {
      ownEvents: () => [],
      append: (type, payload) => { appended.push({ type, payload }); return { seq: appended.length } },
      surface: { nodes: [] },
      eventAt: () => undefined,
      deriveEventMessage: () => null,
    },
  }
  // llm/retry 与 llm/retry-started 也走 session.append，只看注入的提示必须按类型筛。
  agent.notices = () => appended.filter((entry) => entry.type === 'user/message')
  return { agent, appended }
}

/** 在临时数据目录里跑一次 apply()，返回生效规则与写出的文件内容。 */
function boot(rulesFileContent, extraConfig) {
  const dir = mkdtempSync(join(tmpdir(), 'ler-selfcheck-'))
  const rulesFile = join(dir, 'rules.json')
  if (rulesFileContent !== undefined) writeFileSync(rulesFile, rulesFileContent)
  const ctx = makeCtx()
  apply(ctx, { dataDir: dir, ...extraConfig })
  const config = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'))
  const written = existsSync(rulesFile) ? readFileSync(rulesFile, 'utf8') : null
  ctx.dispose()
  rmSync(dir, { recursive: true, force: true })
  return { rules: config.rules, source: config.rulesSource, written, input: rulesFileContent ?? null, logs: ctx.logs, status: config }
}

/**
 * 从配置路由上取 GET/POST 的 handler。apply() 只在该依赖出现时才挂路由，
 * 这里断言它确实挂上了——没挂上时后面的用例会拿到 undefined 而不是静默跳过。
 */
function routeHandlers(routes) {
  assert.equal(routes.length, 1, 'apply() 应该往 webServer 注册恰好一条 UI 路由')
  const handler = routes[0].handler
  assert.equal(typeof handler, 'function')
  return handler
}

/** 造一对假的 req/res，跑一遍 handler，返回 { status, body }。body 对 HTML 路由是原文。 */
async function callRoute(handler, method, path, body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), 'utf8')]
  const req = {
    method,
    url: path,
    on: (event, cb) => {
      if (event === 'data') for (const chunk of chunks) cb(chunk)
      // 'end' 与 'error' 下一拍触发：readBody 已经把两个回调都挂上了。
      if (event === 'end') setImmediate(cb)
    },
  }
  const res = {
    statusCode: 0,
    headers: {},
    setHeader(name, value) { this.headers[name] = value },
    end(text) { this.body = text },
  }
  await handler(req, res)
  return { status: res.statusCode, raw: res.body }
}

/** 在临时目录里启动一次 apply()，保留 ctx 与 dataDir 供用例发请求后检查落盘结果。 */
function bootLive(rulesFileContent, extraConfig) {
  const dir = mkdtempSync(join(tmpdir(), 'ler-selfcheck-live-'))
  const rulesFile = join(dir, 'rules.json')
  if (rulesFileContent !== undefined) writeFileSync(rulesFile, rulesFileContent)
  const ctx = makeCtx()
  apply(ctx, { dataDir: dir, ...extraConfig })
  const handler = routeHandlers(ctx.routes)
  const callJson = async (method, body) => {
    const out = await callRoute(handler, method, '/llm-error-retry/api/config', body)
    return { ...out, body: out.raw === undefined ? undefined : JSON.parse(out.raw) }
  }
  return {
    ctx,
    dir,
    rulesFile,
    call: callJson,
    callPath: (method, path, body) => callRoute(handler, method, path, body),
    readFile: () => (existsSync(rulesFile) ? readFileSync(rulesFile, 'utf8') : null),
    close: () => { ctx.dispose(); rmSync(dir, { recursive: true, force: true }) },
  }
}

const codesOf = (rules) => rules.map((rule) => rule.code)
const DEFAULT_CODES = codesOf(DEFAULT_RULES)

await test('DEFAULT_RULES 里有 8 条，码值不重复', () => {
  assert.equal(DEFAULT_RULES.length, 8)
  assert.equal(new Set(DEFAULT_CODES.map((c) => c.toUpperCase())).size, DEFAULT_RULES.length)
})

await test('没有规则文件时用内置默认，且不写文件', () => {
  const out = boot(undefined)
  assert.deepEqual(codesOf(out.rules), DEFAULT_CODES)
  assert.equal(out.written, null, '只是读默认值，不该落下 rules.json')
})

await test('旧格式文件（无 configVersion）会补入缺失的默认', () => {
  const out = boot(JSON.stringify({ rules: [{ code: '402', delayMs: 10000, maxRetries: 5 }] }))
  assert.deepEqual(codesOf(out.rules), ['402', ...DEFAULT_CODES], '用户那条保持第一，默认补在后面')
})

await test('迁移后写出的文件带 configVersion: 2', () => {
  const out = boot(JSON.stringify({ rules: [{ code: '402', delayMs: 10000, maxRetries: 5 }] }))
  assert.notEqual(out.written, null, '迁移必须落盘，否则下次启动还要再合一次')
  assert.equal(JSON.parse(out.written).configVersion, 2)
})

await test('迁移保留用户规则的参数，只补缺的码', () => {
  const out = boot(JSON.stringify({ rules: [{ code: '429', delayMs: 120000, maxRetries: 99 }] }))
  const first = out.rules[0]
  assert.equal(first.code, '429')
  assert.equal(first.delayMs, 120000, '用户改过的休眠不能被默认的 5000 覆盖')
  assert.equal(first.maxRetries, 99, '用户改过的次数不能被默认的 5 覆盖')
  assert.equal(codesOf(out.rules).filter((c) => c === '429').length, 1, '同一个码不能出现两次')
})

await test('迁移时用户码与默认码忽略大小写去重', () => {
  const out = boot(JSON.stringify({ rules: [{ code: 'transport', delayMs: 8000, maxRetries: 2 }] }))
  const hits = codesOf(out.rules).filter((c) => c.toUpperCase() === 'TRANSPORT')
  assert.equal(hits.length, 1, '小写的 transport 与默认的 TRANSPORT 是同一个码')
  assert.equal(out.rules.find((r) => r.code.toUpperCase() === 'TRANSPORT').delayMs, 8000)
})

await test('2 号文件即权威：删掉的默认不会复活', () => {
  // 用户删了 7 条、只留 429，然后点保存 —— 落盘的就是这份 2 号文件。
  const kept = [{ code: '429', delayMs: 5000, maxRetries: 5 }]
  const input = JSON.stringify({ configVersion: 2, rules: kept, honorRetryAfterMaxMs: 10000 })
  const out = boot(input)
  assert.deepEqual(codesOf(out.rules), ['429'], '2 号文件里没有的码不许被补回来')
  assert.equal(out.written, input, '2 号文件不该被再次改写')
})

await test('2 号文件支持空列表（全关 = 全部交给下游路由）', () => {
  const out = boot(JSON.stringify({ configVersion: 2, rules: [] }))
  assert.deepEqual(codesOf(out.rules), [], '空列表是合法状态，不能回落到默认')
})

await test('旧文件里的空列表也会补入默认（空不是「用户全删了」的意思）', () => {
  // 1 号文件没有 configVersion，空 rules 只说明「那时候没存规则」，不代表用户逐条删过。
  const out = boot(JSON.stringify({ rules: [] }))
  assert.deepEqual(codesOf(out.rules), DEFAULT_CODES)
})

await test('文件坏掉时回落到 yaml 默认并说明原因', () => {
  const out = boot('{ this is not json')
  assert.deepEqual(codesOf(out.rules), DEFAULT_CODES)
  assert.match(out.source, /覆盖文件被忽略/, 'source 必须写明为什么没用文件')
})

await test('mergeRulesWithDefaults 只补缺、不重排', () => {
  const fileRules = validateRules([{ code: 'zzz', delayMs: 1000, maxRetries: 1 }])
  const defaults = validateRules([{ code: '429', delayMs: 5000, maxRetries: 5 }, { code: 'zzz', delayMs: 9000, maxRetries: 9 }])
  const merged = mergeRulesWithDefaults(fileRules, defaults)
  assert.deepEqual(codesOf(merged.rules), ['zzz', '429'])
  assert.deepEqual(merged.added, ['429'])
  assert.equal(merged.rules[0].delayMs, 1000, '用户那条原封不动')
})

await test('挂载日志会说明这次迁移补了几条', () => {
  const out = boot(JSON.stringify({ rules: [{ code: '402', delayMs: 10000, maxRetries: 5 }] }))
  const line = out.logs.map(([, msg]) => msg).find((msg) => msg.includes('已补入'))
  assert.notEqual(line, undefined, '静默迁移会让「怎么突然多出 8 行」无从解释')
  assert.match(line, /已补入 8 条/)
})

await test('GET 配置把默认规则一并交给界面', async () => {
  const live = bootLive(JSON.stringify({ rules: [{ code: '402', delayMs: 10000, maxRetries: 5 }] }))
  try {
    const out = await live.call('GET')
    assert.equal(out.status, 200)
    assert.deepEqual(codesOf(out.body.rules), ['402', ...DEFAULT_CODES], '列表里必须有那 8 条默认')
    assert.deepEqual(codesOf(out.body.defaults), DEFAULT_CODES, '「恢复默认规则」按钮靠这个字段')
  } finally {
    live.close()
  }
})

await test('POST 保存写出的文件带 configVersion: 2', async () => {
  const live = bootLive(JSON.stringify({ rules: [{ code: '402', delayMs: 10000, maxRetries: 5 }] }))
  try {
    const kept = [
      { code: '429', delayMs: 3000, maxRetries: 2 },
      { code: 'TIMEOUT', delayMs: 7000, maxRetries: 4 },
    ]
    const out = await live.call('POST', { rules: kept, honorRetryAfterMaxMs: 5000 })
    assert.equal(out.status, 200)
    assert.equal(out.body.ok, true)
    const written = JSON.parse(live.readFile())
    assert.equal(written.configVersion, 2, '不带这个标记，下次启动会把默认又补回来')
    assert.deepEqual(codesOf(written.rules), ['429', 'TIMEOUT'], '存的就是界面上的这份列表')
    assert.equal(written.honorRetryAfterMaxMs, 5000)
  } finally {
    live.close()
  }
})

await test('POST 保存后重启，删掉的默认不会复活', async () => {
  const live = bootLive(JSON.stringify({ rules: [{ code: '402', delayMs: 10000, maxRetries: 5 }] }))
  let saved
  try {
    await live.call('POST', { rules: [{ code: '429', delayMs: 3000, maxRetries: 2 }] })
    saved = live.readFile()
  } finally {
    live.close()
  }
  const restarted = boot(saved)
  assert.deepEqual(codesOf(restarted.rules), ['429'], '这是本版的核心承诺：删掉的默认不再回来')
})

await test('POST 全空列表也能存（等于关掉规则引擎）', async () => {
  const live = bootLive(JSON.stringify({ rules: [{ code: '402', delayMs: 10000, maxRetries: 5 }] }))
  try {
    const out = await live.call('POST', { rules: [] })
    assert.equal(out.status, 200)
    assert.deepEqual(JSON.parse(live.readFile()).rules, [])
  } finally {
    live.close()
  }
})

await test('POST 坏规则报 400，且不写坏文件', async () => {
  const live = bootLive(JSON.stringify({ rules: [{ code: '402', delayMs: 10000, maxRetries: 5 }] }))
  try {
    const before = live.readFile()
    const out = await live.call('POST', { rules: [{ code: '', delayMs: 5000, maxRetries: 1 }] })
    assert.equal(out.status, 400)
    assert.equal(out.body.ok, false)
    assert.match(String(out.body.error), /code must be non-empty/)
    assert.equal(live.readFile(), before, '校验失败不许动已经生效的文件')
  } finally {
    live.close()
  }
})

await test('备用页把默认规则内联成 JSON 交给按钮，不靠宿主作用域', async () => {
  const live = bootLive(undefined)
  try {
    const out = await live.callPath('GET', '/llm-error-retry')
    assert.equal(out.status, 200)
    // 浏览器里没有 host.mjs 的模块作用域：裸标识符 DEFAULT_RULES 会 ReferenceError。
    // 判据是「赋值语句之外还引用了它」——那才是宿主的那个数组，页面上应该是内联的副本。
    const refs = [...out.raw.matchAll(/DEFAULT_RULES/g)].length
    const declares = [...out.raw.matchAll(/var DEFAULT_RULES =/g)].length
    assert.equal(declares, 1, '页面脚本应当自己声明一次 DEFAULT_RULES')
    assert.equal(refs, declares + 1, '除声明外只该在「恢复内置默认」里读它一次；多出来的引用就是宿主作用域泄漏')
    const injected = /var DEFAULT_RULES = (\[.*?\]);/s.exec(out.raw)
    assert.notEqual(injected, null, '默认必须内联进页面脚本')
    assert.deepEqual(codesOf(JSON.parse(injected[1])), DEFAULT_CODES, '补丁行没写 config.rules 时，内联的就是代码内置的 8 条')
  } finally {
    live.close()
  }
})

/**
 * 驱动一次 `agent/request-error` 瀑布。
 * @param {object} live - bootLive() 的返回值，从中取监听器。
 * @param {object} agent - 假 agent。
 * @param {object} payload - 事件载荷（turn / step / provider / failure）。
 * @returns {Promise<{ action: unknown, nextCalls: number }>} 监听器返回值与 next() 被调用的次数。
 */
async function driveRequestError(live, agent, payload) {
  const handler = live.ctx.listeners.get('agent/request-error')
  assert.equal(typeof handler, 'function', 'apply() 应当注册 agent/request-error')
  let nextCalls = 0
  const next = () => { nextCalls += 1; return Promise.resolve('downstream') }
  const action = await handler({ agent, signal: undefined, ...payload }, next)
  return { action, nextCalls }
}

/**
 * 驱动一次新宿主（DSH >= 0.4.0-alpha.1）的 agent/request-finish 瀑布。
 * @param {object} live - bootLive() 的返回值，从中取监听器。
 * @param {object} agent - 假 agent。
 * @param {object} payload - 事件载荷（turn / step / config / reason）。
 * @returns {Promise<{ action: unknown, nextCalls: number }>} 监听器返回值与 next() 被调用的次数。
 */
async function driveRequestFinish(live, agent, payload) {
  const handler = live.ctx.listeners.get('agent/request-finish')
  assert.equal(typeof handler, 'function', 'apply() 应当注册 agent/request-finish')
  let nextCalls = 0
  const next = () => { nextCalls += 1; return Promise.resolve('downstream') }
  const action = await handler({ agent, signal: undefined, ...payload }, next)
  return { action, nextCalls }
}

/** 「思考陷入病态重复」的一次典型失败：code 与报文两路都命中。 */
const LOOP_FAILURE = { code: 'REASONING_LOOP', message: '模型X陷入病态重复，已中止本轮（**不是**输出 token 上限）。' }

await test('reasoningLoop 缺省时用内置文案，且能校验到坏值', () => {
  const resolved = validateReasoningLoop(undefined)
  assert.equal(resolved.enabled, true)
  assert.equal(resolved.maxNotices, 1)
  assert.match(resolved.text, /换一种思路/)
  assert.throws(() => validateReasoningLoop({ maxNotices: 0 }), /maxNotices/)
  assert.throws(() => validateReasoningLoop({ maxNotices: 11 }), /maxNotices/)
  assert.throws(() => validateReasoningLoop({ enabled: 'yes' }), /enabled/)
  assert.throws(() => validateReasoningLoop({ text: '   ' }), /text/)
})

await test('病态重复先注入配置的回复内容，再按规则重试', async () => {
  const live = bootLive(undefined, {
    rules: [{ code: 'msg~病态重复', delayMs: 100, maxRetries: 5 }],
    reasoningLoop: { enabled: true, maxNotices: 2, text: '不要重复刚才那段推理。' },
  })
  try {
    const { agent, appended } = makeAgent()
    const { action } = await driveRequestError(live, agent, { turn: 1, step: 1, provider: 'p1', failure: LOOP_FAILURE })
    assert.deepEqual(action, { kind: 'retry' }, '命中规则就该原地重试')
    const notice = agent.notices()[0]
    assert.notEqual(notice, undefined, '重试前必须先追加一条模型可见的提示')
    assert.equal(notice.payload.content[0].text, '不要重复刚才那段推理。', '注入的必须是配置的那段文字')
    assert.equal(notice.payload.source.kind, 'llm-error-retry-loop-notice')
  } finally {
    live.close()
  }
})

await test('注入满 maxNotices 条后不再重试，直接放行给下游路由', async () => {
  const live = bootLive(undefined, {
    rules: [{ code: 'msg~病态重复', delayMs: 100, maxRetries: 5 }],
    reasoningLoop: { enabled: true, maxNotices: 1, text: '换一种思路。' },
  })
  try {
    const { agent } = makeAgent()
    const first = await driveRequestError(live, agent, { turn: 1, step: 1, provider: 'p1', failure: LOOP_FAILURE })
    assert.deepEqual(first.action, { kind: 'retry' })
    assert.equal(agent.notices().length, 1)
    const second = await driveRequestError(live, agent, { turn: 1, step: 1, provider: 'p1', failure: LOOP_FAILURE })
    assert.equal(second.action, 'downstream', '提示用完就该交给下游换模型')
    assert.equal(second.nextCalls, 1, '放行必须真的调 next()：返回 undefined 会短路整条链')
    assert.equal(agent.notices().length, 1, '达到上限后不许再注入')
  } finally {
    live.close()
  }
})

await test('病态重复的注入计数按轮重置', async () => {
  const live = bootLive(undefined, {
    rules: [{ code: 'msg~病态重复', delayMs: 100, maxRetries: 5 }],
    reasoningLoop: { enabled: true, maxNotices: 1, text: '换一种思路。' },
  })
  try {
    const { agent } = makeAgent()
    await driveRequestError(live, agent, { turn: 1, step: 1, provider: 'p1', failure: LOOP_FAILURE })
    await driveRequestError(live, agent, { turn: 1, step: 1, provider: 'p1', failure: LOOP_FAILURE })
    assert.equal(agent.notices().length, 1)
    const fresh = await driveRequestError(live, agent, { turn: 2, step: 1, provider: 'p1', failure: LOOP_FAILURE })
    assert.deepEqual(fresh.action, { kind: 'retry' }, '换了新轮，提示预算应当重新给')
    assert.equal(agent.notices().length, 2)
  } finally {
    live.close()
  }
})

await test('关掉 reasoningLoop 后不注入任何内容，只按规则重试', async () => {
  const live = bootLive(undefined, {
    rules: [{ code: 'msg~病态重复', delayMs: 100, maxRetries: 5 }],
    reasoningLoop: { enabled: false, maxNotices: 1, text: '不该出现。' },
  })
  try {
    const { agent } = makeAgent()
    const { action } = await driveRequestError(live, agent, { turn: 1, step: 1, provider: 'p1', failure: LOOP_FAILURE })
    assert.deepEqual(action, { kind: 'retry' })
    assert.deepEqual(agent.notices(), [], '关掉后不许往会话里塞提示')
  } finally {
    live.close()
  }
})

await test('code 被改写成 UNKNOWN 时，靠报文里的「病态重复」仍然命中', async () => {
  const live = bootLive(undefined, {
    rules: [{ code: 'msg~病态重复', delayMs: 100, maxRetries: 5 }],
    reasoningLoop: { enabled: true, maxNotices: 1, text: '换一种思路。' },
  })
  try {
    const { agent } = makeAgent()
    const { action } = await driveRequestError(live, agent, {
      turn: 1, step: 1, provider: 'p1',
      failure: { code: 'UNKNOWN', message: '模型Y陷入病态重复，已中止本轮。' },
    })
    assert.deepEqual(action, { kind: 'retry' }, '中间层抹掉机器码时仍要认得出来')
    assert.equal(agent.notices().length, 1)
  } finally {
    live.close()
  }
})

await test('别的失败不触发病态重复的注入', async () => {
  const live = bootLive(undefined, {
    rules: [{ code: '429', delayMs: 100, maxRetries: 5 }],
    reasoningLoop: { enabled: true, maxNotices: 1, text: '不该出现。' },
  })
  try {
    const { agent } = makeAgent()
    const { action } = await driveRequestError(live, agent, {
      turn: 1, step: 1, provider: 'p1',
      failure: { code: 'RATE_LIMIT', status: 429, message: 'rate limit exceeded' },
    })
    assert.deepEqual(action, { kind: 'retry' }, '429 仍然按规则重试')
    assert.deepEqual(agent.notices(), [], '限流不该收到「换一种思路」的提示')
  } finally {
    live.close()
  }
})

await test('honorRetryAfterMaxMs=0 不设上限：按服务端 Retry-After 全额等待', async () => {
  const live = bootLive(JSON.stringify({
    configVersion: 2,
    rules: [{ code: '429', delayMs: 100, maxRetries: 5 }],
    honorRetryAfterMaxMs: 0,
  }))
  try {
    const { agent } = makeAgent()
    const { action } = await driveRequestError(live, agent, {
      turn: 1, step: 1, provider: 'p1',
      failure: { code: 'RATE_LIMIT', status: 429, message: 'rate limit exceeded', providerRetryAfterMs: 300 },
    })
    assert.deepEqual(action, { kind: 'retry' })
    const status = JSON.parse(readFileSync(join(live.dir, 'status.json'), 'utf8'))
    const sleeping = status.lastEvents.find((e) => e.type === 'sleeping')
    assert.equal(sleeping.delayMs, 300, '0 = 不设上限，必须按服务端返回的 300ms 等待')
    assert.equal(sleeping.providerRetryAfterMs, 300)
    assert.equal(sleeping.cappedBy, undefined, '不设上限时不该记录截断值')
  } finally {
    live.close()
  }
})

await test('honorRetryAfterMaxMs>0 时仍把服务端提示截到上限', async () => {
  const live = bootLive(JSON.stringify({
    configVersion: 2,
    rules: [{ code: '429', delayMs: 100, maxRetries: 5 }],
    honorRetryAfterMaxMs: 200,
  }))
  try {
    const { agent } = makeAgent()
    const { action } = await driveRequestError(live, agent, {
      turn: 1, step: 1, provider: 'p1',
      failure: { code: 'RATE_LIMIT', status: 429, message: 'rate limit exceeded', providerRetryAfterMs: 600 },
    })
    assert.deepEqual(action, { kind: 'retry' })
    const status = JSON.parse(readFileSync(join(live.dir, 'status.json'), 'utf8'))
    const sleeping = status.lastEvents.find((e) => e.type === 'sleeping')
    assert.equal(sleeping.delayMs, 200, '>0 仍是上限：600ms 截到 200ms')
    assert.equal(sleeping.providerRetryAfterMs, 600)
    assert.equal(sleeping.cappedBy, 200)
  } finally {
    live.close()
  }
})

await test('服务端提示比规则短时不缩短等待（上限语义只调大不调小）', async () => {
  const live = bootLive(JSON.stringify({
    configVersion: 2,
    rules: [{ code: '429', delayMs: 300, maxRetries: 5 }],
    honorRetryAfterMaxMs: 0,
  }))
  try {
    const { agent } = makeAgent()
    const { action } = await driveRequestError(live, agent, {
      turn: 1, step: 1, provider: 'p1',
      failure: { code: 'RATE_LIMIT', status: 429, message: 'rate limit exceeded', providerRetryAfterMs: 100 },
    })
    assert.deepEqual(action, { kind: 'retry' })
    const status = JSON.parse(readFileSync(join(live.dir, 'status.json'), 'utf8'))
    const sleeping = status.lastEvents.find((e) => e.type === 'sleeping')
    assert.equal(sleeping.delayMs, 300, '服务端只要求等 100ms 时仍按规则 300ms 走')
    assert.equal(sleeping.providerRetryAfterMs, undefined)
  } finally {
    live.close()
  }
})

await test('GET/POST 带 reasoningLoop，保存后写进 rules.json 并在重启后生效', async () => {
  const live = bootLive(undefined, { reasoningLoop: { enabled: true, maxNotices: 1, text: '部署默认。' } })
  let saved
  try {
    const got = await live.call('GET')
    assert.equal(got.body.reasoningLoop.text, '部署默认。', '补丁行的值要先出现在界面上')
    const post = await live.call('POST', {
      rules: [{ code: 'msg~病态重复', delayMs: 100, maxRetries: 5 }],
      reasoningLoop: { enabled: false, maxNotices: 3, text: '界面改过。' },
    })
    assert.equal(post.status, 200)
    saved = live.readFile()
  } finally {
    live.close()
  }
  assert.deepEqual(JSON.parse(saved).reasoningLoop, { enabled: false, maxNotices: 3, text: '界面改过。' })
  const restarted = boot(saved)
  assert.deepEqual(restarted.status.reasoningLoop, { enabled: false, maxNotices: 3, text: '界面改过。' }, '重启后必须沿用界面保存的那份')
})

await test('POST 坏 reasoningLoop 报 400，且不动已生效的文件', async () => {
  const live = bootLive(undefined, { reasoningLoop: { enabled: true, maxNotices: 1, text: '部署默认。' } })
  try {
    const before = live.readFile()
    const out = await live.call('POST', { rules: [], reasoningLoop: { maxNotices: 99 } })
    assert.equal(out.status, 400)
    assert.match(String(out.body.error), /maxNotices/)
    assert.equal(live.readFile(), before, '校验失败不许落盘')
  } finally {
    live.close()
  }
})

await test('备用页把默认回复内容内联进脚本，且不会被 </script> 截断', async () => {
  const tricky = '换一种思路</script><script>alert(1)</script>'
  const live = bootLive(undefined, { reasoningLoop: { enabled: true, maxNotices: 2, text: tricky } })
  try {
    const out = await live.callPath('GET', '/llm-error-retry')
    assert.equal(out.status, 200)
    assert.equal([...out.raw.matchAll(/<\/script>\s*<script>alert\(1\)/g)].length, 0, '用户文本里的 </script> 不许原样落地')
    const injected = /var DEFAULT_LOOP_TEXT = "(.*?)";/s.exec(out.raw)
    assert.notEqual(injected, null, '默认回复内容必须内联，页面脚本才能初始化和「恢复默认」')
    assert.equal(JSON.parse('"' + injected[1] + '"'), tricky, '转义后解析回来必须还是原文')
  } finally {
    live.close()
  }
})

await test('同时保留旧宿主入口并注册新宿主 agent/request-finish（都 prepend，卸载都释放）', () => {
  const live = bootLive(undefined, { rules: [] })
  try {
    assert.equal(typeof live.ctx.listeners.get('agent/request-error'), 'function', '旧宿主 agent/request-error 不能丢')
    assert.equal(typeof live.ctx.listeners.get('agent/request-finish'), 'function', '新宿主 agent/request-finish 必须注册')
    assert.equal(live.ctx.listenerOptions.get('agent/request-error')?.prepend, true, '旧入口应 prepend 到最外层')
    assert.equal(live.ctx.listenerOptions.get('agent/request-finish')?.prepend, true, '新入口应 prepend 到最外层')
  } finally {
    live.close()
  }
  assert.equal(live.ctx.listeners.size, 0, 'dispose 后两个入口的监听都该移除')
})

await test('新宿主成功的结束原因（stop/tool-calls/max-tokens）原样放行，不重试也不写会话', async () => {
  for (const kind of ['stop', 'tool-calls', 'max-tokens']) {
    const live = bootLive(undefined, { rules: [{ code: '429', delayMs: 100, maxRetries: 5 }, { code: 'msg~任何', delayMs: 100, maxRetries: 5 }] })
    try {
      const { agent, appended } = makeAgent()
      const out = await driveRequestFinish(live, agent, {
        turn: 1, step: 1, config: { provider: 'p1' },
        reason: { kind, message: '不是失败' },
      })
      assert.equal(out.action, 'downstream', kind + ' 必须原样交给下游')
      assert.equal(out.nextCalls, 1, kind + ' 必须正好调用一次 next()')
      assert.equal(appended.length, 0, kind + ' 不是失败，不能写 llm/retry 事件')
    } finally {
      live.close()
    }
  }
})

await test('新宿主 error/aborted 的失败从 config.provider 与 reason.failure 取值并按规则重试', async () => {
  for (const kind of ['error', 'aborted']) {
    const live = bootLive(undefined, { rules: [{ code: '429', delayMs: 100, maxRetries: 5 }] })
    try {
      const { agent, appended } = makeAgent()
      const out = await driveRequestFinish(live, agent, {
        turn: 1, step: 2, provider: 'NOT-THIS-ONE', config: { provider: 'provider-from-config' },
        reason: { kind, message: '请求失败', failure: { code: 'RATE_LIMIT', status: 429, message: 'rate limit exceeded' } },
      })
      assert.deepEqual(out.action, { kind: 'retry' }, kind + ' 命中规则应当返回 retry')
      assert.equal(out.nextCalls, 0, '命中重试时不能放行')
      const scheduled = appended.find((entry) => entry.type === 'llm/retry')
      assert.notEqual(scheduled, undefined, kind + ' 应当写入 llm/retry 调度事件')
      assert.equal(scheduled.payload.provider, 'provider-from-config', '模型提供方必须取 config.provider，不是事件顶层同名字段')
      assert.equal(scheduled.payload.step, 2)
      assert.equal(scheduled.payload.failure.status, 429, '失败体必须取 reason.failure')
      assert.notEqual(appended.find((entry) => entry.type === 'llm/retry-started'), undefined, '等待结束后应配对写入 llm/retry-started')
    } finally {
      live.close()
    }
  }
})

await test('新宿主失败但规则不命中时放行一次 next()，不写会话事件', async () => {
  const live = bootLive(undefined, { rules: [{ code: '429', delayMs: 100, maxRetries: 5 }] })
  try {
    const { agent, appended } = makeAgent()
    const out = await driveRequestFinish(live, agent, {
      turn: 1, step: 3, config: { provider: 'p1' },
      reason: { kind: 'error', message: '模型 500', failure: { code: 'SERVER_ERROR', status: 500, message: 'boom' } },
    })
    assert.equal(out.action, 'downstream')
    assert.equal(out.nextCalls, 1, '规则不命中必须继续下游失败路由')
    assert.equal(appended.length, 0, '没有重试就不该写重试链事件')
  } finally {
    live.close()
  }
})

await test('新宿主病态重复先注入提示再重试（前置处置共用同一个失败入口）', async () => {
  const live = bootLive(undefined, {
    rules: [{ code: 'msg~病态重复', delayMs: 100, maxRetries: 5 }],
    reasoningLoop: { enabled: true, maxNotices: 2, text: '换一种思路，别重复刚才那段推理。' },
  })
  try {
    const { agent } = makeAgent()
    const out = await driveRequestFinish(live, agent, {
      turn: 1, step: 1, config: { provider: 'p1' },
      reason: { kind: 'error', message: '失败', failure: LOOP_FAILURE },
    })
    assert.deepEqual(out.action, { kind: 'retry' })
    const notice = agent.notices()[0]
    assert.notEqual(notice, undefined, '重试前必须先追加一条模型可见的提示')
    assert.equal(notice.payload.content[0].text, '换一种思路，别重复刚才那段推理。')
    assert.equal(notice.payload.source.kind, 'llm-error-retry-loop-notice')
  } finally {
    live.close()
  }
})

console.log(results.join('\n'))
console.log(`\nselfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
