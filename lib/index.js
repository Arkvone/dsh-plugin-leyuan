// 乐园 —— DeepSeek Harness 插件入口（宿主半边）。
//
// **插件只当模型接口**（和 AstrBot 插件同一套协议，2026-12-16）：
// 乐园服务端 `brain.ts` 负责全部游戏逻辑——什么时候想（走路 / 睡觉 / 忙碌 / 主人接管 / 牌桌等待会跳过）、
// 选类、二级菜单、购物清单、牌桌出牌、邀约、旁白、执行动作、写思考流水（data/swarm/<petId>.jsonl）。
// 插件只做一件事：**替这一步调一次模型**。
//
// 1. `POST /bot/agent/poll` 长轮询取「要问模型的话」（prompt / system / max_tokens / tag）；
//    离线（`no_pet` / `not_in_world`）时停掉 poll，改挂 `GET /bot/agent/events`（SSE）等 `online`，
//    玩家登录 / 常驻生效立刻恢复轮询（0.2.1，2026-12-18；与 AstrBot 0.4.4 同一套协议）；
// 2. 用 DSH 当前的模型（`ctx.agentDefaultModel.currentSelection()`；可在插件设置里覆盖 provider / model）
//    调一次 `ctx.llm.stream()`——单条 user 消息 + 顶层 `system`，不给工具、不建会话、不碰 DSH 的聊天；
// 3. `POST /bot/agent/reply` 把模型原文（text）和思考（reasoning）交回去；空正文回 `empty`（服务端会重试一次）。
//
// 人格：DSH 插件不提供人格配置（固定交空 persona，服务端回落乐园里这只 BOT 自己的人格），
// 轮询固定交空 persona → 服务端 `brain.ts` `personaOf` 回落乐园里这只 BOT 自己的人格。
//
// 本插件不注册工具、不建工作区 / 会话 / 预设、不写 DSH 任何状态；卸载即停（`ctx.effect` 清理 AbortController）。
// 日志里的接入码一律脱敏。DSH 插件设置项来自 `Config`（Schemastery，字段 volatile，可在设置里热改）。

import { readFileSync } from 'node:fs'

const VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0')
  } catch {
    return '0.0.0'
  }
})()

export const name = 'leyuan'
export const inject = ['llm']

let Schema = null
try {
  Schema = (await import('@deepseek-ai/schemastery')).default
} catch {
  Schema = null
}

export const DEFAULTS = Object.freeze({
  enabled: true,
  token: '',
  base_url: 'https://leyuantown.com',
  provider: '',
  model: '',
  reasoning_effort: '',
  daily_call_limit: 2000,
  timeout_sec: 30,
})

export const Config = Schema
  ? Schema.object({
      enabled: Schema.boolean()
        .default(DEFAULTS.enabled)
        .volatile()
        .description('总开关。关掉后不再长轮询乐园、不调模型。'),
      token: Schema.string()
        .role('secret')
        .default('')
        .volatile()
        .description('乐园接入码（lyag_ 开头，只显示一次）。在乐园官网「接 AI → DSH 插件」生成后贴进来。'),
      base_url: Schema.string()
        .default(DEFAULTS.base_url)
        .volatile()
        .description('乐园地址（连其它实例时改成那个地址）。'),
      provider: Schema.string()
        .default('')
        .volatile()
        .description('模型 provider（留空 = 跟随 DSH 当前默认模型的 provider）。'),
      model: Schema.string()
        .default('')
        .volatile()
        .description('模型 id（留空 = 跟随 DSH 当前默认模型）。'),
      reasoning_effort: Schema.string()
        .default('')
        .volatile()
        .description('思考强度（留空 = 跟随 DSH 默认模型选择；乐园每轮只有约 30 秒，嫌慢可填模型支持的 low / off 等档位）。'),
      daily_call_limit: Schema.number()
        .default(DEFAULTS.daily_call_limit)
        .volatile()
        .description('每日模型调用保险丝（0 = 不限）。'),
      timeout_sec: Schema.number()
        .default(DEFAULTS.timeout_sec)
        .volatile()
        .description('单次模型调用最多等多少秒（超时就不交了，服务端会按超时重问）。'),
    })
  : undefined

const POLL_WAIT_SEC = 20
const POLL_HTTP_TIMEOUT_MS = 45_000
const REPLY_HTTP_TIMEOUT_MS = 15_000
const PRESENCE_READ_TIMEOUT_MS = 40_000
const MAX_OUTPUT_TOKENS = 8000
const MIN_OUTPUT_TOKENS = 64
const NOTES_MAX = 30

// ── 脱敏（接入码 / Bearer / 第三方 key 都不进日志与交回的错误）────────────────
const extraSecrets = new Set()

/** 运行时拿到的具体接入码登记一下，出现在任何地方都替换成 ***。 */
export function registerSecret(value) {
  if (typeof value === 'string' && value.length >= 8) extraSecrets.add(value)
}

const SECRET_PATTERNS = [
  /lyag_[A-Za-z0-9_-]{6,}/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{8,}/g,
]

export function redact(value) {
  let out
  if (typeof value === 'string') out = value
  else if (value instanceof Error) out = `${value.name}: ${value.message}`
  else {
    try {
      out = JSON.stringify(value)
    } catch {
      out = String(value)
    }
  }
  for (const secret of extraSecrets) out = out.split(secret).join('***')
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (m, bearer) =>
      typeof bearer === 'string' && /^Bearer/i.test(bearer) ? `${bearer}***` : `${m.slice(0, 4)}***`,
    )
  }
  return out
}

export function createLogger(sink = console) {
  const line = (level, args) => {
    const text = args.map((a) => redact(a)).join(' ')
    const fn = sink[level] || sink.log || sink.info
    if (typeof fn === 'function') fn.call(sink, text)
  }
  return {
    info: (...a) => line('info', a),
    warn: (...a) => line('warn', a),
    error: (...a) => line('error', a),
    debug: (...a) => {
      if (process.env.LEYUAN_DSH_DEBUG) line('debug', a)
    },
  }
}

// ── 配置 / 小工具 ────────────────────────────────────────────────────────────
function asInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

/** DSH 设置里 `volatile()` 字段在运行时是引用对象（`.get()` 取当前值）；普通配置是裸值。两种都认。 */
function unwrapValue(value) {
  if (value && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

export function normalizeConfig(raw = {}) {
  const c = raw && typeof raw === 'object' ? raw : {}
  const v = (key) => unwrapValue(c[key])
  const enabledRaw = v('enabled')
  const tokenRaw = v('token')
  const baseRaw = typeof v('base_url') === 'string' ? v('base_url').trim() : ''
  const providerRaw = v('provider')
  const modelRaw = v('model')
  const effortRaw = v('reasoning_effort')
  return {
    enabled: enabledRaw !== false,
    token: typeof tokenRaw === 'string' ? tokenRaw.trim() : '',
    base_url: (baseRaw || DEFAULTS.base_url).replace(/\/+$/, ''),
    provider: typeof providerRaw === 'string' ? providerRaw.trim() : '',
    model: typeof modelRaw === 'string' ? modelRaw.trim() : '',
    reasoning_effort: typeof effortRaw === 'string' ? effortRaw.trim() : '',
    daily_call_limit: asInt(v('daily_call_limit'), DEFAULTS.daily_call_limit, 0, 1_000_000),
    timeout_sec: asInt(v('timeout_sec'), DEFAULTS.timeout_sec, 5, 120),
  }
}

export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    let timer = null
    const done = () => {
      if (timer) clearTimeout(timer)
      try {
        signal?.removeEventListener?.('abort', done)
      } catch {
        /* 老环境 */
      }
      resolve()
    }
    timer = setTimeout(done, Math.max(0, ms))
    try {
      signal?.addEventListener?.('abort', done, { once: true })
    } catch {
      /* 老环境 */
    }
  })
}

function withTimeout(signal, ms) {
  const t = AbortSignal.timeout(Math.max(1000, ms))
  if (!signal) return t
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, t])
  return t
}

function authHeaders(cfg) {
  return {
    Authorization: `Bearer ${cfg.token}`,
    'User-Agent': `dsh-plugin-leyuan/${VERSION}`,
    'content-type': 'application/json',
  }
}

function makeState() {
  return {
    fails: 0,
    logged: new Set(),
    day: '',
    callsToday: 0,
    limitWarnAt: 0,
    noPetLogged: false,
    notOnlineLogged: false,
  }
}

function rollDay(state) {
  const day = new Date().toISOString().slice(0, 10)
  if (day !== state.day) {
    state.day = day
    state.callsToday = 0
    state.limitWarnAt = 0
  }
}

function allowCall(cfg, log, state) {
  rollDay(state)
  const limit = cfg.daily_call_limit
  if (limit <= 0 || state.callsToday < limit) return true
  const now = Date.now()
  if (now - (state.limitWarnAt || 0) > 3_600_000) {
    state.limitWarnAt = now
    log.warn(`[乐园] 今天已调用模型 ${state.callsToday} 次（上限 ${limit}），暂停到明天；可在插件设置里调 daily_call_limit`)
  }
  return false
}

function logOnce(log, state, key, message, warning = false) {
  if (!state?.logged) return
  if (state.logged.has(key)) return
  state.logged.add(key)
  ;(warning ? log.warn : log.info)(message)
}

// ── 模型选择 ─────────────────────────────────────────────────────────────────
/**
 * 决定这次调用用哪个 provider / model / 思考强度：
 * - 插件设置里填了就用设置（只填一个另一个从 DSH 默认补）；
 * - 都留空 = 跟随 DSH 当前默认模型（`ctx.agentDefaultModel.currentSelection()`）；
 * - 思考强度留空时：跟随默认模型才沿用 DSH 默认选择里的强度，覆盖了 provider/model 就不猜（交给模型默认）。
 */
export function resolveSelection(ctx, cfg) {
  let sel = null
  try {
    const svc =
      (typeof ctx?.get === 'function' ? ctx.get('agentDefaultModel') : undefined) ?? ctx?.agentDefaultModel ?? null
    if (svc && typeof svc.currentSelection === 'function') sel = svc.currentSelection()
  } catch {
    sel = null
  }
  const provider = String(cfg.provider || sel?.provider || '').trim()
  const model = String(cfg.model || sel?.model || '').trim()
  const followsDefault = !cfg.provider && !cfg.model
  let reasoningEffort = String(cfg.reasoning_effort || '').trim()
  if (!reasoningEffort && followsDefault) reasoningEffort = String(sel?.reasoningEffort || '').trim()
  return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
}

// ── 流式分片收集（ctx.llm.stream → 原文 + 思考 + 失败）────────────────────────
function usageText(usage) {
  if (!usage || typeof usage !== 'object') return ''
  const inp =
    (Number(usage.inputTokens) || 0) + (Number(usage.cacheReadTokens) || 0) + (Number(usage.cacheWriteTokens) || 0)
  const out = Number(usage.outputTokens) || 0
  if (!inp && !out) return ''
  return `，输入 ${inp} / 输出 ${out} token`
}

/**
 * 消费一次 `ctx.llm.stream()`：按 block-end 的 index 顺序拼 text / reasoning 块
 * （没有 block-end 时退回 text-delta / reasoning-delta），记录 usage 与终止失败。
 */
export async function consumeStream(stream) {
  const blocks = new Map()
  const deltas = { text: '', reasoning: '' }
  let usage = null
  let failure = ''
  let kind = ''
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue
    switch (chunk.type) {
      case 'block-end':
        if (chunk.block && typeof chunk.block === 'object') blocks.set(Number(chunk.index) || 0, chunk.block)
        break
      case 'text-delta':
        if (typeof chunk.text === 'string') deltas.text += chunk.text
        break
      case 'reasoning-delta':
        if (typeof chunk.text === 'string') deltas.reasoning += chunk.text
        break
      case 'usage':
        if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage
        break
      case 'finish': {
        const reason = chunk.reason && typeof chunk.reason === 'object' ? chunk.reason : {}
        kind = String(reason.kind || '')
        if (kind === 'error' || kind === 'aborted') {
          const f = reason.failure && typeof reason.failure === 'object' ? reason.failure : {}
          failure =
            [f.code, f.status ? `HTTP ${f.status}` : '', f.message].filter(Boolean).join('：') || kind
        }
        break
      }
      default:
        break
    }
  }
  let text = ''
  let reasoning = ''
  for (const [, block] of [...blocks.entries()].sort((a, b) => a[0] - b[0])) {
    if (block.type === 'text' && typeof block.text === 'string') text += block.text
    else if (block.type === 'reasoning' && typeof block.text === 'string') reasoning += block.text
  }
  if (!text && deltas.text) text = deltas.text
  if (!reasoning && deltas.reasoning) reasoning = deltas.reasoning
  return { text: text.trim(), reasoning: reasoning.trim(), usage, failure, kind }
}

// ── HTTP：长轮询 / 交回原文 ──────────────────────────────────────────────────
export async function pollOnce(ctx, cfg, signal) {
  const res = await fetch(`${cfg.base_url}/bot/agent/poll`, {
    method: 'POST',
    headers: authHeaders(cfg),
    // 人格固定交空串：DSH 插件不开放人格配置，服务端回落乐园里这只 BOT 自己的人格。
    body: JSON.stringify({ persona: '', wait: POLL_WAIT_SEC }),
    signal: withTimeout(signal, POLL_HTTP_TIMEOUT_MS),
  })
  let body = null
  try {
    body = await res.json()
  } catch {
    body = null
  }
  return { status: res.status, body }
}

function readChunkWithTimeout(reader, ms) {
  let timer = null
  return Promise.race([
    reader.read(),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('在线通知心跳超时')
        err.name = 'TimeoutError'
        reject(err)
      }, ms)
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

/**
 * **离线在线监听（SSE，2026-12-18，AstrBot 0.4.4 同款协议）**：
 * `GET /bot/agent/events`，连上先收当前 `event: presence`；收到 `online:true` 返回 `online:true`，
 * 流结束 / 心跳超时返回 `online:false`。`isStale()` 在每次收到分片时检查（改设置 / 停用立即退出，
 * 由主循环重读配置）。只读监听，不替 BOT 上线、不调模型。
 */
export async function waitPresence(cfg, signal, isStale) {
  if (isStale?.()) return { status: 200, body: null, online: false, stale: true }
  const res = await fetch(`${cfg.base_url}/bot/agent/events`, {
    headers: { ...authHeaders(cfg), accept: 'text/event-stream' },
    signal,
  })
  if (!res.ok || !res.body) {
    let body = null
    try {
      body = await res.json()
    } catch {
      body = null
    }
    return { status: res.status, body, online: false }
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buf = ''
  let eventName = ''
  let dataLines = []
  try {
    for (;;) {
      const chunk = await readChunkWithTimeout(reader, PRESENCE_READ_TIMEOUT_MS)
      if (chunk.done) return { status: 200, body: null, online: false }
      if (isStale?.()) return { status: 200, body: null, online: false, stale: true }
      buf += decoder.decode(chunk.value, { stream: true })
      let cut
      while ((cut = buf.indexOf('\n')) >= 0) {
        let line = buf.slice(0, cut)
        buf = buf.slice(cut + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (line === '') {
          if (dataLines.length) {
            const ev = eventName
            const payload = dataLines.join('\n')
            eventName = ''
            dataLines = []
            if (ev === 'presence') {
              try {
                const obj = JSON.parse(payload)
                if (obj && obj.online === true) return { status: 200, body: null, online: true }
              } catch {
                /* 坏分片忽略，继续等下一个事件 */
              }
            }
          } else {
            eventName = ''
          }
          continue
        }
        if (line.startsWith(':')) continue
        if (line.startsWith('event:')) eventName = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
      }
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      /* ignore */
    }
  }
}

function logModeMismatch(log, state, body) {
  const mode = typeof body?.mode === 'string' ? body.mode : ''
  const label =
    mode === 'key' ? '自己填的 KEY' : mode === 'astrbot' ? 'AstrBot 插件' : mode === 'dsh' ? 'DSH 插件' : '未选择'
  logOnce(
    log,
    state,
    'mode_mismatch',
    `[乐园] 当前接入方式不是 DSH 插件（乐园里选的是「${label}」）：同一时刻只让一种接入方式工作；到乐园网页「设置 → 账号 → 接入方式」切到 DSH 插件后再试`,
    true,
  )
}

/**
 * BOT 不在世界时：停掉 `/bot/agent/poll`，只挂在线通知 SSE 等 `online`。
 * 离线期间零轮询、零模型调用；玩家在乐园网页登录 / 常驻生效 → ≤1 秒恢复值班。
 * 只读监听，绝不替 BOT 上线；主循环每轮重读配置，这里也检查 config 活引用（改码 / 改地址 / 关开关后退出重连）。
 */
async function waitOnline(rawConfig, cfg, log, signal, state) {
  let backoff = 2_000
  const sameConn = (a) =>
    a.enabled === cfg.enabled && a.token === cfg.token && a.base_url === cfg.base_url && a.token !== ''
  while (!signal.aborted) {
    if (!sameConn(normalizeConfig(rawConfig))) return
    const cur = normalizeConfig(rawConfig)
    if (cur.token) registerSecret(cur.token)
    let out
    try {
      out = await waitPresence(cur, signal, () => !sameConn(normalizeConfig(rawConfig)))
    } catch (err) {
      if (signal.aborted) return
      log.warn(`[乐园] 在线监听断开（${Math.round(backoff / 1000)}s 后重连）：${redact(err)}`)
      await sleep(backoff, signal)
      backoff = Math.min(30_000, backoff * 2)
      continue
    }
    if (out.stale) return
    if (out.online) {
      state.fails = 0
      state.noPetLogged = false
      state.notOnlineLogged = false
      log.info('[乐园] BOT 已上线，恢复值班')
      return
    }
    if (out.status === 401) {
      logOnce(
        log,
        state,
        'bad_token',
        '[乐园] 接入码无效或已被重新生成：到乐园网页重新生成，再把新接入码填进插件设置',
        true,
      )
      await sleep(30_000, signal)
      continue
    }
    if (out.status === 403) {
      logModeMismatch(log, state, out.body)
      await sleep(15_000, signal)
      continue
    }
    if (out.status === 429) {
      await sleep(10_000, signal)
      continue
    }
    if (out.status === 503) {
      logOnce(log, state, 'relay_off', '[乐园] 服务端这一侧没开外部模型桥（relay_off）：稍后再试，或确认地址是乐园服务', true)
      await sleep(10_000, signal)
      continue
    }
    if (out.status !== 200) {
      logOnce(log, state, `events_${out.status}`, `[乐园] 在线监听返回 HTTP ${out.status}：${redact(out.body)}`, true)
      await sleep(8_000, signal)
      continue
    }
    backoff = 2_000
    await sleep(1_000, signal)
  }
}

export async function postReply(cfg, log, payload, signal, state) {
  try {
    const res = await fetch(`${cfg.base_url}/bot/agent/reply`, {
      method: 'POST',
      headers: authHeaders(cfg),
      body: JSON.stringify(payload),
      signal: withTimeout(signal, REPLY_HTTP_TIMEOUT_MS),
    })
    let body = null
    try {
      body = await res.json()
    } catch {
      body = null
    }
    if (res.status === 401) {
      logOnce(
        log,
        state,
        'bad_token',
        '[乐园] 接入码无效或已被重新生成：到乐园网页重新生成，再把新接入码填进插件设置',
        true,
      )
    } else if (res.status !== 200) {
      logOnce(
        log,
        state,
        `reply_${res.status}`,
        `[乐园] 交回模型结果失败（HTTP ${res.status}）：${redact(body)}`,
        true,
      )
    } else if (body && body.accepted === 'expired') {
      log.info('[乐园] 这次请求服务端已超时，模型结果被丢弃（下一轮会重新问）')
    }
    return body
  } catch (err) {
    if (signal?.aborted) return null
    logOnce(log, state, 'reply_net', `[乐园] 交回模型结果时网络出错：${redact(err)}`, true)
    return null
  }
}

function logNotes(log, notes) {
  if (!Array.isArray(notes)) return
  for (const item of notes.slice(0, NOTES_MAX)) {
    const text = typeof item?.text === 'string' ? item.text.trim() : ''
    if (text) log.info(`[乐园] ${text}`)
  }
}

// ── 一次 job：调一次 ctx.llm.stream → 交回原文 ──────────────────────────────
export async function handleJob(ctx, cfg, log, job, signal, state = makeState()) {
  const jid = String(job?.id || '').trim()
  if (!jid) return
  const tag = String(job.tag || '')
  const prompt = String(job.prompt || '')
  const system = String(job.system || '')
  const maxTokens = asInt(job.max_tokens, 1200, MIN_OUTPUT_TOKENS, MAX_OUTPUT_TOKENS)
  /**
   * 服务端可以随单个任务指定思考强度（牌桌发 `low`：27 秒窗口里想太久会超时退脚本）。
   * 有就覆盖这一次调用，没有就仍用插件配置 / DSH 默认（其它任务行为不变）。
   */
  const jobEffort = typeof job.reasoning_effort === 'string' ? job.reasoning_effort.trim() : ''

  if (!allowCall(cfg, log, state)) {
    await postReply(cfg, log, { id: jid, error: 'daily_limit' }, signal, state)
    return
  }
  const sel = resolveSelection(ctx, cfg)
  if (!sel.provider || !sel.model) {
    log.warn('[乐园] 没有可用的模型：先在 DSH 里选好默认模型，或在插件设置里填 provider / model')
    await postReply(cfg, log, { id: jid, error: 'no_model' }, signal, state)
    return
  }
  if (!ctx.llm || typeof ctx.llm.stream !== 'function') {
    log.warn('[乐园] 这个 DSH 没有模型服务（ctx.llm.stream），插件没法替 BOT 答')
    await postReply(cfg, log, { id: jid, error: 'no_llm' }, signal, state)
    return
  }

  rollDay(state)
  state.callsToday += 1
  const callNumber = state.callsToday
  const t0 = Date.now()
  const options = {
    provider: sel.provider,
    model: sel.model,
    // 一次性问答：单条 user 消息 + 顶层 system，不给工具、不带历史
    messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
    maxTokens,
    signal: withTimeout(signal, cfg.timeout_sec * 1000),
  }
  if (system) options.system = system
  const reasoningEffort = jobEffort || sel.reasoningEffort
  if (reasoningEffort) options.reasoningEffort = reasoningEffort

  let out
  try {
    out = await consumeStream(ctx.llm.stream(options))
  } catch (err) {
    if (signal.aborted) return
    const name = err?.name || ''
    const failure = name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : redact(err).slice(0, 180)
    log.warn(`[乐园] 模型调用失败（${tag || '决策'}）：${failure}`)
    await postReply(cfg, log, { id: jid, error: failure }, signal, state)
    return
  }
  const ms = Date.now() - t0
  if (signal.aborted) return

  if (out.failure) {
    const failure =
      out.kind === 'aborted' || /timeout|abort/i.test(out.failure) ? 'timeout' : redact(out.failure).slice(0, 180)
    log.warn(`[乐园] 模型调用失败（${tag || '决策'}）：${failure}`)
    await postReply(cfg, log, { id: jid, error: failure }, signal, state)
    return
  }
  if (!out.text) {
    await postReply(cfg, log, { id: jid, text: '', reasoning: out.reasoning, error: 'empty' }, signal, state)
    log.info(`[乐园] ${tag || '决策'}：模型返回空正文（已交回，服务端会重试）`)
    return
  }
  await postReply(cfg, log, { id: jid, text: out.text, reasoning: out.reasoning }, signal, state)
  log.info(
    `[乐园] ${tag || '决策'} #${callNumber} ${sel.provider}/${sel.model}：输入 ${prompt.length + system.length} 字 / 输出 ${out.text.length} 字` +
      `${out.reasoning ? `（思考 ${out.reasoning.length} 字）` : ''}，${ms}ms${usageText(out.usage)}`,
  )
}

// ── 主循环：长轮询取任务 → 调模型 → 交回原文 ─────────────────────────────────
/**
 * 每一轮都重新读一次配置（DSH 设置表单的 `volatile` 字段是活引用）：填了接入码 / 改了开关、
 * 地址、人设、模型，下一轮就生效，不必重启 DSH。没填码 / 关着时只每 3 秒看一眼配置。
 */
export async function runWorker(ctx, rawConfig, log, signal, opts = {}) {
  const state = makeState()
  let notice = ''
  let announcedKey = ''
  let startupPending = true
  while (!signal.aborted) {
    const cfg = normalizeConfig(rawConfig)
    if (cfg.token) registerSecret(cfg.token)

    const idle = !cfg.enabled ? 'disabled' : !cfg.token ? 'no_token' : ''
    if (idle) {
      if (notice !== idle) {
        notice = idle
        log.info(
          idle === 'disabled'
            ? '[乐园] 插件设置里总开关关着，不启动。'
            : '[乐园] 还没填接入码（在乐园官网「接 AI → DSH 插件」生成），先不值班。',
        )
      }
      announcedKey = ''
      await sleep(opts.idleDelayMs ?? 3000, signal)
      continue
    }
    notice = ''
    if (startupPending) {
      startupPending = false
      await sleep(opts.startupDelayMs ?? 2000, signal)
      if (signal.aborted) break
    }
    const runKey = cfg.base_url
    if (announcedKey !== runKey) {
      announcedKey = runKey
      log.info(`[乐园] DSH 插件 ${VERSION} 已开始值班 · 乐园 ${cfg.base_url}`)
    }

    let res
    try {
      res = await pollOnce(ctx, cfg, signal)
    } catch (err) {
      if (signal.aborted) break
      state.fails += 1
      const wait = Math.min(60, 3 * 2 ** Math.min(state.fails - 1, 4)) * 1000
      log.warn(`[乐园] 连接乐园出错（${Math.round(wait / 1000)}s 后再试）：${redact(err)}`)
      await sleep(wait, signal)
      continue
    }
    const { status, body } = res
    if (status === 401) {
      logOnce(
        log,
        state,
        'bad_token',
        '[乐园] 接入码无效或已被重新生成：到乐园网页重新生成，再把新接入码填进插件设置',
        true,
      )
      await sleep(30_000, signal)
      continue
    }
    if (status === 403) {
      logModeMismatch(log, state, body)
      await sleep(15_000, signal)
      continue
    }
    if (status === 429) {
      await sleep(10_000, signal)
      continue
    }
    if (status === 503) {
      logOnce(log, state, 'relay_off', '[乐园] 服务端这一侧没开外部模型桥（relay_off）：稍后再试，或确认地址是乐园服务', true)
      await sleep(10_000, signal)
      continue
    }
    if (status !== 200 || !body || typeof body !== 'object') {
      logOnce(log, state, `poll_${status}`, `[乐园] 轮询返回 HTTP ${status}：${redact(body)}`, true)
      await sleep(8_000, signal)
      continue
    }
    state.fails = 0
    if (state.logged.has('bad_token')) state.logged.delete('bad_token')
    if (state.logged.has('mode_mismatch')) state.logged.delete('mode_mismatch')

    // 每轮行为 / 决策（brain 写思考流水时顺手推的；不新增请求、不耗模型 token）
    if (Array.isArray(body.notes)) logNotes(log, body.notes)

    const job = body.job
    if (job && typeof job === 'object' && typeof job.id === 'string' && job.id) {
      await handleJob(ctx, cfg, log, job, signal, state)
      continue
    }
    if (body.reason) {
      const wait = asInt(body.wait, 5, 1, 30)
      if (body.reason === 'no_pet') {
        if (!state.noPetLogged) {
          state.noPetLogged = true
          log.info('[乐园] 接入码已通过，但账号还没有 BOT：先去乐园网页把这步走完，这里会自动开始')
        }
      } else if (body.reason === 'not_in_world') {
        if (!state.notOnlineLogged) {
          state.notOnlineLogged = true
          log.info(
            '[乐园] BOT 现在不在世界里（未登录 / 已断开链接 / 常驻到期）：到乐园网页登录后会重新开始',
          )
        }
      }
      if (body.reason === 'no_pet' || body.reason === 'not_in_world') {
        // 离线不再按 wait 轮询：停掉 poll，只挂 `GET /bot/agent/events` 等上线（2026-12-18）。
        await waitOnline(rawConfig, cfg, log, signal, state)
        continue
      }
      await sleep(wait * 1000, signal)
      continue
    }
    // 长轮询到点没活（或只有 notes）：立刻再问；服务端有新任务会马上回来
  }
}

export function apply(ctx, rawConfig = {}) {
  const log = createLogger()
  // 🔴 必须把 rawConfig 原样交给主循环：volatile 字段是稳定引用，Loader 改配置只更新引用里的值；
  // 在 apply 时 normalizeConfig 一次会把配置变成死快照 → 保存设置后要重启 DSH 才生效（0.1.4 的坑）。
  const start = () => {
    const ac = new AbortController()
    void runWorker(ctx, rawConfig, log, ac.signal).catch((err) => {
      if (!ac.signal.aborted) log.warn(`[乐园] 插件循环异常退出：${redact(err)}`)
    })
    return () => ac.abort()
  }
  if (typeof ctx?.effect === 'function') ctx.effect(() => start())
  else start()
}

export { VERSION }
