import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtemp, mkdir, writeFile, rm, readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { existsSync } from 'node:fs'
import { projectKey, encodeSegment, TRASH_DIR, CONFIG_FILE } from '../lib/core.js'
import { apply } from '../lib/index.js'

const SESSION_A = 'session-aaaa1111-1111-4111-8111-111111111111'
const SESSION_B = 'session-bbbb2222-2222-4222-8222-222222222222'

function makeRegistry(workspacePath = 'D:\\work-a') {
  const entities = new Map([['ws-a', {
    id: 'ws-a', title: '工作区A', path: workspacePath, sessionIds: [SESSION_A],
    async detachSession(id) { this.sessionIds = this.sessionIds.filter(x => x !== id) },
  }]])
  const state = { archived: [], pinned: [] }
  return {
    list: () => [...entities.values()],
    get: id => entities.get(id),
    async delete(id) { return entities.delete(id) },
    get archivedSessionIds() { return state.archived },
    get pinnedSessionIds() { return state.pinned },
    async unarchiveSession(id) { state.archived = state.archived.filter(x => x !== id) },
    async unpinSession(id) { state.pinned = state.pinned.filter(x => x !== id) },
  }
}

function setupHost(services) {
  const routes = new Map()
  let command = null
  const disposers = []
  const ctx = {
    inject(deps, cb) {
      const child = {
        effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); return d },
        webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
        commands: { register(def) { command = def; return () => { command = null } } },
      }
      cb(child)
    },
    get(name) { return services[name] },
    async waterfall() { return [] },
    async parallel() {},
    emit() {},
  }
  return { ctx, routes, getCommand: () => command, dispose: () => disposers.forEach(d => d()) }
}

async function callRoute(route, { method = 'GET', url = '/', headers = {}, body } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8')]
  const req = Readable.from(chunks)
  req.method = method
  req.url = url
  req.headers = headers
  let status = 0
  let payload = ''
  const responseHeaders = {}
  const res = {
    headersSent: false,
    writeHead(code, hdrs) { status = code; Object.assign(responseHeaders, hdrs || {}); this.headersSent = true },
    end(chunk) { if (chunk !== undefined) payload += chunk.toString(); this.headersSent = true },
  }
  await route.handler(req, res)
  let json = null
  try { json = JSON.parse(payload) } catch { /* 非 JSON */ }
  return { status, json, payload, headers: responseHeaders }
}

async function makeHostEnv() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'dsh-purge-delete-routes-'))
  const dshHome = path.join(base, 'dsh-home')
  const wsA = path.join(base, 'work-a')
  await mkdir(wsA, { recursive: true })
  await writeFile(path.join(wsA, 'keep.txt'), 'keep')
  const logDir = path.join(dshHome, 'sessions', projectKey(wsA), encodeSegment(SESSION_A))
  await mkdir(logDir, { recursive: true })
  const log = path.join(logDir, 'session.v4.jsonl.zstd')
  await writeFile(log, 'x'.repeat(64))
  await mkdir(path.join(dshHome, 'storages', 'session_projcache', 'sessions'), { recursive: true })
  const cache = path.join(dshHome, 'storages', 'session_projcache', 'sessions', encodeSegment(SESSION_A) + '.json')
  await writeFile(cache, '{}')
  const snapshots = [
    { header: { id: SESSION_A, cwd: wsA }, sizeBytes: 64, location: { kind: 'jsonl', path: log } },
    { header: { id: SESSION_B, cwd: path.join(base, 'work-b') }, sizeBytes: 32, location: { kind: 'jsonl', path: path.join(base, 'missing') } },
  ]
  const services = {
    workspaceRegistry: makeRegistry(wsA),
    sessionPersistence: { list: async () => snapshots },
    sessions: { get: () => undefined },
  }
  const host = setupHost(services)
  const prev = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  apply(host.ctx)
  if (prev === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = prev
  return { base, dshHome, wsA, logDir, cache, services, ...host }
}

const HOST = '127.0.0.1:3080'
const SAME = { host: HOST, origin: 'http://127.0.0.1:3080', 'sec-fetch-site': 'same-origin' }

test('宿主插件注册 11 条私有路由与 /purge-delete 命令', async () => {
  const env = await makeHostEnv()
  assert.deepEqual([...env.routes.keys()].sort(), [
    '/dsh-purge-delete/api/cleanup',
    '/dsh-purge-delete/api/cleanup/scan',
    '/dsh-purge-delete/api/delete-session',
    '/dsh-purge-delete/api/delete-workspace',
    '/dsh-purge-delete/api/inspect',
    '/dsh-purge-delete/api/open-folder',
    '/dsh-purge-delete/api/restore-trash',
    '/dsh-purge-delete/api/settings',
    '/dsh-purge-delete/api/state',
    '/dsh-purge-delete/api/trash',
    '/dsh-purge-delete/api/trash-dir',
  ])
  for (const [routePath, route] of env.routes) {
    assert.equal(route.auth, 'required', routePath + ' 应显式声明 auth: required，接入 DSH 官方路由准入')
  }
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.engines?.dsh, '>=0.3.0-rc.3 <0.4.0 || >=0.4.0-rc.1 <0.5.0', 'engines.dsh 必须阻断忽略 auth 字段的旧版宿主，才能移除市场路由风险披露')
  assert.equal(pkg.dsh?.compatibility?.dsh, pkg.engines?.dsh)
  const cmd = env.getCommand()
  assert.ok(cmd)
  assert.equal(cmd.name, 'purge-delete')
  env.dispose()
  await rm(env.base, { recursive: true, force: true })
})

test('GET /state 发放启动令牌；删除路由校验自定义头、令牌、跨站与来源', async () => {
  const env = await makeHostEnv()
  const state = await callRoute(env.routes.get('/dsh-purge-delete/api/state'), { headers: { host: HOST } })
  assert.equal(state.status, 200)
  assert.equal(state.json.ok, true)
  assert.equal(typeof state.json.token, 'string')
  const token = state.json.token
  const del = env.routes.get('/dsh-purge-delete/api/delete-session')

  // 无令牌 → 403
  const noToken = await callRoute(del, { method: 'POST', headers: { ...SAME }, body: { sessionId: SESSION_A, confirm: true } })
  assert.equal(noToken.status, 403)
  assert.equal(noToken.json.code, 'forbidden')

  // 只有令牌但缺自定义标记头 → 403
  const noMarker = await callRoute(del, {
    method: 'POST', headers: { ...SAME, 'x-dsh-purge-delete-token': token },
    body: { sessionId: SESSION_A, confirm: true },
  })
  assert.equal(noMarker.status, 403)

  // 跨站标记 → 403
  const crossSite = await callRoute(del, {
    method: 'POST',
    headers: { ...SAME, 'sec-fetch-site': 'cross-site', 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { sessionId: SESSION_A, confirm: true },
  })
  assert.equal(crossSite.status, 403)

  // 恶意 Origin → 403
  const badOrigin = await callRoute(del, {
    method: 'POST',
    headers: { host: HOST, origin: 'http://evil.example', 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { sessionId: SESSION_A, confirm: true },
  })
  assert.equal(badOrigin.status, 403)
  assert.equal(badOrigin.json.message, 'untrusted origin')

  // OPTIONS 预检 → 405 且无 CORS 头
  const preflight = await callRoute(del, { method: 'OPTIONS', headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token } })
  assert.equal(preflight.status, 405)
  assert.equal(preflight.headers['access-control-allow-origin'], undefined)

  // 越界 ID（路径穿越）→ 400
  const badId = await callRoute(del, {
    method: 'POST',
    headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { sessionId: '../victim', confirm: true },
  })
  assert.equal(badId.status, 200)
  assert.equal(badId.json.ok, false)
  assert.equal(badId.json.code, 'bad-request')

  // 缺少显式确认 → 400
  const noConfirm = await callRoute(del, {
    method: 'POST',
    headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { sessionId: SESSION_A },
  })
  assert.equal(noConfirm.status, 400)

  env.dispose()
  await rm(env.base, { recursive: true, force: true })
})

test('POST /delete-session 正常删除；inspect 返回影响摘要', async () => {
  const env = await makeHostEnv()
  // DSH_HOME 在 apply 时已解析，这里直接用 inspect 端点（它使用同一 dshHome）
  const token = (await callRoute(env.routes.get('/dsh-purge-delete/api/state'), { headers: { host: HOST } })).json.token
  const inspect = await callRoute(env.routes.get('/dsh-purge-delete/api/inspect'), {
    headers: { host: HOST }, url: `/dsh-purge-delete/api/inspect?kind=session&id=${SESSION_A}`,
  })
  assert.equal(inspect.status, 200)
  assert.equal(inspect.json.info.exists, true)
  assert.equal(inspect.json.info.logBytes, 64)

  const del = await callRoute(env.routes.get('/dsh-purge-delete/api/delete-session'), {
    method: 'POST',
    headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { sessionId: SESSION_A, confirm: true, callerSessionId: SESSION_B },
  })
  assert.equal(del.status, 200)
  assert.equal(del.json.ok, true)
  assert.equal(del.json.code, 'deleted')
  assert.ok(del.json.trash && /^trash-/.test(del.json.trash.entryId), '会话数据应进入插件暂存区')
  assert.equal(existsSync(env.logDir), false, '原位置日志目录已移走')
  assert.equal(existsSync(env.cache), false, '原位置投影缓存已移走')
  assert.equal(env.services.workspaceRegistry.get('ws-a').sessionIds.includes(SESSION_A), false)
  const again = await callRoute(env.routes.get('/dsh-purge-delete/api/delete-session'), {
    method: 'POST',
    headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { sessionId: SESSION_A, confirm: true },
  })
  assert.equal(again.json.ok, true)
  assert.equal(again.json.code, 'already-gone')
  env.dispose()
  await rm(env.base, { recursive: true, force: true })
})

test('GET /trash 与 POST /restore-trash：列出暂存区并从插件暂存区恢复会话数据', async () => {
  const env = await makeHostEnv()
  const token = (await callRoute(env.routes.get('/dsh-purge-delete/api/state'), { headers: { host: HOST } })).json.token
  const del = await callRoute(env.routes.get('/dsh-purge-delete/api/delete-session'), {
    method: 'POST',
    headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { sessionId: SESSION_A, confirm: true, callerSessionId: SESSION_B },
  })
  assert.equal(del.json.ok, true, JSON.stringify(del.json))
  const entryId = del.json.trash.entryId

  const trash = await callRoute(env.routes.get('/dsh-purge-delete/api/trash'), { headers: { host: HOST } })
  assert.equal(trash.status, 200)
  assert.equal(trash.json.ok, true)
  assert.equal(trash.json.trashDir, path.resolve(path.join(env.dshHome, TRASH_DIR)))
  assert.equal(trash.json.entries.length, 1)
  assert.equal(trash.json.entries[0].entryId, entryId)
  assert.equal(trash.json.entries[0].kind, 'session')

  const restore = env.routes.get('/dsh-purge-delete/api/restore-trash')
  // 无令牌 → 403
  const noToken = await callRoute(restore, { method: 'POST', headers: { ...SAME }, body: { entryId, confirm: true } })
  assert.equal(noToken.status, 403)
  // 缺显式确认 → 400
  const noConfirm = await callRoute(restore, {
    method: 'POST', headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { entryId },
  })
  assert.equal(noConfirm.status, 400)
  // 正常恢复
  const restored = await callRoute(restore, {
    method: 'POST', headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { entryId, confirm: true },
  })
  assert.equal(restored.status, 200)
  assert.equal(restored.json.ok, true, JSON.stringify(restored.json))
  assert.equal(restored.json.restored.length, 2)
  assert.equal(existsSync(env.logDir), true, '日志目录恢复到原路径')
  assert.equal(existsSync(env.cache), true, '投影缓存恢复到原路径')
  const after = await callRoute(env.routes.get('/dsh-purge-delete/api/trash'), { headers: { host: HOST } })
  assert.equal(after.json.entries.length, 0, '恢复后暂存条目清空')

  // 默认恢复最近一条（entryId 省略 → 'last'）
  const del2 = await callRoute(env.routes.get('/dsh-purge-delete/api/delete-session'), {
    method: 'POST',
    headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { sessionId: SESSION_A, confirm: true },
  })
  assert.equal(del2.json.ok, true, JSON.stringify(del2.json))
  const restoredLast = await callRoute(restore, {
    method: 'POST', headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { confirm: true },
  })
  assert.equal(restoredLast.json.ok, true, JSON.stringify(restoredLast.json))
  assert.equal(existsSync(env.logDir), true)
  env.dispose()
  await rm(env.base, { recursive: true, force: true })
})

test('/purge-delete 命令：用法、确认要求、自删与自工作区保护', async () => {
  const env = await makeHostEnv()
  const cmd = env.getCommand()
  const run = rawInput => cmd.handler({ rawInput, agent: { session: { id: SESSION_A } } })

  const help = await run('')
  assert.equal(help.kind, 'success')
  assert.match(help.text, /purge-delete session/)

  const unknown = await run('everything x --confirm')
  assert.equal(unknown.kind, 'error')

  const noConfirm = await run(`session ${SESSION_B}`)
  assert.equal(noConfirm.kind, 'error')
  assert.match(noConfirm.text, /--confirm/)

  const self = await run(`session ${SESSION_A} --confirm`)
  assert.equal(self.kind, 'error')
  assert.match(self.text, /当前会话不能删除自己/)

  const badId = await run('session ../evil --confirm')
  assert.equal(badId.kind, 'error')

  const flagOnSession = await run(`session ${SESSION_B} --confirm --delete-folder`)
  assert.equal(flagOnSession.kind, 'error')
  assert.match(flagOnSession.text, /只适用于 workspace/)

  const selfWorkspace = await run('workspace ws-a --confirm')
  assert.equal(selfWorkspace.kind, 'error')
  assert.match(selfWorkspace.text, /refused-self-workspace/)
  assert.ok(env.services.workspaceRegistry.get('ws-a'), '被拒绝后工作区仍存在')

  const gone = await run(`session ${SESSION_B} --confirm`)
  assert.equal(gone.kind, 'success')
  assert.match(gone.text, /已不存在/)

  // 从其他会话执行：带 --delete-folder 时工作区文件夹一并处理（此处文件夹已不存在 → 幂等通过，不触碰真实回收站）
  await rm(env.wsA, { recursive: true, force: true })
  const runAsB = rawInput => cmd.handler({ rawInput, agent: { session: { id: SESSION_B } } })
  const removed = await runAsB('workspace ws-a --confirm --delete-folder')
  assert.equal(removed.kind, 'success', removed.text)
  assert.match(removed.text, /工作区文件夹已/)
  assert.equal(env.services.workspaceRegistry.get('ws-a'), undefined)

  env.dispose()
  await rm(env.base, { recursive: true, force: true })
})

test('/purge-delete 命令：trash 列出暂存区，restore 从暂存区恢复', async () => {
  const env = await makeHostEnv()
  const cmd = env.getCommand()
  const runAsB = rawInput => cmd.handler({ rawInput, agent: { session: { id: SESSION_B } } })

  const empty = await runAsB('trash')
  assert.equal(empty.kind, 'success')
  assert.match(empty.text, /暂存区为空/)

  const removed = await runAsB(`session ${SESSION_A} --confirm`)
  assert.equal(removed.kind, 'success', removed.text)
  assert.match(removed.text, /暂存区/)
  assert.equal(existsSync(env.logDir), false)

  const listed = await runAsB('trash')
  assert.equal(listed.kind, 'success')
  assert.match(listed.text, new RegExp(entryRegexFor('session', SESSION_A)))
  assert.match(listed.text, /trash-/)
  assert.ok(listed.text.includes(path.resolve(path.join(env.dshHome, TRASH_DIR))), 'trash 命令应显示当前暂存区位置')

  const bad = await runAsB('restore ../evil')
  assert.equal(bad.kind, 'error')

  const restored = await runAsB('restore last')
  assert.equal(restored.kind, 'success', restored.text)
  assert.equal(existsSync(env.logDir), true)
  assert.equal(existsSync(env.cache), true)

  const emptyAgain = await runAsB('restore last')
  assert.equal(emptyAgain.kind, 'error')
  env.dispose()
  await rm(env.base, { recursive: true, force: true })
})

test('/purge-delete 命令：config 查看 / 设置 / 恢复默认暂存区位置，自定义位置用于暂存', async () => {
  const env = await makeHostEnv()
  const cmd = env.getCommand()
  const runAsB = rawInput => cmd.handler({ rawInput, agent: { session: { id: SESSION_B } } })

  const cfg0 = await runAsB('config')
  assert.equal(cfg0.kind, 'success')
  assert.ok(cfg0.text.includes(path.resolve(path.join(env.dshHome, TRASH_DIR))))
  assert.ok(cfg0.text.includes(path.join(env.dshHome, CONFIG_FILE)))

  const custom = path.join(env.base, 'custom-trash')
  const set = await runAsB('config trash ' + custom)
  assert.equal(set.kind, 'success', set.text)
  assert.ok(set.text.includes(path.resolve(custom)))
  const cfg1 = await runAsB('config')
  assert.ok(cfg1.text.includes(path.resolve(custom)))

  // 删除会话后数据进入自定义暂存区
  const removed = await runAsB(`session ${SESSION_A} --confirm`)
  assert.equal(removed.kind, 'success', removed.text)
  const trashNames = await readdir(custom)
  assert.equal(trashNames.filter(n => n.startsWith('trash-')).length, 1)
  assert.ok((await readdir(path.join(custom, trashNames.find(n => n.startsWith('trash-'))))).includes('meta.json'))
  const listed = await runAsB('trash')
  assert.ok(listed.text.includes(path.resolve(custom)))

  // 非法路径被拒绝，配置保持不变
  const bad = await runAsB('config trash relative\\dir')
  assert.equal(bad.kind, 'error')
  assert.ok((await runAsB('config')).text.includes(path.resolve(custom)))

  // 恢复默认：旧暂存条目迁回默认暂存区
  const reset = await runAsB('config trash default')
  assert.equal(reset.kind, 'success', reset.text)
  assert.ok(reset.text.includes(path.resolve(path.join(env.dshHome, TRASH_DIR))))
  assert.match(reset.text, /迁移 1 个暂存条目/)
  const cfg2 = await runAsB('config')
  assert.ok(cfg2.text.includes(path.resolve(path.join(env.dshHome, TRASH_DIR))))
  const restoredDefault = await readdir(path.resolve(path.join(env.dshHome, TRASH_DIR)))
  assert.equal(restoredDefault.filter(n => n.startsWith('trash-')).length, 1)
  env.dispose()
  await rm(env.base, { recursive: true, force: true })
})

function entryRegexFor(_kind, id) {
  return '会话 ' + id
}

test('POST /trash-dir：校验令牌与确认，可设置自定义暂存区与恢复默认', async () => {
  const env = await makeHostEnv()
  const token = (await callRoute(env.routes.get('/dsh-purge-delete/api/state'), { headers: { host: HOST } })).json.token
  const route = env.routes.get('/dsh-purge-delete/api/trash-dir')
  const custom = path.join(env.base, 'custom-trash-ui')

  // 无令牌 → 403
  const noToken = await callRoute(route, { method: 'POST', headers: { ...SAME }, body: { trashDir: custom, confirm: true } })
  assert.equal(noToken.status, 403)
  // 缺显式确认 → 400
  const noConfirm = await callRoute(route, {
    method: 'POST', headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { trashDir: custom },
  })
  assert.equal(noConfirm.status, 400)
  // 非法相对路径 → 400
  const invalid = await callRoute(route, {
    method: 'POST', headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { trashDir: 'relative\\dir', confirm: true },
  })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.json.ok, false)
  assert.equal(invalid.json.code, 'bad-request')
  // 正常设置
  const set = await callRoute(route, {
    method: 'POST', headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { trashDir: custom, confirm: true },
  })
  assert.equal(set.status, 200)
  assert.equal(set.json.ok, true, JSON.stringify(set.json))
  assert.equal(set.json.trashDir, path.resolve(custom))
  assert.equal(existsSync(path.resolve(custom)), true, '自定义暂存区目录已创建')
  const trashState = await callRoute(env.routes.get('/dsh-purge-delete/api/trash'), { headers: { host: HOST } })
  assert.equal(trashState.json.trashDir, path.resolve(custom))
  // inspect 返回当前暂存区位置（供确认框显示）
  const inspect = await callRoute(env.routes.get('/dsh-purge-delete/api/inspect'), {
    headers: { host: HOST }, url: `/dsh-purge-delete/api/inspect?kind=session&id=${SESSION_A}`,
  })
  assert.equal(inspect.json.info.trashDir, path.resolve(custom))
  // 恢复默认
  const reset = await callRoute(route, {
    method: 'POST', headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { reset: true, confirm: true },
  })
  assert.equal(reset.status, 200)
  assert.equal(reset.json.ok, true)
  assert.equal(reset.json.trashDir, path.resolve(path.join(env.dshHome, TRASH_DIR)))
  env.dispose()
  await rm(env.base, { recursive: true, force: true })
})

test('POST /delete-workspace 支持可选 deleteFolder（文件夹已不存在时幂等通过）', async () => {
  const env = await makeHostEnv()
  await rm(env.wsA, { recursive: true, force: true })
  const token = (await callRoute(env.routes.get('/dsh-purge-delete/api/state'), { headers: { host: HOST } })).json.token
  const del = await callRoute(env.routes.get('/dsh-purge-delete/api/delete-workspace'), {
    method: 'POST',
    headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { workspaceId: 'ws-a', confirm: true, deleteFolder: true },
  })
  assert.equal(del.status, 200)
  assert.equal(del.json.ok, true, JSON.stringify(del.json))
  assert.equal(del.json.deleteFolder, true)
  assert.equal(del.json.folderDeleted, true)
  assert.equal(del.json.folderAlreadyAbsent, true)
  assert.equal(del.json.folderRecycled, false)
  assert.ok(del.json.trash && /^trash-/.test(del.json.trash.entryId))
  assert.equal(existsSync(env.wsA), false)
  assert.equal(env.services.workspaceRegistry.get('ws-a'), undefined)
  env.dispose()
  await rm(env.base, { recursive: true, force: true })
})

test('POST /delete-workspace 不带 deleteFolder 时保留工作区文件夹', async () => {
  const env = await makeHostEnv()
  const token = (await callRoute(env.routes.get('/dsh-purge-delete/api/state'), { headers: { host: HOST } })).json.token
  const del = await callRoute(env.routes.get('/dsh-purge-delete/api/delete-workspace'), {
    method: 'POST',
    headers: { ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token },
    body: { workspaceId: 'ws-a', confirm: true },
  })
  assert.equal(del.status, 200)
  assert.equal(del.json.ok, true, JSON.stringify(del.json))
  assert.equal(del.json.deleteFolder, false)
  assert.equal(existsSync(env.wsA), true, '默认不删除工作区文件夹')
  assert.equal(existsSync(path.join(env.wsA, 'keep.txt')), true)
  assert.equal(env.services.workspaceRegistry.get('ws-a'), undefined)
  env.dispose()
  await rm(env.base, { recursive: true, force: true })
})

test('P0 路由：/trash 返回配置与统计，/settings 更新设置，/cleanup 扫描与清理，/open-folder 鉴权', async () => {
  const env = await makeHostEnv()
  const authHeaders = token => ({ ...SAME, 'x-dsh-purge-delete': '1', 'x-dsh-purge-delete-token': token })
  const token = (await callRoute(env.routes.get('/dsh-purge-delete/api/state'), { headers: { host: HOST } })).json.token
  try {
    const del = await callRoute(env.routes.get('/dsh-purge-delete/api/delete-session'), {
      method: 'POST', headers: authHeaders(token), body: { sessionId: SESSION_A, confirm: true },
    })
    assert.equal(del.status, 200)
    assert.equal(del.json.ok, true, JSON.stringify(del.json))

    const trash = await callRoute(env.routes.get('/dsh-purge-delete/api/trash'), { headers: { host: HOST } })
    assert.equal(trash.status, 200)
    assert.equal(trash.json.ok, true)
    assert.equal(trash.json.config.retentionDays, 7)
    assert.equal(trash.json.config.maxBytes, 0)
    assert.equal(trash.json.config.autoCleanOnStartup, true)
    assert.ok(trash.json.stats && trash.json.stats.entryCount === 1 && trash.json.stats.currentBytes > 0)
    assert.match(trash.json.entries[0].items[0].sha256, /^[0-9a-f]{64}$/)

    const settings = env.routes.get('/dsh-purge-delete/api/settings')
    const settingsNoToken = await callRoute(settings, { method: 'POST', headers: { ...SAME }, body: { confirm: true, retentionDays: 2 } })
    assert.equal(settingsNoToken.status, 403)
    const settingsNoConfirm = await callRoute(settings, { method: 'POST', headers: authHeaders(token), body: { retentionDays: 2 } })
    assert.equal(settingsNoConfirm.status, 400)
    const settingsBad = await callRoute(settings, { method: 'POST', headers: authHeaders(token), body: { confirm: true, retentionDays: 99 } })
    assert.equal(settingsBad.status, 400)
    const settingsOk = await callRoute(settings, {
      method: 'POST', headers: authHeaders(token),
      body: { confirm: true, retentionDays: 2, maxBytes: 100 * 1024 * 1024, autoCleanOnStartup: false },
    })
    assert.equal(settingsOk.status, 200)
    assert.equal(settingsOk.json.ok, true)
    assert.equal(settingsOk.json.config.retentionDays, 2)
    assert.equal(settingsOk.json.config.maxBytes, 100 * 1024 * 1024)
    assert.equal(settingsOk.json.config.autoCleanOnStartup, false)
    assert.equal(settingsOk.json.updatedEntries, 1)
    const trashAfter = await callRoute(env.routes.get('/dsh-purge-delete/api/trash'), { headers: { host: HOST } })
    assert.equal(trashAfter.json.config.retentionDays, 2)
    assert.equal(trashAfter.json.entries[0].expiresAt - trashAfter.json.entries[0].time, 2 * 24 * 60 * 60 * 1000)

    const scan = await callRoute(env.routes.get('/dsh-purge-delete/api/cleanup/scan'), { headers: { host: HOST } })
    assert.equal(scan.status, 200)
    assert.equal(scan.json.ok, true)
    const ids = scan.json.categories.map(c => c.id)
    assert.deepEqual(ids, ['expired-trash', 'empty-dirs', 'orphan-caches', 'pending-workspaces'])
    assert.equal(scan.json.categories.find(c => c.id === 'pending-workspaces').safe, false)

    const cleanupRoute = env.routes.get('/dsh-purge-delete/api/cleanup')
    const cleanupNoToken = await callRoute(cleanupRoute, { method: 'POST', headers: { ...SAME }, body: { confirm: true } })
    assert.equal(cleanupNoToken.status, 403)
    const cleanupUnknown = await callRoute(cleanupRoute, { method: 'POST', headers: authHeaders(token), body: { confirm: true, categories: ['nope'] } })
    assert.equal(cleanupUnknown.status, 400)
    const cleanupOk = await callRoute(cleanupRoute, {
      method: 'POST', headers: authHeaders(token),
      body: { confirm: true, categories: ['expired-trash', 'empty-dirs', 'orphan-caches'] },
    })
    assert.equal(cleanupOk.status, 200)
    assert.equal(cleanupOk.json.ok, true)
    assert.equal(typeof cleanupOk.json.cleanedAt, 'number')

    const openNoToken = await callRoute(env.routes.get('/dsh-purge-delete/api/open-folder'), {
      method: 'POST', headers: { ...SAME }, body: { target: 'trash' },
    })
    assert.equal(openNoToken.status, 403)
  } finally {
    env.dispose()
    await rm(env.base, { recursive: true, force: true })
  }
})