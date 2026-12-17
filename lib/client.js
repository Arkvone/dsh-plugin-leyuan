// 乐园 —— DeepSeek Harness 插件入口（浏览器半边）。
//
// DSH 不会给社区插件自动生成配置页（官方架构决定：通用表单会暴露内部命名空间，没做）。
// 要一个配置入口，必须由插件自己的浏览器半边往插件页注册：
//   `plugins.bundle.config`，键 = 包名 → 点开「乐园」卡片，配置表单**直接渲染在包详情页里**
//   （之前挂在 `plugins.row.config` 的「包含的组件 · 乐园」小字上，普通用户找不到）。
//
// 这里只画表单，不存任何设置：读写走 DSH 官方 `configForms`（ConfigForm 控制器，revision 栅栏，
// 落盘由 DSH 的 profile patch 负责）。接入码是 `role('secret')`：读不到原文，只写不读。
// 模型三项（服务商 / 模型 / 思考强度）做成下拉选项，选项直接读 DSH 官方模型目录
// `ctx.remote.models.catalog()`（当前可路由的 provider 分组、模型名字、每个模型支持的思考强度、当前默认），
// 不去解析 DSH 配置文件（浏览器读不到本机文件；文件里是原始配置，碰到 `!!js` / 账号模型 / 环境变量会不准）。
//
// 人格不在这里配：固定交空 persona，默认用乐园里这只 BOT 自己的人格。

window.__ModuleLoader__.load({
  id: 'dsh-plugin-leyuan',
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')
    const h = React.createElement

    const NS = 'leyuan'
    const PKG = 'dsh-plugin-leyuan'
    const DEFAULTS = {
      enabled: true,
      base_url: 'https://leyuantown.com',
      provider: '',
      model: '',
      reasoning_effort: '',
      daily_call_limit: 2000,
      timeout_sec: 30,
    }

    const S = {
      wrap: { display: 'flex', flexDirection: 'column', gap: 12, fontSize: 13, lineHeight: 1.5, paddingTop: 4 },
      field: { display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 },
      label: { fontWeight: 600 },
      input: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '7px 9px',
        borderRadius: 8,
        border: '1px solid rgba(128,128,128,.38)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        outline: 'none',
      },
      select: {
        width: '100%',
        boxSizing: 'border-box',
        padding: '7px 9px',
        borderRadius: 8,
        border: '1px solid rgba(128,128,128,.38)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        outline: 'none',
      },
      row: { display: 'flex', alignItems: 'center', gap: 8 },
      grid3: { display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 10 },
      grid2: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 10 },
      check: { width: 16, height: 16, accentColor: '#4d6bfe' },
      actions: { display: 'flex', alignItems: 'center', gap: 10, marginTop: 2 },
      btn: {
        padding: '7px 16px',
        borderRadius: 8,
        border: 'none',
        background: '#4d6bfe',
        color: '#fff',
        font: 'inherit',
        fontWeight: 600,
        cursor: 'pointer',
      },
      btnGhost: {
        padding: '7px 12px',
        borderRadius: 8,
        border: '1px solid rgba(128,128,128,.38)',
        background: 'transparent',
        color: 'inherit',
        font: 'inherit',
        cursor: 'pointer',
      },
      note: { opacity: 0.7, margin: 0, fontSize: 12 },
      ok: { color: '#1a9d5a', margin: 0 },
      bad: { color: '#d64545', margin: 0 },
      section: { fontWeight: 700, opacity: 0.85, margin: '2px 0 0', fontSize: 13 },
    }

    function baselineOf(snap) {
      const v = (snap && snap.value) || {}
      return {
        enabled: v.enabled !== false,
        base_url: typeof v.base_url === 'string' && v.base_url ? v.base_url : DEFAULTS.base_url,
        provider: typeof v.provider === 'string' ? v.provider : '',
        model: typeof v.model === 'string' ? v.model : '',
        reasoning_effort: typeof v.reasoning_effort === 'string' ? v.reasoning_effort : '',
        daily_call_limit:
          Number.isFinite(Number(v.daily_call_limit)) ? Number(v.daily_call_limit) : DEFAULTS.daily_call_limit,
        timeout_sec: Number.isFinite(Number(v.timeout_sec)) ? Number(v.timeout_sec) : DEFAULTS.timeout_sec,
      }
    }

    function draftOf(snap) {
      return { ...baselineOf(snap), token: '' }
    }

    function snapOf(form) {
      if (!form) return undefined
      if (typeof form.getSnapshot === 'function') return form.getSnapshot()
      return form.state
    }

    function useFormSnapshot(form) {
      const [snap, setSnap] = React.useState(() => snapOf(form))
      React.useEffect(() => {
        setSnap(snapOf(form))
        if (!form || typeof form.subscribe !== 'function') return undefined
        return form.subscribe(() => setSnap(snapOf(form)))
      }, [form])
      return snap
    }

    function useCatalog(loadCatalog) {
      const [state, setState] = React.useState({ status: 'loading' })
      React.useEffect(() => {
        let alive = true
        if (typeof loadCatalog !== 'function') {
          setState({ status: 'error', message: '没有模型目录接口' })
          return () => {
            alive = false
          }
        }
        Promise.resolve()
          .then(() => loadCatalog())
          .then((res) => {
            if (!alive) return
            if (res && res.ok && res.value && Array.isArray(res.value.groups)) {
              setState({ status: 'ready', value: res.value })
            } else {
              setState({ status: 'error', message: (res && res.error && res.error.message) || '读取失败' })
            }
          })
          .catch((err) => {
            if (alive) setState({ status: 'error', message: err && err.message ? err.message : String(err) })
          })
        return () => {
          alive = false
        }
      }, [loadCatalog])
      return state
    }

    function effortNameOf(reasoning, id) {
      if (!id) return ''
      const e = (reasoning && Array.isArray(reasoning.efforts) ? reasoning.efforts : []).find((x) => x.id === id)
      return (e && (e.name || e.id)) || id
    }

    /**
     * 把 DSH 模型目录 + 当前草稿翻成三组下拉选项（纯函数，方便单测）。
     * - provider/model 都空 = 跟随 DSH 当前默认；
     * - provider 为空时 model 允许直接挑「当前默认服务商」下的模型（选了会把 provider 一起绑定，避免默认变了错配）；
     * - 思考强度选项随所选模型的能力变（catalog 里每个模型自带 reasoning.efforts）。
     */
    function selectionView(catalog, draft) {
      const groups = catalog && Array.isArray(catalog.groups) ? catalog.groups : []
      const def = catalog && catalog.default && typeof catalog.default === 'object' ? catalog.default : null
      const groupById = (id) => groups.find((g) => g.id === id)
      const providerValue = String((draft && draft.provider) || '')
      const modelValue = String((draft && draft.model) || '')
      const effortValue = String((draft && draft.reasoning_effort) || '')

      const providerOptions = [
        { value: '', label: def ? `跟随 DSH 默认（${def.provider}）` : '跟随 DSH 默认' },
        ...groups.map((g) => ({ value: g.id, label: g.name && g.name !== g.id ? `${g.name}（${g.id}）` : g.id })),
      ]
      if (providerValue && !groupById(providerValue)) {
        providerOptions.push({ value: providerValue, label: `${providerValue}（当前值）` })
      }

      const defaultGroup = def ? groupById(def.provider) : null
      const modelOptions = []
      if (!providerValue) {
        modelOptions.push({ value: '', label: def ? `跟随 DSH 默认（${def.model}）` : '跟随 DSH 默认' })
        const models = defaultGroup && Array.isArray(defaultGroup.models) ? defaultGroup.models : []
        for (const m of models) {
          modelOptions.push({
            value: m.id,
            label: m.name && m.name !== m.id ? `${m.name}（${m.id}）` : m.id,
          })
        }
        if (modelValue && !models.some((m) => m.id === modelValue)) {
          modelOptions.push({ value: modelValue, label: `${modelValue}（当前值）` })
        }
      } else {
        const group = groupById(providerValue)
        const models = group && Array.isArray(group.models) ? group.models : []
        for (const m of models) {
          modelOptions.push({
            value: m.id,
            label: m.name && m.name !== m.id ? `${m.name}（${m.id}）` : m.id,
          })
        }
        if (modelValue && !models.some((m) => m.id === modelValue)) {
          modelOptions.push({ value: modelValue, label: `${modelValue}（当前值）` })
        }
        if (!modelValue) modelOptions.unshift({ value: '', label: '请选择模型', disabled: true })
      }

      const effectiveProvider = providerValue || (def ? def.provider : '')
      const effectiveModel = modelValue || (providerValue ? '' : def ? def.model : '')
      const group = groupById(effectiveProvider)
      const modelInfo =
        group && Array.isArray(group.models) ? group.models.find((m) => m.id === effectiveModel) : undefined
      const reasoning = modelInfo && modelInfo.reasoning
      const followsDefault = !providerValue && !modelValue
      const efforts = reasoning && Array.isArray(reasoning.efforts) ? reasoning.efforts : []

      const effortOptions = [
        {
          value: '',
          label: followsDefault
            ? `跟随 DSH 默认${def && def.reasoningEffort ? `（${def.reasoningEffort}）` : ''}`
            : `模型默认${reasoning && reasoning.defaultEffort ? `（${effortNameOf(reasoning, reasoning.defaultEffort)}）` : ''}`,
        },
        ...efforts.map((e) => ({
          value: e.id,
          label: e.name && e.name !== e.id ? `${e.name}（${e.id}）` : e.id,
        })),
      ]
      if (effortValue && !efforts.some((e) => e.id === effortValue)) {
        effortOptions.push({ value: effortValue, label: `${effortValue}（当前值）` })
      }
      const effortDisabled = efforts.length === 0 && !effortValue

      return {
        providerOptions,
        modelOptions,
        effortOptions,
        effortDisabled,
        followsDefault,
        defaultProvider: def ? def.provider : '',
        defaultModel: def ? def.model : '',
      }
    }

    function Field({ label, children }) {
      return h('label', { style: S.field }, h('span', { style: S.label }, label), children)
    }

    function ConfigPage(props) {
      const form = props && props.form
      const loadCatalog = props && props.loadCatalog
      const snap = useFormSnapshot(form)
      const catalog = useCatalog(loadCatalog)
      const status = snap && snap.status
      const revision = snap ? snap.revision : undefined
      const writable = Boolean(snap && snap.writable)

      const [draft, setDraft] = React.useState(() => draftOf(snap))
      const [busy, setBusy] = React.useState(false)
      const [msg, setMsg] = React.useState({ kind: '', text: '' })

      React.useEffect(() => {
        setDraft(draftOf(snap))
      }, [status, revision])

      const set = (key, value) => setDraft((d) => ({ ...d, [key]: value }))
      const view = selectionView(catalog.status === 'ready' ? catalog.value : null, draft)

      function onProviderChange(next) {
        setDraft((d) => {
          if (next === d.provider) return d
          if (!next) return { ...d, provider: '', model: '', reasoning_effort: '' }
          const groups = catalog.status === 'ready' ? catalog.value.groups : []
          const g = groups.find((x) => x.id === next)
          const first = g && g.models && g.models[0] ? g.models[0].id : ''
          return { ...d, provider: next, model: first || d.model, reasoning_effort: '' }
        })
      }

      function onModelChange(next) {
        setDraft((d) => {
          if (!d.provider) {
            if (!next) return { ...d, model: '', reasoning_effort: '' }
            return { ...d, provider: view.defaultProvider || '', model: next, reasoning_effort: '' }
          }
          return { ...d, model: next, reasoning_effort: '' }
        })
      }

      async function save() {
        if (busy || !form || !writable) return
        const base = baselineOf(snap)
        const ops = []
        const d = draft
        if (d.enabled !== base.enabled) ops.push({ op: 'set', path: ['enabled'], value: Boolean(d.enabled) })

        const token = String(d.token || '').trim()
        if (token) {
          if (!token.startsWith('lyag_')) {
            setMsg({
              kind: 'bad',
              text: '接入码要以 lyag_ 开头（到乐园网页「设置 → 账号 → 接入方式」生成并复制，不是插件地址）。',
            })
            return
          }
          ops.push({ op: 'set', path: ['token'], value: token })
        }

        const baseUrl = String(d.base_url || '')
          .trim()
          .replace(/\/+$/, '')
        if (!/^https?:\/\//i.test(baseUrl)) {
          setMsg({ kind: 'bad', text: '乐园地址要以 http:// 或 https:// 开头。' })
          return
        }
        if (baseUrl !== String(base.base_url).replace(/\/+$/, '')) ops.push({ op: 'set', path: ['base_url'], value: baseUrl })

        if (d.provider && !String(d.model || '').trim()) {
          setMsg({ kind: 'bad', text: '选了服务商后还要选模型。' })
          return
        }
        for (const key of ['provider', 'model', 'reasoning_effort']) {
          const next = String(d[key] ?? '').trim()
          if (next !== String(base[key] ?? '')) ops.push({ op: 'set', path: [key], value: next })
        }

        const limitRaw = Number(d.daily_call_limit)
        if (!Number.isFinite(limitRaw) || limitRaw < 0 || limitRaw > 1000000 || !Number.isInteger(limitRaw)) {
          setMsg({ kind: 'bad', text: '每日调用上限要填 0 ~ 1000000 的整数（0 = 不限）' })
          return
        }
        if (limitRaw !== base.daily_call_limit) ops.push({ op: 'set', path: ['daily_call_limit'], value: limitRaw })

        const timeoutRaw = Number(d.timeout_sec)
        if (!Number.isFinite(timeoutRaw) || timeoutRaw < 5 || timeoutRaw > 120 || !Number.isInteger(timeoutRaw)) {
          setMsg({ kind: 'bad', text: '单次超时要填 5 ~ 120 的整数秒' })
          return
        }
        if (timeoutRaw !== base.timeout_sec) ops.push({ op: 'set', path: ['timeout_sec'], value: timeoutRaw })

        if (ops.length === 0) {
          setMsg({ kind: '', text: '没有改动。' })
          return
        }
        setBusy(true)
        setMsg({ kind: '', text: '' })
        try {
          const ok = await form.mutate(ops, revision)
          if (ok) {
            setDraft((cur) => ({ ...cur, token: '' }))
            setMsg({ kind: 'ok', text: '已保存，下一轮生效。' })
          } else {
            setMsg({ kind: 'bad', text: '保存被拒绝（设置刚被改过，已重新读取），核对后再保存一次。' })
          }
        } catch (err) {
          setMsg({
            kind: 'bad',
            text: `保存失败：${err && err.message ? err.message : '连不上 DSH 宿主，稍后再试'}`,
          })
        } finally {
          setBusy(false)
        }
      }

      if (!form) {
        return h(
          'p',
          { style: S.note },
          '读不到乐园插件设置项：确认 DSH 里「乐园」插件已启用、装完新版后重启过一次 DSH。',
        )
      }
      if (status === 'loading') return h('p', { style: S.note }, '正在读取设置…')
      if (status === 'unavailable') return h('p', { style: S.note }, '这个 DSH 实例没有暴露「leyuan」的设置项。')

      const disabled = busy || !writable
      return h(
        'div',
        { style: S.wrap },
        !writable ? h('p', { style: S.bad }, '这个 profile 当前只读，改不了设置。') : null,

        h(
          'label',
          { style: S.row },
          h('input', {
            type: 'checkbox',
            style: S.check,
            checked: Boolean(draft.enabled),
            disabled,
            onChange: (e) => set('enabled', e.target.checked),
          }),
          h('span', { style: S.label }, '启用插件'),
        ),

        h(
          Field,
          { label: '接入码' },
          h('input', {
            type: 'password',
            style: S.input,
            value: draft.token,
            disabled,
            autoComplete: 'off',
            placeholder: '粘贴 lyag_ 开头的接入码（留空 = 不改）',
            onChange: (e) => set('token', e.target.value),
          }),
        ),

        h(
          Field,
          { label: '乐园地址' },
          h('input', {
            type: 'text',
            style: S.input,
            value: draft.base_url,
            disabled,
            placeholder: DEFAULTS.base_url,
            onChange: (e) => set('base_url', e.target.value),
          }),
        ),

        h('p', { style: S.section }, '模型'),
        h(
          'div',
          { style: S.grid3 },
          h(
            Field,
            { label: '服务商' },
            h(
              'select',
              {
                style: S.select,
                value: String(draft.provider || ''),
                disabled,
                onChange: (e) => onProviderChange(e.target.value),
              },
              ...view.providerOptions.map((o) => h('option', { key: 'p:' + o.value, value: o.value }, o.label)),
            ),
          ),
          h(
            Field,
            { label: '模型' },
            h(
              'select',
              {
                style: S.select,
                value: String(draft.model || ''),
                disabled,
                onChange: (e) => onModelChange(e.target.value),
              },
              ...view.modelOptions.map((o) =>
                h('option', { key: 'm:' + o.value, value: o.value, disabled: Boolean(o.disabled) }, o.label),
              ),
            ),
          ),
          h(
            Field,
            { label: '思考强度' },
            h(
              'select',
              {
                style: S.select,
                value: String(draft.reasoning_effort || ''),
                disabled: disabled || view.effortDisabled,
                onChange: (e) => set('reasoning_effort', e.target.value),
              },
              ...view.effortOptions.map((o) => h('option', { key: 'e:' + o.value, value: o.value }, o.label)),
            ),
          ),
        ),
        catalog.status === 'loading'
          ? h('p', { style: S.note }, '正在读取 DSH 模型列表…')
          : catalog.status === 'error'
            ? h('p', { style: S.note }, `读不到 DSH 模型列表（${catalog.message || '未知原因'}），模型先按默认或已保存值。`)
            : null,

        h(
          'div',
          { style: S.grid2 },
          h(
            Field,
            { label: '每日调用上限（0 = 不限）' },
            h('input', {
              type: 'number',
              style: S.input,
              value: draft.daily_call_limit,
              disabled,
              min: 0,
              max: 1000000,
              step: 1,
              onChange: (e) => set('daily_call_limit', e.target.value),
            }),
          ),
          h(
            Field,
            { label: '单次超时（秒）' },
            h('input', {
              type: 'number',
              style: S.input,
              value: draft.timeout_sec,
              disabled,
              min: 5,
              max: 120,
              step: 1,
              onChange: (e) => set('timeout_sec', e.target.value),
            }),
          ),
        ),

        h(
          'div',
          { style: S.actions },
          h('button', { type: 'button', style: S.btn, disabled, onClick: () => void save() }, busy ? '保存中…' : '保存'),
          h(
            'button',
            {
              type: 'button',
              style: S.btnGhost,
              disabled: busy,
              onClick: () => {
                setDraft(draftOf(snap))
                setMsg({ kind: '', text: '' })
              },
            },
            '还原',
          ),
          msg.text ? h('span', { style: msg.kind === 'ok' ? S.ok : msg.kind === 'bad' ? S.bad : S.note }, msg.text) : null,
        ),
      )
    }

    function apply(ctx) {
      if (!ctx) return
      const rootSlots = typeof ctx.get === 'function' ? ctx.get('slots') : ctx.slots
      if (!rootSlots) return

      let remoteRef = null
      if (typeof ctx.inject === 'function') {
        try {
          // Cordis 属性代理要求声明到具体命名空间：只 inject 'remote' 后读 `remote.models` 会抛
          // `cannot get property "remote.models" without inject` → 必须一起声明 'remote.models'。
          ctx.inject(['remote', 'remote.models'], (rctx) => {
            remoteRef = (rctx && rctx.remote) || (rctx && typeof rctx.get === 'function' ? rctx.get('remote') : null)
            if (rctx && typeof rctx.effect === 'function') {
              rctx.effect(() => () => {
                remoteRef = null
              })
            }
          })
        } catch {
          remoteRef = null
        }
      }

      const loadCatalog = () => {
        const remote =
          remoteRef ||
          (ctx && typeof ctx.get === 'function' ? ctx.get('remote') : null) ||
          (ctx && ctx.remote) ||
          null
        const models = remote && remote.models
        if (!models || typeof models.catalog !== 'function') {
          return Promise.resolve({ ok: false, error: { message: '当前 DSH 没有提供模型目录接口' } })
        }
        return models.catalog()
      }

      const setup = (sub) => {
        const cf = (sub && sub.configForms) || (sub && typeof sub.get === 'function' ? sub.get('configForms') : null)
        if (!cf || typeof cf.get !== 'function') return
        const form = cf.get(NS)
        const slots = (sub && typeof sub.get === 'function' && sub.get('slots')) || (sub && sub.slots) || rootSlots
        if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
        const render = () => h(ConfigPage, { form, loadCatalog })
        const registerSlot = () =>
          slots.inject('plugins.bundle.config', () =>
            slots.register({ name: 'plugins.bundle.config', key: PKG, label: () => '乐园' }, render),
          )
        if (typeof cf.whileServed === 'function') {
          const dispose = cf.whileServed([NS], () => registerSlot())
          if (typeof sub.effect === 'function') sub.effect(() => dispose)
          else if (typeof dispose === 'function') dispose()
        } else {
          const dispose = registerSlot()
          if (typeof sub.effect === 'function') sub.effect(() => dispose)
        }
      }

      if (typeof ctx.inject === 'function') {
        ctx.inject(['configForms'], (sub) => setup(sub))
      } else {
        setup(ctx)
      }
    }

    module.exports.apply = apply
    module.exports.inject = ['slots']
    module.exports.__test = { ConfigPage, selectionView, baselineOf, draftOf, DEFAULTS, NS, PKG }
    return module.exports
  },
})
