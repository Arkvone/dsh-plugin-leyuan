// 乐园 DSH 插件：离线在线监听（SSE，2026-12-18，与 AstrBot 0.4.4 同一套协议）。
// 钉住：SSE 解析（心跳注释 / 跨分片 / presence online）；离线后停掉 poll，收到 online 立即恢复值班。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createLogger, normalizeConfig, runWorker, waitPresence } from '../lib/index.js'

const TOKEN = 'lyag_presence_token_1234567890'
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

const waitFor = async (pred, ms = 2500) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (pred()) return true
    await new Promise((r) => setTimeout(r, 20))
  }
  return pred()
}

test('waitPresence：SSE 分片（注释心跳 + 跨分片行）解析，online:true 返回 online', async () => {
  const prevFetch = globalThis.fetch
  const enc = new TextEncoder()
  const parts = [
    ': ping\n\n',
    'event: presence\ndata: {"online":false,"reason":"not_in_world"}\n\n',
    'event: prese',
    'nce\ndata: {"online":tru',
    'e}\n\n',
  ]
  let seen = null
  globalThis.fetch = async (url, init) => {
    seen = { url: String(url), init }
    const stream = new ReadableStream({
      start(c) {
        for (const p of parts) c.enqueue(enc.encode(p))
        c.close()
      },
    })
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  try {
    const cfg = normalizeConfig({ token: TOKEN, base_url: BASE })
    const out = await waitPresence(cfg, new AbortController().signal)
    assert.equal(out.status, 200)
    assert.equal(out.online, true)
    assert.equal(seen.url, `${BASE}/bot/agent/events`)
    assert.equal(seen.init.headers.Authorization, `Bearer ${TOKEN}`)
    assert.match(seen.init.headers['User-Agent'], /^dsh-plugin-leyuan\//)
    assert.equal(seen.init.headers.accept, 'text/event-stream')
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('runWorker：not_in_world 后停掉 poll 改挂 /bot/agent/events；online 后恢复轮询', async () => {
  const { lines, log } = captureLog()
  const enc = new TextEncoder()
  const ac = new AbortController()
  let pollCount = 0
  let eventsCount = 0
  let eventsInit = null
  let eventsCtl = null
  const prevFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    const u = String(url)
    if (u.endsWith('/bot/agent/poll')) {
      pollCount += 1
      if (pollCount === 1) return jsonRes(200, { ok: true, job: null, reason: 'not_in_world', wait: 5 })
      return jsonRes(401, { error: 'unauthorized' })
    }
    if (u.endsWith('/bot/agent/events')) {
      eventsCount += 1
      eventsInit = init
      const stream = new ReadableStream({
        start(c) {
          eventsCtl = c
          c.enqueue(enc.encode('event: presence\ndata: {"online":false,"reason":"not_in_world"}\n\n'))
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    throw new Error(`unexpected ${u}`)
  }
  const run = runWorker(
    { get: () => ({ currentSelection: () => ({ provider: 'p', model: 'm' }) }) },
    normalizeConfig({ token: TOKEN, base_url: BASE }),
    log,
    ac.signal,
    { startupDelayMs: 0 },
  )
  try {
    assert.equal(await waitFor(() => eventsCount === 1), true, '离线后应挂上在线监听')
    await new Promise((r) => setTimeout(r, 250))
    assert.equal(pollCount, 1, '离线期间不再轮询 /poll')
    assert.equal(eventsInit.headers.Authorization, `Bearer ${TOKEN}`)
    assert.match(eventsInit.headers['User-Agent'], /^dsh-plugin-leyuan\//)
    eventsCtl.enqueue(enc.encode('event: presence\ndata: {"online":true}\n\n'))
    assert.equal(await waitFor(() => pollCount >= 2), true, 'online 后应恢复轮询')
    assert.equal(await waitFor(() => lines.join('\n').includes('BOT 已上线，恢复值班')), true)
  } finally {
    ac.abort()
    await run
    globalThis.fetch = prevFetch
  }
  const text = lines.join('\n')
  assert.match(text, /BOT 现在不在世界里/)
  assert.match(text, /BOT 已上线，恢复值班/)
  assert.equal(text.includes(TOKEN), false)
})

test('waitPresence：非 200 返回状态给上层（401 / 403 分别提示）', async () => {
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => jsonRes(403, { error: 'mode_mismatch', mode: 'key', client: 'dsh' })
  try {
    const cfg = normalizeConfig({ token: TOKEN, base_url: BASE })
    const out = await waitPresence(cfg, new AbortController().signal)
    assert.equal(out.status, 403)
    assert.equal(out.online, false)
    assert.equal(out.body.error, 'mode_mismatch')
  } finally {
    globalThis.fetch = prevFetch
  }
})
