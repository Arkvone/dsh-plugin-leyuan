// 乐园 DSH 插件单测（node --test）。不依赖 DSH 宿主：ctx / llm / fetch 都是桩。
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  apply,
  consumeStream,
  createLogger,
  handleJob,
  normalizeConfig,
  pollOnce,
  redact,
  resolveSelection,
  runWorker,
} from '../lib/index.js'

const TOKEN = 'lyag_supersecrettoken_1234567890'
const BASE = 'https://leyuantown.example'

function captureLog() {
  const lines = []
  const sink = {
    info: (...a) => lines.push(a.join(' ')),
    warn: (...a) => lines.push(a.join(' ')),
    error: (...a) => lines.push(a.join(' ')),
    log: (...a) => lines.push(a.join(' ')),
  }
  return { lines, log: createLogger(sink) }
}

function jsonRes(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return body
    },
  }
}

function fakeCtx(streamImpl, selection = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }) {
  const calls = []
  return {
    calls,
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => selection }
      return undefined
    },
    llm: {
      stream(options) {
        calls.push(options)
        return streamImpl(options)
      },
    },
  }
}

async function collect(stream) {
  const out = await consumeStream(stream)
  return out
}

test('consumeStream：按 block-end 的 index 拼 text / reasoning，记 usage，stop 不算失败', async () => {
  const stream = (async function* () {
    yield { type: 'block-start', index: 1, blockType: 'text' }
    yield { type: 'block-start', index: 0, blockType: 'reasoning' }
    yield { type: 'reasoning-delta', index: 0, text: '先想' }
    yield { type: 'text-delta', index: 1, text: '{"pick":' }
    yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先想一下' } }
    yield { type: 'block-end', index: 1, block: { type: 'text', text: '{"pick":1}' } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  const out = await collect(stream)
  assert.equal(out.text, '{"pick":1}')
  assert.equal(out.reasoning, '先想一下')
  assert.equal(out.failure, '')
  assert.equal(out.kind, 'stop')
  assert.equal(out.usage.outputTokens, 5)
})

test('consumeStream：没有 block-end 时退回 delta；error finish 带 code/status/message', async () => {
  const deltasOnly = (async function* () {
    yield { type: 'reasoning-delta', index: 0, text: '想' }
    yield { type: 'text-delta', index: 1, text: '{"a":1}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
  const d = await collect(deltasOnly)
  assert.equal(d.text, '{"a":1}')
  assert.equal(d.reasoning, '想')

  const errored = (async function* () {
    yield {
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429, message: 'too fast' } },
    }
  })()
  const e = await collect(errored)
  assert.equal(e.kind, 'error')
  assert.equal(e.failure, 'RATE_LIMIT：HTTP 429：too fast')
})

test('normalizeConfig：默认值、去尾斜杠、数值夹紧', () => {
  const d = normalizeConfig({})
  assert.equal(d.enabled, true)
  assert.equal(d.base_url, 'https://leyuantown.com')
  assert.equal(d.token, '')
  assert.equal(d.daily_call_limit, 2000)
  assert.equal(d.timeout_sec, 30)
  const c = normalizeConfig({
    token: '  lyag_abc  ',
    base_url: 'https://a.example///',
    enabled: false,
    daily_call_limit: -5,
    timeout_sec: 1,
  })
  assert.equal(c.token, 'lyag_abc')
  assert.equal(c.base_url, 'https://a.example')
  assert.equal(c.enabled, false)
  assert.equal(c.daily_call_limit, 0)
  assert.equal(c.timeout_sec, 5)
  // DSH 设置表单的 volatile 字段运行时是引用对象（.get() 取当前值）
  const wrapped = normalizeConfig({
    token: { get: () => 'lyag_wrapped' },
    base_url: { get: () => 'https://wrapped.example/' },
    timeout_sec: { get: () => 18 },
  })
  assert.equal(wrapped.token, 'lyag_wrapped')
  assert.equal(wrapped.base_url, 'https://wrapped.example')
  assert.equal(wrapped.timeout_sec, 18)
  assert.equal(wrapped.enabled, true)
  // 人格配置已删除（2026-12-16）：旧配置里残留的 persona 也不进 normalizeConfig
  const old = normalizeConfig({ persona: '旧人格', token: TOKEN })
  assert.equal('persona' in old, false)
})

test('resolveSelection：留空跟随 DSH 默认模型；覆盖 provider/model 就不猜强度；显式强度优先', () => {
  const ctx = fakeCtx(() => (async function* () {})())
  const follow = resolveSelection(ctx, normalizeConfig({}))
  assert.deepEqual(follow, { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' })

  const override = resolveSelection(ctx, normalizeConfig({ provider: 'p2', model: 'm2' }))
  assert.deepEqual(override, { provider: 'p2', model: 'm2' })

  const explicit = resolveSelection(ctx, normalizeConfig({ provider: 'p2', model: 'm2', reasoning_effort: 'low' }))
  assert.deepEqual(explicit, { provider: 'p2', model: 'm2', reasoningEffort: 'low' })

  const none = resolveSelection({}, normalizeConfig({}))
  assert.deepEqual(none, { provider: '', model: '' })
})

test('handleJob：用 DSH 默认模型答一次（单条 user + 顶层 system、无工具），交回 text + reasoning', async () => {
  const { lines, log } = captureLog()
  const calls = []
  const ctx = fakeCtx(() =>
    (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先想一下' } }
      yield { type: 'block-start', index: 1, blockType: 'text' }
      yield { type: 'block-end', index: 1, block: { type: 'text', text: '{"pick":1}' } }
      yield { type: 'usage', usage: { inputTokens: 80, outputTokens: 20 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  )
  const posted = []
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    posted.push({ url: String(url), init })
    return jsonRes(200, { ok: true, accepted: 'ok' })
  }
  try {
    const cfg = normalizeConfig({ token: TOKEN, base_url: BASE })
    const state = { logged: new Set(), day: '', callsToday: 0, limitWarnAt: 0 }
    await handleJob(
      ctx,
      cfg,
      log,
      { id: 'j1', tag: 'cat', prompt: '单选：走吗', system: '只输出一个 JSON 对象', max_tokens: 1200 },
      new AbortController().signal,
      state,
    )
    assert.equal(ctx.calls.length, 1)
    const opt = ctx.calls[0]
    assert.equal(opt.provider, 'deepseek-account')
    assert.equal(opt.model, 'deepseek-flash')
    assert.equal(opt.reasoningEffort, 'max')
    assert.equal(opt.system, '只输出一个 JSON 对象')
    assert.equal(opt.maxTokens, 1200)
    assert.equal('tools' in opt, false)
    assert.equal(opt.messages.length, 1)
    assert.equal(opt.messages[0].role, 'user')
    assert.deepEqual(opt.messages[0].content, [{ type: 'text', text: '单选：走吗' }])
    assert.equal(state.callsToday, 1)

    assert.equal(posted.length, 1)
    assert.equal(posted[0].url, `${BASE}/bot/agent/reply`)
    assert.equal(posted[0].init.headers.Authorization, `Bearer ${TOKEN}`)
    assert.match(posted[0].init.headers['User-Agent'], /^dsh-plugin-leyuan\//)
    const payload = JSON.parse(posted[0].init.body)
    assert.deepEqual(payload, { id: 'j1', text: '{"pick":1}', reasoning: '先想一下' })

    const joined = lines.join('\n')
    assert.match(joined, /\[乐园\] cat #1 deepseek-account\/deepseek-flash：输入 \d+ 字 \/ 输出 10 字（思考 4 字）/)
    assert.equal(joined.includes(TOKEN), false, '日志里不出现接入码')
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('handleJob：服务端随任务指定 reasoning_effort（牌桌 low）→ 覆盖这一次调用的强度；其它任务仍跟默认', async () => {
  const { log } = captureLog()
  const ctx = fakeCtx(() =>
    (async function* () {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '{"i":1}' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  )
  // fakeCtx 的 stream 会把每次 options 记在 ctx.calls 里
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => jsonRes(200, { ok: true, accepted: 'ok' })
  try {
    const cfg = normalizeConfig({ token: TOKEN, base_url: BASE })
    const state = () => ({ logged: new Set(), day: '', callsToday: 0, limitWarnAt: 0 })
    await handleJob(
      ctx,
      cfg,
      log,
      { id: 'j-table', tag: 'table', prompt: '出牌', max_tokens: 4000, reasoning_effort: 'low' },
      new AbortController().signal,
      state(),
    )
    assert.equal(ctx.calls.length, 1)
    assert.equal(ctx.calls[0].reasoningEffort, 'low')
    assert.equal(ctx.calls[0].maxTokens, 4000)

    await handleJob(
      ctx,
      cfg,
      log,
      { id: 'j-cat', tag: 'cat', prompt: '选', max_tokens: 1200 },
      new AbortController().signal,
      state(),
    )
    assert.equal(ctx.calls.length, 2)
    assert.equal(ctx.calls[1].reasoningEffort, 'max')
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('handleJob：空正文交回 empty（带思考），失败交回 error 且已脱敏', async () => {
  const { lines, log } = captureLog()
  const posted = []
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    posted.push({ url: String(url), payload: JSON.parse(init.body) })
    return jsonRes(200, { ok: true, accepted: 'ok' })
  }
  try {
    const cfg = normalizeConfig({ token: TOKEN, base_url: BASE })
    const state = () => ({ logged: new Set(), day: '', callsToday: 0, limitWarnAt: 0 })
    const signal = new AbortController().signal

    const ctxEmpty = fakeCtx(() =>
      (async function* () {
        yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: '只有思考' } }
        yield { type: 'finish', reason: { kind: 'max-tokens' } }
      })(),
    )
    await handleJob(ctxEmpty, cfg, log, { id: 'j2', tag: 'cat', prompt: '选', max_tokens: 1200 }, signal, state())
    assert.deepEqual(posted.at(-1).payload, { id: 'j2', text: '', reasoning: '只有思考', error: 'empty' })

    const ctxErr = fakeCtx(() => (async function* () {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'AUTH', status: 401, message: `bad ${TOKEN}` } },
      }
    })())
    await handleJob(ctxErr, cfg, log, { id: 'j3', tag: 'cat', prompt: '选', max_tokens: 1200 }, signal, state())
    const errPayload = posted.at(-1).payload
    assert.equal(errPayload.id, 'j3')
    assert.equal(errPayload.error.includes(TOKEN), false)
    assert.match(errPayload.error, /AUTH/)
    assert.match(errPayload.error, /lyag\*\*\*/)
    assert.equal(errPayload.text, undefined)

    // 调模型直接抛异常：也交回 error，不把异常抛回循环
    const ctxThrow = fakeCtx(() => {
      throw new Error(`connect failed ${TOKEN}`)
    })
    await handleJob(ctxThrow, cfg, log, { id: 'j4', tag: 'cat', prompt: '选', max_tokens: 1200 }, signal, state())
    assert.equal(posted.at(-1).payload.error.includes(TOKEN), false)
    assert.match(lines.join('\n'), /模型调用失败/)
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('handleJob：每日上限到了交回 daily_limit，不再调模型', async () => {
  const { log } = captureLog()
  const ctx = fakeCtx(() => (async function* () {})())
  const posted = []
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    posted.push(JSON.parse(init.body))
    return jsonRes(200, { ok: true, accepted: 'ok' })
  }
  try {
    const cfg = normalizeConfig({ token: TOKEN, base_url: BASE, daily_call_limit: 1 })
    const state = { logged: new Set(), day: new Date().toISOString().slice(0, 10), callsToday: 1, limitWarnAt: 0 }
    await handleJob(ctx, cfg, log, { id: 'j5', tag: 'cat', prompt: '选', max_tokens: 1200 }, new AbortController().signal, state)
    assert.equal(ctx.calls.length, 0)
    assert.deepEqual(posted.at(-1), { id: 'j5', error: 'daily_limit' })
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('pollOnce：带接入码、固定空 persona、wait=20', async () => {
  const prevFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), init })
    return jsonRes(200, { ok: true, job: null })
  }
  try {
    const cfg = normalizeConfig({ token: TOKEN, base_url: BASE })
    const res = await pollOnce({}, cfg, new AbortController().signal)
    assert.equal(res.status, 200)
    assert.equal(seen[0].url, `${BASE}/bot/agent/poll`)
    assert.equal(seen[0].init.headers.Authorization, `Bearer ${TOKEN}`)
    const body = JSON.parse(seen[0].init.body)
    assert.deepEqual(body, { persona: '', wait: 20 })

    // DSH 插件不开放人格配置：即使旧配置里残留 persona 也固定交空串（服务端回落乐园里的人格）
    const legacy = normalizeConfig({ token: TOKEN, base_url: BASE, persona: '旧人格不该发出去' })
    await pollOnce({}, legacy, new AbortController().signal)
    assert.deepEqual(JSON.parse(seen[1].init.body), { persona: '', wait: 20 })
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('runWorker：一轮 job → 交回原文 → 下一轮带 notes；停用时立即返回不轮询', async () => {
  const { lines, log } = captureLog()
  const ctx = fakeCtx(() =>
    (async function* () {
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '{"pick":1}' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  )
  const ac = new AbortController()
  let pollCount = 0
  let replyPayload = null
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith('/bot/agent/poll')) {
      pollCount += 1
      if (pollCount === 1) {
        return jsonRes(200, {
          ok: true,
          job: { id: 'j1', tag: 'cat', prompt: '走吗', system: '只输出 JSON', max_tokens: 500 },
          notes: [{ round: 1, text: '第 1 轮 · 行为：走' }],
        })
      }
      ac.abort()
      const err = new Error('aborted')
      err.name = 'AbortError'
      throw err
    }
    if (u.endsWith('/bot/agent/reply')) {
      replyPayload = JSON.parse(init.body)
      return jsonRes(200, { ok: true, accepted: 'ok' })
    }
    throw new Error(`unexpected ${u}`)
  }
  try {
    const cfg = normalizeConfig({ token: TOKEN, base_url: BASE })
    await runWorker(ctx, cfg, log, ac.signal, { startupDelayMs: 0 })
    assert.equal(ctx.calls.length, 1)
    assert.deepEqual(replyPayload, { id: 'j1', text: '{"pick":1}', reasoning: '' })
    const joined = lines.join('\n')
    assert.match(joined, /DSH 插件 .* 已开始值班/)
    assert.match(joined, /\[乐园\] 第 1 轮 · 行为：走/)
    assert.match(joined, /\[乐园\] cat #1 /)
    assert.equal(joined.includes(TOKEN), false)
  } finally {
    globalThis.fetch = prevFetch
  }

  const { lines: offLines, log: offLog } = captureLog()
  let fetched = false
  globalThis.fetch = async () => {
    fetched = true
    return jsonRes(500, {})
  }
  try {
    const offAc = new AbortController()
    const offRun = runWorker(
      fakeCtx(() => (async function* () {})()),
      normalizeConfig({ enabled: false, token: TOKEN }),
      offLog,
      offAc.signal,
      { startupDelayMs: 0, idleDelayMs: 10 },
    )
    await new Promise((r) => setTimeout(r, 30))
    offAc.abort()
    await offRun
    assert.equal(fetched, false)
    assert.match(offLines.join('\n'), /总开关关着/)

    const { lines: noTokenLines, log: noTokenLog } = captureLog()
    const noAc = new AbortController()
    const noRun = runWorker(
      fakeCtx(() => (async function* () {})()),
      normalizeConfig({}),
      noTokenLog,
      noAc.signal,
      { startupDelayMs: 0, idleDelayMs: 10 },
    )
    await new Promise((r) => setTimeout(r, 30))
    noAc.abort()
    await noRun
    assert.equal(fetched, false)
    assert.match(noTokenLines.join('\n'), /还没填接入码/)
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('runWorker：配置是活引用——先空码后填码，下一轮自动开始值班（不用重启 DSH）', async () => {
  const { lines, log } = captureLog()
  let tokenValue = ''
  const rawConfig = {
    token: { get: () => tokenValue },
    base_url: 'https://leyuantown.example',
  }
  const ac = new AbortController()
  let polls = 0
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => {
    polls += 1
    return jsonRes(401, { error: 'unauthorized' })
  }
  try {
    const run = runWorker(fakeCtx(() => (async function* () {})()), rawConfig, log, ac.signal, {
      startupDelayMs: 0,
      idleDelayMs: 10,
    })
    await new Promise((r) => setTimeout(r, 30))
    assert.equal(polls, 0, '没填码时不轮询')
    assert.match(lines.join('\n'), /还没填接入码/)

    tokenValue = 'lyag_filled_later_1234567890'
    await new Promise((r) => setTimeout(r, 80))
    assert.ok(polls >= 1, '填了码后自动开始轮询')
    assert.match(lines.join('\n'), /DSH 插件 .* 已开始值班/)
    assert.match(lines.join('\n'), /接入码无效或已被重新生成/)
    assert.equal(lines.join('\n').includes('lyag_filled_later'), false, '日志里不出现接入码')
    ac.abort()
    await run
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('runWorker：接入方式三选一被拒（403 mode_mismatch）→ 说清当前选的是什么、不重试打爆；切换后恢复', async () => {
  const { lines, log } = captureLog()
  const ac = new AbortController()
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/bot/agent/poll')) return jsonRes(403, { error: 'mode_mismatch', mode: 'key', client: 'dsh' })
    return jsonRes(500, {})
  }
  try {
    const ctx = fakeCtx(() => (async function* () {})())
    const run = runWorker(ctx, normalizeConfig({ token: TOKEN, base_url: BASE }), log, ac.signal, { startupDelayMs: 0 })
    await new Promise((r) => setTimeout(r, 30))
    ac.abort()
    await run
    const text = lines.join('\n')
    assert.match(text, /当前接入方式不是 DSH 插件（乐园里选的是「自己填的 KEY」）/)
    assert.match(text, /设置 → 账号 → 接入方式/)
    assert.equal((text.match(/当前接入方式不是 DSH 插件/g) || []).length, 1, '同一种拒绝只提示一次')
    assert.equal(text.includes(TOKEN), false)
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('apply：注册 ctx.effect，销毁函数存在；停用时只打一行日志', async () => {
  const originalInfo = console.info
  const captured = []
  console.info = (...a) => captured.push(a.join(' '))
  try {
    let disposer = null
    const ctx = {
      effect(fn) {
        disposer = fn()
      },
    }
    apply(ctx, { enabled: false, token: TOKEN })
    assert.equal(typeof disposer, 'function')
    await new Promise((r) => setTimeout(r, 20))
    assert.match(captured.join('\n'), /\[乐园\] 插件设置里总开关关着/)
    disposer()
  } finally {
    console.info = originalInfo
  }
})

test('apply：volatile 活引用原样交给主循环——启动后才填接入码，不用重启就开始值班', async () => {
  const originalInfo = console.info
  const captured = []
  console.info = (...a) => captured.push(a.join(' '))
  const prevFetch = globalThis.fetch
  let polls = 0
  globalThis.fetch = async () => {
    polls += 1
    return jsonRes(401, { error: 'unauthorized' })
  }
  let disposer = null
  const waitFor = async (pred, ms) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (pred()) return true
      await new Promise((r) => setTimeout(r, 25))
    }
    return pred()
  }
  try {
    let tokenValue = ''
    // 模拟 Loader 解析后的 volatile 字段：稳定引用 + .get()，配置编辑器更新引用里的值
    const rawConfig = {
      enabled: { get: () => true },
      token: { get: () => tokenValue },
      base_url: { get: () => BASE },
    }
    const ctx = {
      effect(fn) {
        disposer = fn()
      },
    }
    apply(ctx, rawConfig)
    const idleLogged = await waitFor(() => captured.join('\n').includes('还没填接入码'), 1500)
    assert.equal(idleLogged, true, '空码时先提示不值班')
    assert.equal(polls, 0, '空码时不发任何请求')

    tokenValue = 'lyag_filled_after_apply_123456'
    const started = await waitFor(() => polls >= 1, 8000)
    assert.equal(started, true, 'apply 后改 volatile 引用 → 主循环看到新接入码并开始轮询')
    assert.equal(captured.join('\n').includes('lyag_filled_after_apply'), false, '日志不出现接入码')
    assert.equal(typeof disposer, 'function')
  } finally {
    if (typeof disposer === 'function') disposer()
    await new Promise((r) => setTimeout(r, 20))
    console.info = originalInfo
    globalThis.fetch = prevFetch
  }
})

test('redact：清掉接入码 / Bearer / 已登记的密钥', () => {
  const s = `token=${TOKEN} header=Bearer abcdefghijklmnop`
  const r = redact(s)
  assert.equal(r.includes(TOKEN), false)
  assert.equal(r.includes('abcdefghijklmnop'), false)
  assert.match(r, /Bearer \*\*\*/)
})
