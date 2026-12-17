import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

// 浏览器半边（lib/client.js）由 DSH 的模块加载器直接执行：
// 最小假 window + require('react') 验注册入口（包详情页内嵌配置）与下拉选项逻辑。
function loadClient() {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  let definition = null
  const fakeReact = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(initial) {
      return [typeof initial === 'function' ? initial() : initial, () => {}]
    },
    useEffect() {},
  }
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(def) {
          definition = def
        },
      },
    },
  }
  vm.runInNewContext(source, sandbox, { filename: 'client.js' })
  assert.ok(definition, 'client.js 应向 __ModuleLoader__ 注册模块')
  assert.equal(definition.id, 'dsh-plugin-leyuan')
  return definition.factory((id) => {
    assert.equal(id, 'react')
    return fakeReact
  })
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  return (node.children || []).map(textOf).join(' ')
}

function nodesOf(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const n of node) nodesOf(n, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  for (const child of node.children || []) nodesOf(child, pred, out)
  return out
}

const CATALOG = {
  default: { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' },
  routableProviders: ['deepseek-account', 'other'],
  groups: [
    {
      id: 'deepseek-account',
      name: 'DeepSeek 账号',
      models: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek Flash',
          reasoning: {
            defaultEffort: 'high',
            efforts: [
              { id: 'off', name: '关闭' },
              { id: 'low', name: '低' },
              { id: 'max', name: '最大' },
            ],
          },
        },
        { id: 'deepseek-pro', name: 'DeepSeek Pro' },
      ],
    },
    { id: 'other', name: 'Other', models: [{ id: 'm1', name: 'M1' }] },
  ],
  failures: [],
}

const FORM_SNAPSHOT = {
  status: 'ready',
  value: {
    enabled: true,
    base_url: 'https://leyuantown.com',
    provider: '',
    model: '',
    reasoning_effort: '',
    daily_call_limit: 2000,
    timeout_sec: 30,
  },
  revision: 3,
  writable: true,
}

function fakeForm() {
  return {
    getSnapshot: () => FORM_SNAPSHOT,
    subscribe: () => () => {},
    mutate: async () => true,
  }
}

test('client：注册 plugins.bundle.config（包名键，配置内嵌在「乐园」卡片页）', () => {
  const mod = loadClient()
  assert.deepEqual([...mod.inject], ['slots'])
  const registered = []
  const slots = {
    inject(_name, register) {
      return register()
    },
    register(options, component) {
      registered.push({ options, component })
      return () => {}
    },
  }
  const form = fakeForm()
  const cf = {
    get(ns) {
      assert.equal(ns, 'leyuan')
      return form
    },
    whileServed(ns, register) {
      assert.deepEqual([...ns], ['leyuan'])
      register(new Set(['leyuan']))
      return () => {}
    },
  }
  let catalogCalls = 0
  const remote = {
    models: {
      catalog: async () => {
        catalogCalls += 1
        return { ok: true, value: CATALOG }
      },
    },
  }
  const ctx = {
    get(name) {
      if (name === 'slots') return slots
      if (name === 'remote') return remote
      return undefined
    },
    inject(services, cb) {
      if (services.includes('remote')) cb({ remote, effect: () => {} })
      if (services.includes('configForms')) cb({ configForms: cf, slots, effect: () => {} })
    },
  }
  mod.apply(ctx)
  assert.equal(registered.length, 1)
  assert.equal(registered[0].options.name, 'plugins.bundle.config')
  assert.equal(registered[0].options.key, 'dsh-plugin-leyuan')
  assert.equal(registered[0].options.label(), '乐园')

  const el = registered[0].component({ view: 'page' })
  assert.equal(el.type.name, 'ConfigPage')
  assert.equal(el.props.form, form)
  return el.props.loadCatalog().then((res) => {
    assert.equal(res.ok, true)
    assert.equal(catalogCalls, 1)
  })
})

test('client：配置页用三个下拉选项，没有人格字段', () => {
  const mod = loadClient()
  const el = mod.__test.ConfigPage({ form: fakeForm(), loadCatalog: async () => ({ ok: true, value: CATALOG }) })
  const raw = JSON.stringify(el)
  assert.ok(raw.includes('接入码'))
  assert.ok(raw.includes('乐园地址'))
  assert.ok(raw.includes('服务商'))
  assert.ok(raw.includes('模型'))
  assert.ok(raw.includes('思考强度'))
  assert.equal(raw.includes('人格'), false)
  assert.equal(raw.includes('persona'), false)
  const selects = nodesOf(el, (n) => n.type === 'select')
  assert.equal(selects.length, 3)
  assert.equal(nodesOf(el, (n) => n.type === 'textarea').length, 0)
  assert.ok(nodesOf(el, (n) => n.type === 'p').length <= 2)
})

test('selectionView：默认跟随 DSH 默认；选项来自模型目录（服务商/模型/思考强度）', () => {
  const mod = loadClient()
  const v = mod.__test.selectionView(CATALOG, { provider: '', model: '', reasoning_effort: '' })
  assert.equal(v.followsDefault, true)
  assert.equal(v.providerOptions[0].label, '跟随 DSH 默认（deepseek-account）')
  assert.ok(v.providerOptions.some((o) => o.value === 'other' && o.label === 'Other（other）'))
  assert.equal(v.modelOptions[0].label, '跟随 DSH 默认（deepseek-flash）')
  assert.ok(v.modelOptions.some((o) => o.value === 'deepseek-flash' && o.label === 'DeepSeek Flash（deepseek-flash）'))
  assert.ok(v.modelOptions.some((o) => o.value === 'deepseek-pro'))
  assert.equal(v.effortOptions[0].label, '跟随 DSH 默认（max）')
  assert.deepEqual(
    Array.from(v.effortOptions.slice(1), (o) => o.value),
    ['off', 'low', 'max'],
  )
  assert.equal(v.effortDisabled, false)
})

test('selectionView：选了具体服务商只列它下面的模型；思考强度随模型能力变', () => {
  const mod = loadClient()
  const v = mod.__test.selectionView(CATALOG, { provider: 'other', model: 'm1', reasoning_effort: '' })
  assert.equal(v.followsDefault, false)
  assert.deepEqual(Array.from(v.modelOptions, (o) => o.value), ['m1'])
  assert.equal(v.effortOptions[0].label, '模型默认')
  assert.equal(v.effortDisabled, true)

  const flash = mod.__test.selectionView(CATALOG, {
    provider: 'deepseek-account',
    model: 'deepseek-flash',
    reasoning_effort: 'low',
  })
  assert.equal(flash.effortOptions[0].label, '模型默认（high）')
  assert.equal(flash.effortDisabled, false)

  const legacy = mod.__test.selectionView(CATALOG, { provider: 'gone', model: 'old', reasoning_effort: 'turbo' })
  assert.ok(legacy.providerOptions.some((o) => o.value === 'gone' && o.label === 'gone（当前值）'))
  assert.ok(legacy.modelOptions.some((o) => o.value === 'old' && o.label === 'old（当前值）'))
  assert.ok(legacy.effortOptions.some((o) => o.value === 'turbo' && o.label === 'turbo（当前值）'))
  assert.equal(legacy.effortDisabled, false)
})

test('selectionView：读不到模型目录时只保留默认/已保存值，不崩', () => {
  const mod = loadClient()
  const empty = mod.__test.selectionView(null, { provider: '', model: '', reasoning_effort: '' })
  assert.deepEqual(Array.from(empty.providerOptions, (o) => o.label), ['跟随 DSH 默认'])
  assert.deepEqual(Array.from(empty.modelOptions, (o) => o.label), ['跟随 DSH 默认'])
  assert.equal(empty.effortDisabled, true)
  const saved = mod.__test.selectionView(null, { provider: 'p', model: 'm', reasoning_effort: 'low' })
  assert.ok(saved.providerOptions.some((o) => o.value === 'p'))
  assert.ok(saved.modelOptions.some((o) => o.value === 'm'))
  assert.ok(saved.effortOptions.some((o) => o.value === 'low'))
})

test('client：默认值不再含 persona；接入码草稿永远为空（只写不读）', () => {
  const mod = loadClient()
  assert.equal('persona' in mod.__test.DEFAULTS, false)
  const base = mod.__test.baselineOf({ value: { ...FORM_SNAPSHOT.value, persona: '旧人格' } })
  assert.equal('persona' in base, false)
  assert.equal(base.base_url, 'https://leyuantown.com')
  const draft = mod.__test.draftOf({ value: { base_url: 'https://example.test' } })
  assert.equal(draft.token, '')
  assert.equal(draft.daily_call_limit, 2000)
  assert.equal(draft.timeout_sec, 30)
  assert.equal(mod.__test.NS, 'leyuan')
})
