import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const CLIENT_PATH = new URL('../lib/client.js', import.meta.url)
const S1 = 'session-11111111-1111-4111-8111-111111111111'
const S2 = 'session-22222222-2222-4222-8222-222222222222'

/** 最小 React 替身：只够验证组件树结构与状态流转（不跑真实渲染/effect）。 */
function makeReactStub() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false) }
    },
    useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
    useEffect() {},
  }
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('\n')
  return textOf(node.children || [])
}

function findAll(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { node.forEach(n => findAll(n, predicate, out)); return out }
  if (predicate(node)) out.push(node)
  if (node.children) findAll(node.children, predicate, out)
  return out
}

/** 在隔离作用域里加载 client.js 并返回注册结果与测试工具。 */
async function loadClient({ fetchImpl, storageValue } = {}) {
  const code = await readFile(CLIENT_PATH, 'utf8')
  let definition = null
  const store = new Map()
  if (storageValue !== undefined) store.set('dsh.sessions.current', storageValue)
  const win = {
    __ModuleLoader__: { load(def) { definition = def } },
    localStorage: { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) },
  }
  const styleTags = []
  const doc = {
    baseURI: 'http://127.0.0.1:3080/',
    head: { appendChild(el) { styleTags.push(el) } },
    getElementById: () => null,
    createElement: () => ({ id: '', textContent: '', remove() {}, setAttribute() {} }),
    addEventListener() {},
    removeEventListener() {},
  }
  const fetchCalls = []
  const fetchWrapper = (url, init) => {
    fetchCalls.push({ url, init })
    return fetchImpl(url, init)
  }
  const runner = new Function('window', 'document', 'fetch', 'URL', 'console', 'setTimeout', code + '\n//# sourceURL=dsh-purge-delete-client.js')
  runner(win, doc, fetchWrapper, URL, console, (cb, ms) => setTimeout(cb, ms))
  assert.ok(definition, 'client.js 必须调用 window.__ModuleLoader__.load')
  const React = makeReactStub()
  const exports = definition.factory((name) => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  })
  return { definition, exports, React, styleTags, fetchCalls, store }
}

const jsonResponse = (status, payload) => Promise.resolve({
  ok: status >= 200 && status < 300,
  status,
  json: () => Promise.resolve(payload),
})

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms))

test('client.js 以模块加载器格式注册，导出 name / inject / apply', async () => {
  const { definition, exports } = await loadClient({ fetchImpl: () => jsonResponse(200, {}) })
  assert.equal(definition.id, 'dsh-purge-delete')
  assert.equal(exports.name, 'dsh-purge-delete')
  assert.deepEqual([...exports.inject].sort(), ['contextMenus', 'slots'])
  assert.equal(typeof exports.apply, 'function')
})

test('菜单贡献：会话菜单与工作区菜单各自注册红色危险项，当前会话置灰', async () => {
  const { exports } = await loadClient({
    fetchImpl: () => jsonResponse(200, {}),
    storageValue: JSON.stringify({ sessionId: S1 }),
  })
  const menus = []
  const slotRegs = []
  const ctx = {
    effect(fn) { return fn() },
    slots: {
      inject(name, fn) { fn() },
      register(meta, Component) { slotRegs.push({ meta, Component }); return () => {} },
    },
    contextMenus: { register(c) { menus.push(c); return () => {} }, notify() {} },
  }
  exports.apply(ctx)

  assert.equal(slotRegs.length, 1)
  assert.equal(slotRegs[0].meta.name, 'shell.overlay')
  assert.equal(slotRegs[0].meta.id, 'purge-delete-overlay')
  assert.equal(typeof slotRegs[0].Component(), 'object')

  const sessionMenu = menus.find(m => m.id === 'purge-delete.session')
  const workspaceMenu = menus.find(m => m.id === 'purge-delete.workspace')
  assert.ok(sessionMenu && workspaceMenu)
  assert.equal(sessionMenu.target, 'session')
  assert.equal(workspaceMenu.target, 'workspace')
  assert.ok(sessionMenu.order > 600, '会话菜单项应排在归档（600）之后')
  assert.ok(workspaceMenu.order > 300, '工作区菜单项应排在原生删除工作区（300）之后')

  // 非当前会话：可用
  const normal = sessionMenu.resolve({ sessionId: S2, displayTitle: '另一个会话' })
  assert.equal(normal.length, 1)
  assert.equal(normal[0].label, '彻底删除会话')
  assert.equal(normal[0].danger, true)
  assert.equal(normal[0].separatorBefore, true)
  assert.equal(normal[0].afterContent, true)
  assert.equal(normal[0].disabled, false)
  assert.equal(typeof normal[0].run, 'function')

  // 当前正在对话的会话：置灰 + 明确提示
  const current = sessionMenu.resolve({ sessionId: S1, displayTitle: '当前会话' })
  assert.equal(current[0].disabled, true)
  assert.match(current[0].label, /当前会话不可删除/)
  current[0].run()
  assert.equal(exports.__internals.getState().open, false, '置灰项点击不得打开确认框')

  // 工作区菜单
  const ws = workspaceMenu.resolve({ workspaceId: 'ws-a', path: 'D:\\work-a', displayTitle: '工作区A' })
  assert.equal(ws.length, 1)
  assert.equal(ws[0].label, '彻底删除工作区')
  assert.equal(ws[0].danger, true)
  assert.equal(ws[0].separatorBefore, true)
  assert.equal(ws[0].disabled, false)
})

test('确认框：未勾选不可确认；取消/Esc 不改动任何数据；确认后按令牌调用宿主并关闭', async () => {
  const sessionInfo = {
    exists: true, kind: 'session', sessionId: S1, logBytes: 2048, logDirCount: 1, subagentCount: 2,
    archived: false, pinned: false, activityBusy: true, activityText: 'turn×1',
  }
  const posts = []
  const { exports } = await loadClient({
    fetchImpl: (url, init) => {
      if (init && init.method === 'POST') {
        posts.push({ url, init })
        return jsonResponse(200, { ok: true, code: 'deleted', message: '已彻底删除会话' })
      }
      if (url.includes('/inspect')) return jsonResponse(200, { ok: true, info: sessionInfo })
      if (url.includes('/state')) return jsonResponse(200, { ok: true, token: 'tok-1' })
      return jsonResponse(404, null)
    },
  })
  const notifications = []
  const menus = []
  const ctx = {
    effect(fn) { return fn() },
    slots: { inject(name, fn) { fn() }, register(meta, Component) { return () => {} } },
    contextMenus: { register(c) { menus.push(c); return () => {} }, notify(text, ok) { notifications.push([text, ok]) } },
  }
  exports.apply(ctx)
  const api = exports.__internals

  const sessionMenu = menus.find(m => m.id === 'purge-delete.session')
  sessionMenu.resolve({ sessionId: S1, displayTitle: '测试会话' })[0].run()
  assert.equal(api.getState().open, true)
  assert.equal(api.getState().phase, 'loading')
  await tick(10)
  assert.equal(api.getState().phase, 'confirm')
  assert.equal(api.getState().info.logBytes, 2048)
  assert.equal(api.getState().checked, false)

  // 未勾选 → 确认无效、不发 POST
  api.confirmDelete()
  assert.equal(posts.length, 0)
  assert.equal(api.getState().phase, 'confirm')

  // 勾选 → 确认：携带自定义头 + 令牌 + confirm:true
  api._setState({ checked: true })
  api.confirmDelete()
  assert.equal(api.getState().phase, 'working')
  await tick(10)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, '/dsh-purge-delete/api/delete-session')
  assert.equal(posts[0].init.headers['x-dsh-purge-delete'], '1')
  assert.equal(posts[0].init.headers['x-dsh-purge-delete-token'], 'tok-1')
  assert.deepEqual(JSON.parse(posts[0].init.body), { sessionId: S1, confirm: true, callerSessionId: '' })
  assert.equal(api.getState().open, false)
  assert.deepEqual(notifications, [['已彻底删除会话', true]])

  // 取消：不产生任何请求
  api.openDialog('session', { id: S1, title: '测试会话' })
  await tick(10)
  api.closeDialog()
  assert.equal(api.getState().open, false)
  assert.equal(posts.length, 1)
})

test('确认框内容：标题、目标、不可恢复警示、默认焦点在取消、错误态可重试', async () => {
  const sessionInfo = {
    exists: true, kind: 'session', sessionId: S1, logBytes: 2048, logDirCount: 1, subagentCount: 0,
    archived: true, pinned: false, activityBusy: false, activityText: '无',
  }
  let postCount = 0
  const { exports, React } = await loadClient({
    fetchImpl: (url, init) => {
      if (init && init.method === 'POST') {
        postCount += 1
        if (postCount === 1) {
          return jsonResponse(200, {
            ok: false, code: 'stop-failed', message: '无法停止运行中的会话（turn×1），请先手动停止后重试',
            details: { activity: [{ kind: 'turn', items: [{}] }] },
          })
        }
        return jsonResponse(200, { ok: true, code: 'deleted', message: '已彻底删除会话' })
      }
      if (url.includes('/inspect')) return jsonResponse(200, { ok: true, info: sessionInfo })
      if (url.includes('/state')) return jsonResponse(200, { ok: true, token: 'tok-2' })
      return jsonResponse(404, null)
    },
  })
  const menus = []
  let overlay = null
  const ctx = {
    effect(fn) { return fn() },
    slots: {
      inject(name, fn) { fn() },
      register(meta, Component) { if (meta.name === 'shell.overlay') overlay = Component; return () => {} },
    },
    contextMenus: { register(c) { menus.push(c); return () => {} }, notify() {} },
  }
  exports.apply(ctx)
  const api = exports.__internals

  menus.find(m => m.id === 'purge-delete.session').resolve({ sessionId: S1, displayTitle: '测试会话' })[0].run()
  await tick(10)
  api._setState({ checked: true })

  // 渲染确认态组件树（overlay 注册的是包装组件，返回 h(Dialog)）
  const wrapper = overlay()
  const Dialog = wrapper.type
  const confirmTree = Dialog()
  const text = textOf(confirmTree)
  assert.match(text, /彻底删除会话？/)
  assert.match(text, /测试会话/)
  assert.match(text, /会话数据移入插件暂存区保留 7 天，到期自动清除，到期后无法恢复。/)
  assert.match(text, /我已知晓，暂存区 7 天后或清空回收站后不可恢复/)
  assert.match(text, /已归档/)
  const buttons = findAll(confirmTree, n => n.type === 'button')
  const cancel = buttons.find(b => textOf(b) === '取消')
  const confirm = buttons.find(b => textOf(b) === '彻底删除')
  assert.ok(cancel && confirm)
  assert.equal(cancel.props.autoFocus, true, '默认焦点必须在取消')
  assert.equal(confirm.props.disabled, false)

  // 取消 autoFocus 失效时：未勾选应禁用
  api._setState({ checked: false })
  const uncheckedTree = Dialog()
  const confirmDisabled = findAll(uncheckedTree, n => n.type === 'button' && textOf(n) === '彻底删除')[0]
  assert.equal(confirmDisabled.props.disabled, true)

  // 失败态：显示错误并可重试
  api._setState({ checked: true })
  api.confirmDelete()
  await tick(10)
  assert.equal(api.getState().phase, 'error')
  const errTree = Dialog()
  const alert = findAll(errTree, n => n.props && n.props.role === 'alert')[0]
  assert.ok(alert, '失败时必须渲染 role=alert 的可见错误反馈')
  assert.match(textOf(alert), /无法停止运行中的会话/)
  assert.match(textOf(alert), /stop-failed/)
  const retry = findAll(errTree, n => n.type === 'button' && textOf(n) === '重试')[0]
  assert.ok(retry, '失败态必须提供重试入口')

  retry.props.onClick()
  assert.equal(api.getState().phase, 'working')
  await tick(10)
  assert.equal(postCount, 2)
  assert.equal(api.getState().open, false)
})

test('令牌过期（403 forbidden）时自动刷新令牌重试一次；删除当前会话后切走主视图', async () => {
  let stateCalls = 0
  const posts = []
  const sessionInfo = { exists: true, kind: 'session', sessionId: S1, logBytes: 10, logDirCount: 1, subagentCount: 0, archived: false, pinned: false, activityBusy: false, activityText: '无' }
  const { exports, store } = await loadClient({
    storageValue: JSON.stringify({ sessionId: S1 }),
    fetchImpl: (url, init) => {
      if (url.includes('/state')) {
        stateCalls += 1
        return jsonResponse(200, { ok: true, token: 'tok-' + stateCalls })
      }
      if (url.includes('/inspect')) return jsonResponse(200, { ok: true, info: sessionInfo })
      if (init && init.method === 'POST') {
        posts.push(init.headers['x-dsh-purge-delete-token'])
        if (posts.length === 1) return jsonResponse(403, { ok: false, code: 'forbidden', message: '缺少或无效的删除令牌' })
        return jsonResponse(200, { ok: true, code: 'deleted', message: '已彻底删除会话' })
      }
      return jsonResponse(404, null)
    },
  })
  let started = 0
  const ctx = {
    effect(fn) { return fn() },
    slots: { inject(name, fn) { fn() }, register() { return () => {} } },
    contextMenus: { register() { return () => {} }, notify() {} },
    get(name) { return name === 'uiWorkspace' ? { startSession() { started += 1 } } : undefined },
  }
  exports.apply(ctx)
  const api = exports.__internals
  api.openDialog('session', { id: S1, title: '当前会话' })
  await tick(10)
  api._setState({ checked: true })
  api.confirmDelete()
  await tick(20)
  assert.deepEqual(posts, ['tok-1', 'tok-2'], '遇到 403 应刷新令牌后重试一次')
  assert.equal(api.getState().open, false)
  await tick(150)
  assert.equal(started, 1, '删除的是当前会话时必须切走主视图')
})

test('工作区确认摘要包含会话数、日志大小与“工作区文件夹不会被删除”', async () => {
  const wsInfo = {
    exists: true, kind: 'workspace', workspaceId: 'ws-a', title: '工作区A', path: 'D:\\work-a',
    sessionIds: [S1, S2], sessionCount: 2, archivedCount: 1, activeCount: 1, logBytes: 4096,
  }
  const { exports } = await loadClient({
    fetchImpl: (url) => {
      if (url.includes('/inspect')) return jsonResponse(200, { ok: true, info: wsInfo })
      if (url.includes('/state')) return jsonResponse(200, { ok: true, token: 'tok' })
      return jsonResponse(404, null)
    },
  })
  const rows = exports.__internals.summaryRows('workspace', wsInfo, '工作区A', 'D:\\work-a')
  const text = rows.map(r => r.text).join('\n')
  assert.match(text, /将删除：该工作区及其 2 个会话/)
  assert.match(text, /已归档 1 个/)
  assert.match(text, /运行中 1 个/)
  assert.match(text, /不会删除：工作区文件夹中的文件（D:\\work-a）/)
  assert.match(text, /经宿主注册表移除整个工作区注册项/)

  // 勾选“同时删除工作区文件夹”后的摘要
  const withFolder = exports.__internals.summaryRows('workspace', wsInfo, '工作区A', 'D:\\work-a', { deleteFolder: true }).map(r => r.text).join('\n')
  assert.match(withFolder, /同时删除：工作区文件夹 D:\\work-a 及其中的所有文件 → 移入系统回收站，可在回收站中还原/)
  assert.match(withFolder, /不会删除：其他工作区、共享附件/)
  assert.doesNotMatch(withFolder, /不会删除：工作区文件夹中的文件/)
  assert.equal(exports.__internals.formatBytes(2048), '2.0 KB')
  assert.equal(exports.__internals.formatBytes(0), '0 B')
})

test('工作区确认框：可选“同时删除工作区文件夹”默认不勾选，勾选后摘要与请求体带上 deleteFolder', async () => {
  const wsInfo = {
    exists: true, kind: 'workspace', workspaceId: 'ws-a', title: '前置', path: 'D:\\前置',
    folder: { path: 'D:\\前置', exists: true, guardOk: true, guardReason: null, sizeBytes: 1048576, fileCount: 3, dirCount: 1, truncated: false, recycleSupported: true, recycleAvailable: true, recycleReason: null, recycleMaxBytes: 500 * 1024 * 1024, recycleTooLarge: false },
    sessionIds: [S1, S2], sessionCount: 2, archivedCount: 0, activeCount: 0, logBytes: 2048,
  }
  const posts = []
  const { exports } = await loadClient({
    fetchImpl: (url, init) => {
      if (url.includes('/state')) return jsonResponse(200, { ok: true, token: 'tok' })
      if (url.includes('/inspect')) return jsonResponse(200, { ok: true, info: wsInfo })
      if (init && init.method === 'POST') {
        posts.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true, code: 'deleted', message: '已彻底删除工作区、2 个会话及工作区文件夹' })
      }
      return jsonResponse(404, null)
    },
  })
  const menus = []
  let overlay = null
  const ctx = {
    effect(fn) { return fn() },
    slots: { inject(name, fn) { fn() }, register(meta, Component) { if (meta.name === 'shell.overlay') overlay = Component; return () => {} } },
    contextMenus: { register(c) { menus.push(c); return () => {} }, notify() {} },
  }
  exports.apply(ctx)
  const api = exports.__internals
  menus.find(m => m.id === 'purge-delete.workspace').resolve({ workspaceId: 'ws-a', path: 'D:\\前置', displayTitle: '前置' })[0].run()
  await tick(10)
  assert.equal(api.getState().phase, 'confirm')
  assert.equal(api.getState().deleteFolder, false)

  const Dialog = overlay().type
  let tree = Dialog()
  assert.match(textOf(tree), /彻底删除工作区？/)
  assert.match(textOf(tree), /不会删除：工作区文件夹中的文件（D:\\前置，3 个文件，约 1.0 MB）/)
  assert.match(textOf(tree), /勾选下方「同时删除工作区文件夹」可把该文件夹（1.0 MB）移入系统回收站，并释放会话数据 2.0 KB/)
  assert.match(textOf(tree), /同时删除工作区文件夹及其中的所有文件（D:\\前置，移入系统回收站，可还原）/)
  assert.match(textOf(tree), /会话数据移入插件暂存区保留 7 天，到期自动清除/)
  const boxes = () => findAll(tree, n => n.type === 'input' && n.props.type === 'checkbox')
  assert.equal(boxes().length, 2, '工作区确认框应有“知晓”与“同时删除工作区文件夹”两个复选框')
  assert.equal(boxes()[1].props.checked, false, '同时删除文件夹默认不勾选')
  assert.equal(boxes()[1].props.disabled, false)

  boxes()[1].props.onChange({ target: { checked: true } })
  assert.equal(api.getState().deleteFolder, true)
  tree = Dialog()
  assert.match(textOf(tree), /同时删除：工作区文件夹 D:\\前置 及其中的所有文件（3 个文件，约 1.0 MB） → 移入系统回收站，可在回收站中还原/)
  assert.match(textOf(tree), /释放空间：会话日志与缓存 2\.0 KB 立即释放（在插件暂存区保留 7 天）；工作区文件夹 1\.0 MB 移入回收站，清空回收站后才真正释放/)
  assert.match(textOf(tree), /工作区文件夹移入系统回收站，清空回收站后无法恢复/)
  assert.doesNotMatch(textOf(tree), /不会删除：工作区文件夹中的文件/)

  // 仍未勾选“知晓” → 确认按钮禁用
  const disabledConfirm = findAll(tree, n => n.type === 'button' && /彻底删除/.test(textOf(n)))[0]
  assert.equal(disabledConfirm.props.disabled, true)

  api._setState({ checked: true })
  tree = Dialog()
  const confirm = findAll(tree, n => n.type === 'button' && /彻底删除/.test(textOf(n)))[0]
  assert.equal(confirm.props.disabled, false)
  assert.match(textOf(confirm), /含文件夹/)
  confirm.props.onClick()
  await tick(10)
  assert.equal(posts.length, 1)
  assert.deepEqual(posts[0], { workspaceId: 'ws-a', confirm: true, callerSessionId: '', deleteFolder: true })
  assert.equal(api.getState().open, false)
})

test('工作区文件夹受守卫限制时：选项置灰并显示原因', async () => {
  const wsInfo = {
    exists: true, kind: 'workspace', workspaceId: 'ws-a', title: 'X', path: 'C:\\',
    folder: { path: 'C:\\', exists: true, guardOk: false, guardReason: '拒绝删除文件系统根目录' },
    sessionIds: [], sessionCount: 0, archivedCount: 0, activeCount: 0, logBytes: 0,
  }
  const { exports } = await loadClient({
    fetchImpl: (url) => {
      if (url.includes('/inspect')) return jsonResponse(200, { ok: true, info: wsInfo })
      if (url.includes('/state')) return jsonResponse(200, { ok: true, token: 't' })
      return jsonResponse(404, null)
    },
  })
  let overlay = null
  const ctx = {
    effect(fn) { return fn() },
    slots: { inject(name, fn) { fn() }, register(meta, Component) { if (meta.name === 'shell.overlay') overlay = Component; return () => {} } },
    contextMenus: { register() { return () => {} }, notify() {} },
  }
  exports.apply(ctx)
  exports.__internals.openDialog('workspace', { id: 'ws-a', title: 'X', path: 'C:\\' })
  await tick(10)
  const tree = overlay().type()
  const boxes = findAll(tree, n => n.type === 'input' && n.props.type === 'checkbox')
  assert.equal(boxes[1].props.disabled, true)
  assert.match(textOf(tree), /不能同时删除工作区文件夹：拒绝删除文件系统根目录/)
  assert.equal(exports.__internals.getState().deleteFolder, false)
})

test('工作区回收站不可用或文件夹超上限时：选项置灰并显示原因', async () => {
  const makeInfo = folderPatch => ({
    exists: true, kind: 'workspace', workspaceId: 'ws-a', title: 'X', path: 'D:\\work-x',
    folder: { path: 'D:\\work-x', exists: true, guardOk: true, guardReason: null, sizeBytes: 1024, fileCount: 1, dirCount: 0, truncated: false, recycleSupported: true, recycleAvailable: true, recycleReason: null, recycleMaxBytes: 500 * 1024 * 1024, recycleTooLarge: false, ...folderPatch },
    sessionIds: [], sessionCount: 0, archivedCount: 0, activeCount: 0, logBytes: 0,
  })
  const scenarios = [
    [{ recycleAvailable: false, recycleReason: '该磁盘的回收站已关闭（删除即永久删除）' }, /不能同时删除工作区文件夹：该磁盘的回收站已关闭/],
    [{ recycleSupported: false, recycleAvailable: false, recycleReason: '当前系统不支持回收站' }, /不能同时删除工作区文件夹：当前系统不支持回收站/],
    [{ recycleTooLarge: true, recycleReason: '文件夹约 2.0 MB，超过该磁盘回收站上限约 1.0 MB' }, /不能同时删除工作区文件夹：文件夹约 2.0 MB，超过该磁盘回收站上限/],
  ]
  for (const [patch, expected] of scenarios) {
    const wsInfo = makeInfo(patch)
    const { exports } = await loadClient({
      fetchImpl: (url) => {
        if (url.includes('/inspect')) return jsonResponse(200, { ok: true, info: wsInfo })
        if (url.includes('/state')) return jsonResponse(200, { ok: true, token: 't' })
        return jsonResponse(404, null)
      },
    })
    let overlay = null
    const ctx = {
      effect(fn) { return fn() },
      slots: { inject(name, fn) { fn() }, register(meta, Component) { if (meta.name === 'shell.overlay') overlay = Component; return () => {} } },
      contextMenus: { register() { return () => {} }, notify() {} },
    }
    exports.apply(ctx)
    exports.__internals.openDialog('workspace', { id: 'ws-a', title: 'X', path: 'D:\\work-x' })
    await tick(10)
    const tree = overlay().type()
    const boxes = findAll(tree, n => n.type === 'input' && n.props.type === 'checkbox')
    assert.equal(boxes[1].props.disabled, true)
    assert.equal(boxes[1].props.checked, false)
    assert.match(textOf(tree), expected)
    assert.equal(exports.__internals.getState().deleteFolder, false)
  }
})

test('删除成功返回暂存条目时，toast 提供「恢复」动作并调用 /restore-trash', async () => {
  const sessionInfo = {
    exists: true, kind: 'session', sessionId: S2, logBytes: 2048, logDirCount: 1, subagentCount: 0,
    archived: false, pinned: false, activityBusy: false, activityText: '无',
  }
  const posts = []
  let restoreMode = 'ok'
  const { exports } = await loadClient({
    fetchImpl: (url, init) => {
      if (url.includes('/state')) return jsonResponse(200, { ok: true, token: 'tok-r' })
      if (url.includes('/inspect')) return jsonResponse(200, { ok: true, info: sessionInfo })
      if (init && init.method === 'POST') {
        posts.push({ url, init, body: JSON.parse(init.body) })
        if (url.includes('/restore-trash')) {
          if (restoreMode === 'fail') return jsonResponse(200, { ok: false, code: 'not-found', message: '暂存条目不存在或已过期' })
          return jsonResponse(200, { ok: true, restored: [], message: '已恢复' })
        }
        return jsonResponse(200, { ok: true, code: 'deleted', message: '已删除会话（会话数据在插件暂存区保留 7 天，可恢复）', trash: { entryId: 'trash-123-abc', expiresAt: Date.now() + 1000 } })
      }
      return jsonResponse(404, null)
    },
  })
  const notifications = []
  const menus = []
  const ctx = {
    effect(fn) { return fn() },
    slots: { inject(name, fn) { fn() }, register() { return () => {} } },
    contextMenus: { register(c) { menus.push(c); return () => {} }, notify(text, ok, action) { notifications.push({ text, ok, action }) } },
  }
  exports.apply(ctx)
  const api = exports.__internals
  menus.find(m => m.id === 'purge-delete.session').resolve({ sessionId: S2, displayTitle: '会话二' })[0].run()
  await tick(10)
  api._setState({ checked: true })
  api.confirmDelete()
  await tick(20)
  assert.equal(api.getState().open, false)
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].ok, true)
  const action = notifications[0].action
  assert.ok(action, '删除成功且返回暂存条目时必须提供恢复动作')
  assert.equal(action.label, '恢复')
  await action.run()
  assert.equal(posts.length, 2)
  assert.equal(posts[1].url, '/dsh-purge-delete/api/restore-trash')
  assert.deepEqual(posts[1].body, { entryId: 'trash-123-abc', confirm: true })
  assert.equal(posts[1].init.headers['x-dsh-purge-delete'], '1')
  assert.equal(posts[1].init.headers['x-dsh-purge-delete-token'], 'tok-r')

  // 恢复失败时 action.run 必须抛错（宿主 toast 会显示 failureLabel）
  restoreMode = 'fail'
  await assert.rejects(() => action.run(), /暂存条目不存在或已过期/)
})

test('按钮：确认框显示暂存区位置，点「更改位置…」可保存新路径、错误提示与恢复默认', async () => {
  const sessionInfo = {
    exists: true, kind: 'session', sessionId: S2, logBytes: 2048, logDirCount: 1, subagentCount: 0,
    archived: false, pinned: false, activityBusy: false, activityText: '无', trashDir: 'D:\\dsh-purge-delete-trash',
  }
  const posts = []
  const { exports } = await loadClient({
    fetchImpl: (url, init) => {
      if (url.includes('/state')) return jsonResponse(200, { ok: true, token: 'tok-s' })
      if (url.includes('/inspect')) return jsonResponse(200, { ok: true, info: sessionInfo })
      if (init && init.method === 'POST' && url.includes('/trash-dir')) {
        const body = JSON.parse(init.body)
        posts.push({ url, body, init })
        if (body.reset === true) return jsonResponse(200, { ok: true, trashDir: 'C:\\Users\\x\\.dsh\\purge-delete-trash', migrated: 0, migrateFailed: [] })
        if (body.trashDir === 'bad-path') return jsonResponse(400, { ok: false, code: 'bad-request', message: '暂存区路径必须是绝对路径（例如 D:\\dsh-purge-delete-trash）' })
        return jsonResponse(200, { ok: true, trashDir: body.trashDir, migrated: 2, migrateFailed: [] })
      }
      return jsonResponse(404, null)
    },
  })
  const notifications = []
  const menus = []
  let overlay = null
  const ctx = {
    effect(fn) { return fn() },
    slots: { inject(name, fn) { fn() }, register(meta, Component) { if (meta.name === 'shell.overlay') overlay = Component; return () => {} } },
    contextMenus: { register(c) { menus.push(c); return () => {} }, notify(text, ok, action) { notifications.push({ text, ok, action }) } },
  }
  exports.apply(ctx)
  const api = exports.__internals
  menus.find(m => m.id === 'purge-delete.session').resolve({ sessionId: S2, displayTitle: '会话二' })[0].run()
  await tick(10)
  const Dialog = overlay().type
  let tree = Dialog()
  assert.match(textOf(tree), /插件暂存区：D:\\dsh-purge-delete-trash/)
  const editBtn = findAll(tree, n => n.type === 'button' && textOf(n) === '更改位置…')[0]
  assert.ok(editBtn, '确认框必须提供「更改位置…」按钮')
  editBtn.props.onClick()
  tree = Dialog()
  assert.equal(api.getState().settingsOpen, true)
  let input = findAll(tree, n => n.type === 'input' && n.props.type === 'text')[0]
  assert.ok(input)
  assert.equal(input.props.value, 'D:\\dsh-purge-delete-trash')
  // 打开设置面板时主操作按钮隐藏，避免与面板里的「取消」混淆
  assert.equal(findAll(tree, n => n.type === 'button' && textOf(n) === '彻底删除').length, 0)

  input.props.onChange({ target: { value: 'E:\\dsh-trash' } })
  tree = Dialog()
  findAll(tree, n => n.type === 'button' && textOf(n) === '保存')[0].props.onClick()
  await tick(10)
  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, '/dsh-purge-delete/api/trash-dir')
  assert.deepEqual(posts[0].body, { trashDir: 'E:\\dsh-trash', confirm: true })
  assert.equal(posts[0].init.headers['x-dsh-purge-delete'], '1')
  assert.equal(posts[0].init.headers['x-dsh-purge-delete-token'], 'tok-s')
  assert.equal(api.getState().settingsOpen, false)
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].ok, true)
  assert.match(notifications[0].text, /E:\\dsh-trash/)
  assert.match(notifications[0].text, /已迁移 2 个旧暂存条目/)
  tree = Dialog()
  assert.match(textOf(tree), /插件暂存区：E:\\dsh-trash/)
  assert.ok(findAll(tree, n => n.type === 'button' && textOf(n) === '彻底删除').length > 0, '保存后回到删除确认操作栏')

  // 非法路径：面板内显示错误，不关闭设置面板
  findAll(tree, n => n.type === 'button' && textOf(n) === '更改位置…')[0].props.onClick()
  tree = Dialog()
  findAll(tree, n => n.type === 'input' && n.props.type === 'text')[0].props.onChange({ target: { value: 'bad-path' } })
  tree = Dialog()
  findAll(tree, n => n.type === 'button' && textOf(n) === '保存')[0].props.onClick()
  await tick(10)
  tree = Dialog()
  const alert = findAll(tree, n => n.props && n.props.role === 'alert')[0]
  assert.ok(alert)
  assert.match(textOf(alert), /暂存区路径必须是绝对路径/)
  assert.equal(api.getState().settingsOpen, true)
  assert.equal(notifications.length, 1, '失败时不得弹成功提示')

  // 恢复默认
  findAll(tree, n => n.type === 'button' && textOf(n) === '恢复默认')[0].props.onClick()
  await tick(10)
  assert.equal(posts.length, 3)
  assert.deepEqual(posts[2].body, { reset: true, confirm: true })
  tree = Dialog()
  assert.match(textOf(tree), /插件暂存区：C:\\Users\\x\\.dsh\\purge-delete-trash/)
  assert.equal(api.getState().settingsOpen, false)
})

test('菜单入口：会话菜单与工作区菜单提供「暂存区设置…」，打开独立设置面板并保存', async () => {
  const posts = []
  const { exports } = await loadClient({
    fetchImpl: (url, init) => {
      if (url.includes('/state')) return jsonResponse(200, { ok: true, token: 'tok-g' })
      if (url.includes('/api/trash') && (!init || init.method !== 'POST')) return jsonResponse(200, { ok: true, entries: [], trashDir: 'D:\\dsh-purge-delete-trash' })
      if (init && init.method === 'POST' && url.includes('/trash-dir')) {
        const body = JSON.parse(init.body)
        posts.push(body)
        return jsonResponse(200, { ok: true, trashDir: body.trashDir, migrated: 0, migrateFailed: [] })
      }
      return jsonResponse(404, null)
    },
  })
  const menus = []
  let overlay = null
  const ctx = {
    effect(fn) { return fn() },
    slots: { inject(name, fn) { fn() }, register(meta, Component) { if (meta.name === 'shell.overlay') overlay = Component; return () => {} } },
    contextMenus: { register(c) { menus.push(c); return () => {} }, notify() {} },
  }
  exports.apply(ctx)
  const api = exports.__internals
  const sessionSettings = menus.find(m => m.id === 'purge-delete.settings.session')
  const workspaceSettings = menus.find(m => m.id === 'purge-delete.settings.workspace')
  assert.ok(sessionSettings && workspaceSettings, '会话菜单与工作区菜单都应有暂存区设置入口')
  assert.equal(sessionSettings.target, 'session')
  assert.equal(workspaceSettings.target, 'workspace')
  const sItem = sessionSettings.resolve({ sessionId: S1 })[0]
  assert.equal(sItem.label, '彻底删除：暂存区与清理中心…')
  assert.equal(sItem.danger, false)
  assert.equal(typeof sItem.run, 'function')
  const wItem = workspaceSettings.resolve({ workspaceId: 'ws-a' })[0]
  assert.equal(wItem.label, '彻底删除：暂存区与清理中心…')

  sItem.run()
  assert.equal(api.getState().open, true)
  assert.equal(api.getState().kind, 'settings')
  await tick(10)
  assert.equal(api.getState().phase, 'confirm')
  const Dialog = overlay().type
  let tree = Dialog()
  assert.match(textOf(tree), /彻底删除 · 暂存区与清理中心/)
  assert.match(textOf(tree), /当前暂存区：D:\\dsh-purge-delete-trash/)
  const input = findAll(tree, n => n.type === 'input' && n.props.type === 'text')[0]
  assert.equal(input.props.value, 'D:\\dsh-purge-delete-trash')
  input.props.onChange({ target: { value: 'F:\\trash' } })
  tree = Dialog()
  findAll(tree, n => n.type === 'button' && textOf(n) === '保存')[0].props.onClick()
  await tick(10)
  assert.deepEqual(posts, [{ trashDir: 'F:\\trash', confirm: true }])
  tree = Dialog()
  assert.match(textOf(tree), /当前暂存区：F:\\trash/)
  assert.match(textOf(tree), /插件暂存区已设为 F:\\trash/)
  assert.equal(api.getState().open, true, '独立设置面板保存后保持打开，显示新位置')
  findAll(tree, n => n.type === 'button' && textOf(n) === '关闭')[0].props.onClick()
  assert.equal(api.getState().open, false)
})

test('暂存区 / 清理中心面板：列出现有暂存条目并可单条恢复', async () => {
  const restorePosts = []
  const entries = [{
    entryId: 'trash-123-abc', time: Date.now() - 5000, expiresAt: Date.now() + 24 * 60 * 60 * 1000 + 60000,
    kind: 'workspace', workspaceId: 'ws-a', workspaceTitle: '工作区A', workspacePath: 'D:\\work-a',
    itemCount: 2, sizeBytes: 2048, items: [],
  }]
  const { exports } = await loadClient({
    fetchImpl: (url, init) => {
      if (url.includes('/state')) return jsonResponse(200, { ok: true, token: 'tok-panel' })
      if (url.includes('/api/trash') && (!init || init.method !== 'POST')) return jsonResponse(200, { ok: true, entries, trashDir: 'D:\\dsh-purge-delete-trash' })
      if (init && init.method === 'POST' && url.includes('/restore-trash')) {
        restorePosts.push(JSON.parse(init.body))
        return jsonResponse(200, { ok: true, restored: ['a', 'b'], remaining: 0, message: '已恢复 2 项并重建工作区，会话已重新出现在列表中' })
      }
      return jsonResponse(404, null)
    },
  })
  let overlay = null
  exports.apply({
    effect(fn) { return fn() },
    slots: { inject(name, fn) { fn() }, register(meta, Component) { if (meta.name === 'shell.overlay') overlay = Component; return () => {} } },
    contextMenus: { register() { return () => {} }, notify() {} },
  })
  const api = exports.__internals
  api.openSettingsDialog()
  await tick(10)
  const Dialog = overlay().type
  let tree = Dialog()
  let text = textOf(tree)
  assert.match(text, /暂存区记录（7 天内可恢复）/)
  assert.match(text, /工作区：工作区A/)
  assert.match(text, /2 项/)
  assert.match(text, /2\.0 KB/)
  assert.match(text, /保留剩余 1 天/)

  const restoreBtn = findAll(tree, n => n.type === 'button' && textOf(n) === '恢复')[0]
  assert.ok(restoreBtn)
  restoreBtn.props.onClick()
  await tick(10)
  assert.deepEqual(restorePosts, [{ entryId: 'trash-123-abc', confirm: true }])
  tree = Dialog()
  text = textOf(tree)
  assert.match(text, /已恢复 2 项并重建工作区/)
  assert.match(text, /暂存区为空/)
  assert.equal(api.getState().trashEntries.length, 0)
  api.closeDialog()
})