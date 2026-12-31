import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm, access, symlink, readdir, rename, utimes } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { existsSync } from 'node:fs'
import {
  deleteSession, deleteWorkspace, inspectSession, inspectWorkspace,
  projectKey, encodeSegment, decodeSegment, isSafeId, assertInsideRoot, checkFolderDeletionGuard, PurgeError,
  listTrash, restoreTrashEntry, restoreLatestTrash, purgeExpiredTrash, TRASH_DIR,
  getTrashConfig, setTrashDir, resolveTrashDir, checkTrashDirGuard, CONFIG_FILE, TRASH_DIR_ENV, getWorkspacePath,
  updatePluginSettings, getTrashStats, enforceTrashQuota, scanCleanup, cleanupNow, inspectGitState, RESTORE_BACKUP_DIR,
} from '../lib/core.js'

/** 模拟系统回收站（测试用）：把目录真实移走来模拟进入回收站，并记录调用。 */
function fakeRecycle(extra = {}) {
  const calls = []
  const io = {
    recycleInfo: async () => ({ supported: true, available: true, maxBytes: 500 * 1024 * 1024, reason: null }),
    recycle: async (dir) => { calls.push(dir); await rm(dir, { recursive: true, force: true }); return { ok: true } },
    ...extra,
  }
  return { io, calls }
}

const IDS = {
  s1: 'session-11111111-1111-4111-8111-111111111111',
  s2: 'session-22222222-2222-4222-8222-222222222222',
  s3: 'session-33333333-3333-4333-8333-333333333333',
  s4: 'session-44444444-4444-4444-8444-444444444444',
  orphan: 'session-99999999-9999-4999-8999-999999999999',
}

/** 构造一个隔离的假 DSH_HOME（真实磁盘布局：sessions/<projectKey>/<id>/session.v4.jsonl.zstd + 投影缓存）。 */
async function makeFixture() {
  const base = await mkdtemp(path.join(os.tmpdir(), 'dsh-purge-delete-test-'))
  const dshHome = path.join(base, 'dsh-home')
  const wsA = path.join(base, 'work-a')
  const wsB = path.join(base, 'work-b')
  await mkdir(wsA, { recursive: true })
  await mkdir(wsB, { recursive: true })
  await writeFile(path.join(wsA, 'keep-me.txt'), 'workspace file must survive')
  await writeFile(path.join(wsB, 'other.txt'), 'other workspace file')
  await mkdir(path.join(dshHome, 'attachments', 'v1'), { recursive: true })
  await writeFile(path.join(dshHome, 'attachments', 'v1', 'shared.bin'), 'shared attachment')

  const snapshots = []
  async function addSession(id, cwd, { origin, parentSession, size } = {}) {
    const dir = path.join(dshHome, 'sessions', projectKey(cwd), encodeSegment(id))
    await mkdir(dir, { recursive: true })
    const log = path.join(dir, 'session.v4.jsonl.zstd')
    await writeFile(log, 'x'.repeat(size ?? 128))
    await mkdir(path.join(dshHome, 'storages', 'session_projcache', 'sessions'), { recursive: true })
    await writeFile(path.join(dshHome, 'storages', 'session_projcache', 'sessions', encodeSegment(id) + '.json'), '{"version":1,"record":{}}')
    snapshots.push({
      header: { id, cwd, createdAt: Date.now(), ...(origin ? { origin } : {}), ...(parentSession ? { parentSession } : {}) },
      sizeBytes: size ?? 128,
      location: { kind: 'jsonl', path: log },
    })
    return { dir, log, cache: path.join(dshHome, 'storages', 'session_projcache', 'sessions', encodeSegment(id) + '.json') }
  }

  return { base, dshHome, wsA, wsB, snapshots, addSession }
}

/** 构造假工作区注册表（只实现测试用到的公开面）。 */
function makeRegistry(definition) {
  const entities = new Map()
  const state = { archived: [...(definition.archived ?? [])], pinned: [...(definition.pinned ?? [])] }
  const calls = []
  const flags = { failDelete: false, deleteError: null }

  for (const w of definition.workspaces) {
    entities.set(w.id, {
      id: w.id, title: w.title, path: w.path, sessionIds: [...w.sessionIds],
      async detachSession(sessionId) {
        calls.push(['detach', w.id, sessionId])
        const idx = this.sessionIds.indexOf(sessionId)
        if (idx >= 0) this.sessionIds.splice(idx, 1)
      },
    })
  }

  return {
    calls, flags,
    list: () => [...entities.values()],
    get: id => entities.get(id),
    async delete(id) {
      calls.push(['delete', id])
      if (flags.failDelete) throw flags.deleteError ?? new Error('registry write failed')
      if (!entities.has(id)) return false
      entities.delete(id)
      return true
    },
    get archivedSessionIds() { return state.archived },
    get pinnedSessionIds() { return state.pinned },
    async unarchiveSession(id) {
      calls.push(['unarchive', id])
      state.archived = state.archived.filter(x => x !== id)
    },
    async unpinSession(id) {
      calls.push(['unpin', id])
      state.pinned = state.pinned.filter(x => x !== id)
    },
  }
}

/** 构造 DSH 0.4 风格工作区注册表：Workspace 实体无 path，目录经 environments.mainDirectory 提供。 */
function makeRegistry04(definition) {
  const entities = new Map()
  const envDirs = new Map()
  const state = { archived: [...(definition.archived ?? [])], pinned: [...(definition.pinned ?? [])] }
  const calls = []
  const flags = { failDelete: false, deleteError: null }
  for (const w of definition.workspaces) {
    const envId = w.defaultEnvironmentId ?? ('env-' + w.id)
    envDirs.set(envId, w.path)
    entities.set(w.id, {
      id: w.id, title: w.title, defaultEnvironmentId: envId, sessionIds: [...w.sessionIds],
      async attachSession(sessionId) {
        calls.push(['attach', w.id, sessionId])
        if (!this.sessionIds.includes(sessionId)) this.sessionIds = [sessionId, ...this.sessionIds]
      },
      async detachSession(sessionId) {
        calls.push(['detach', w.id, sessionId])
        this.sessionIds = this.sessionIds.filter(x => x !== sessionId)
      },
    })
  }
  const registry = {
    calls, flags, entities, envDirs,
    environments: {
      mainDirectory(envId) {
        if (!envDirs.has(envId)) throw new Error('unknown environment: ' + envId)
        return envDirs.get(envId)
      },
    },
    list: () => [...entities.values()],
    get: id => entities.get(id),
    async delete(id) {
      calls.push(['delete', id])
      if (flags.failDelete) throw flags.deleteError ?? new Error('registry write failed')
      if (!entities.has(id)) return false
      entities.delete(id)
      return true
    },
    async create(wsPath, title) {
      calls.push(['create', wsPath, title])
      const id = 'ws-recreated'
      const envId = 'env-recreated'
      envDirs.set(envId, wsPath)
      const ws = {
        id, title, defaultEnvironmentId: envId, sessionIds: [],
        async attachSession(sessionId) {
          calls.push(['attach', id, sessionId])
          if (!this.sessionIds.includes(sessionId)) this.sessionIds = [sessionId, ...this.sessionIds]
        },
        async detachSession(sessionId) { this.sessionIds = this.sessionIds.filter(x => x !== sessionId) },
      }
      entities.set(id, ws)
      return ws
    },
    get archivedSessionIds() { return state.archived },
    get pinnedSessionIds() { return state.pinned },
    async unarchiveSession(id) { calls.push(['unarchive', id]); state.archived = state.archived.filter(x => x !== id) },
    async unpinSession(id) { calls.push(['unpin', id]); state.pinned = state.pinned.filter(x => x !== id) },
  }
  return registry
}

function makeCtx({ registry, snapshots, live = new Set(), activity = {}, stopBehavior = 'settle' }) {
  const emitted = []
  const stopped = []
  const activityState = new Map(Object.entries(activity))
  const ctx = {
    get(name) {
      if (name === 'workspaceRegistry') return registry
      if (name === 'sessionPersistence') return { list: async () => snapshots }
      if (name === 'sessions') return { get: id => (live.has(id) ? { id } : undefined) }
      return undefined
    },
    async waterfall(event, payload, next) {
      if (event === 'workspace/session-activity') {
        return activityState.has(String(payload.sessionId)) ? activityState.get(String(payload.sessionId)) : next()
      }
      return next()
    },
    async parallel(event, payload) {
      if (event !== 'workspace/session-stop') return
      const id = String(payload.sessionId)
      stopped.push(id)
      const behavior = typeof stopBehavior === 'function' ? stopBehavior(id) : stopBehavior
      if (behavior === 'settle') activityState.set(id, [])
      else if (behavior === 'throw') throw new AggregateError([new Error('stop provider failed')])
    },
    emit(event, id) { emitted.push([event, id]) },
  }
  return { ctx, emitted, stopped, activityState }
}

async function readAudit(dshHome) {
  const file = path.join(dshHome, 'purge-delete.log')
  const text = await readFile(file, 'utf8')
  return text.trim().split('\n').map(line => JSON.parse(line))
}

const exists = p => existsSync(p)
const fast = { stopTimeoutMs: 100, pollMs: 15 }

test('路径工具与真实 DSH 布局一致', () => {
  assert.equal(projectKey('D:\\dsh work'), '--D-dsh~0020work--')
  assert.equal(projectKey('D:\\AI_trouble'), '--D-AI_trouble--')
  assert.equal(encodeSegment('a b~c'), 'a~0020b~007Ec')
  assert.equal(decodeSegment(encodeSegment('x~y 中')), 'x~y 中')
  assert.equal(isSafeId('session-11111111-1111-4111-8111-111111111111'), true)
  assert.equal(isSafeId('../evil'), false)
  assert.equal(isSafeId('a/b'), false)
  assert.throws(() => assertInsideRoot('/root/sessions', '/root/sessions/../storages/x'), (e) => e instanceof PurgeError && e.code === 'path-outside-root')
})

test('范围A：彻底删除会话——只删该会话的日志与缓存，并移除注册表会话记录', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA, { size: 256 })
  const a2 = await fx.addSession(IDS.s2, fx.wsA, { size: 512 })
  const a3 = await fx.addSession(IDS.s3, fx.wsA, { size: 64 })
  const b4 = await fx.addSession(IDS.s4, fx.wsB, { size: 64 })
  const registry = makeRegistry({
    workspaces: [
      { id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1, IDS.s2, IDS.s3] },
      { id: 'ws-b', title: 'B', path: fx.wsB, sessionIds: [IDS.s4] },
    ],
    archived: [IDS.s1],
    pinned: [IDS.s2],
  })
  const { ctx, emitted } = makeCtx({ registry, snapshots: fx.snapshots })

  const result = await deleteSession(ctx, { sessionId: IDS.s2, dshHome: fx.dshHome, ...fast })
  assert.equal(result.ok, true)
  assert.equal(result.code, 'deleted')
  assert.equal(result.stoppedLiveWork, false)
  assert.equal(exists(a2.dir), false, '目标会话日志目录应从原位置移除')
  assert.equal(exists(a2.cache), false, '目标会话投影缓存应从原位置移除')
  assert.ok(result.trash && result.trash.entryId, '会话数据应移入插件暂存区（可恢复）')
  const stashed = await readdir(path.join(fx.dshHome, TRASH_DIR, result.trash.entryId))
  assert.ok(stashed.includes('meta.json'))
  assert.equal(stashed.filter(n => n.startsWith('log-')).length, 1, '日志目录留在暂存区')
  assert.equal(stashed.filter(n => n.startsWith('cache-')).length, 1, '投影缓存留在暂存区')
  assert.equal(exists(a1.dir) && exists(a1.cache), true, '其他会话不受影响')
  assert.equal(exists(a3.dir) && exists(a3.cache), true)
  assert.equal(exists(b4.dir), true, '其他工作区不受影响')
  const wsA = registry.get('ws-a')
  assert.ok(wsA, '工作区注册项必须保留')
  assert.deepEqual(wsA.sessionIds, [IDS.s1, IDS.s3])
  assert.deepEqual([...registry.pinnedSessionIds], [], '置顶记录应随会话删除移除')
  assert.deepEqual([...registry.archivedSessionIds], [IDS.s1], '其他会话的归档记录不受影响')
  assert.deepEqual(emitted, [['api-session/removed', IDS.s2]])
  assert.equal(exists(path.join(fx.wsA, 'keep-me.txt')), true, '工作区实体文件不得被删')
  assert.equal(exists(path.join(fx.dshHome, 'attachments', 'v1', 'shared.bin')), true, '共享附件库不得被删')
  const audit = await readAudit(fx.dshHome)
  assert.equal(audit.at(-1).action, 'delete-session')
  assert.equal(audit.at(-1).ok, true)
  assert.equal(audit.at(-1).targetId, IDS.s2)
  assert.equal(JSON.stringify(audit.at(-1)).includes('secret-conversation'), false)
  await rm(fx.base, { recursive: true, force: true })
})

test('范围A：当前会话禁止自删，磁盘与注册表无变化', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx, emitted } = makeCtx({ registry, snapshots: fx.snapshots })

  const result = await deleteSession(ctx, { sessionId: IDS.s1, callerSessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'refused-self-delete')
  assert.equal(exists(a1.dir), true)
  assert.deepEqual(registry.get('ws-a').sessionIds, [IDS.s1])
  assert.deepEqual(emitted, [])
  await rm(fx.base, { recursive: true, force: true })
})

test('范围A：活动会话先停止再删除', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const activity = { [IDS.s1]: [{ kind: 'turn', items: [{ id: IDS.s1 }] }] }
  const { ctx, stopped } = makeCtx({ registry, snapshots: fx.snapshots, activity, stopBehavior: 'settle' })

  const result = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
  assert.equal(result.ok, true)
  assert.equal(result.stoppedLiveWork, true)
  assert.deepEqual(stopped, [IDS.s1])
  assert.equal(exists(a1.dir), false)
  await rm(fx.base, { recursive: true, force: true })
})

test('范围A：无法停止运行中的会话时中止，不触碰文件与注册表', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const activity = { [IDS.s1]: [{ kind: 'subagent', items: [{ id: 'sub-1' }] }] }
  const { ctx, emitted } = makeCtx({ registry, snapshots: fx.snapshots, activity, stopBehavior: 'ignore' })

  const result = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'stop-failed')
  assert.match(result.message, /无法停止运行中的会话/)
  assert.equal(exists(a1.dir) && exists(a1.cache), true)
  assert.deepEqual(registry.get('ws-a').sessionIds, [IDS.s1])
  assert.deepEqual(emitted, [])
  await rm(fx.base, { recursive: true, force: true })
})

test('范围A：目标不存在时幂等返回 already-gone', async () => {
  const fx = await makeFixture()
  const registry = makeRegistry({ workspaces: [] })
  const { ctx } = makeCtx({ registry, snapshots: [] })
  const result = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
  assert.equal(result.ok, true)
  assert.equal(result.code, 'already-gone')
  await rm(fx.base, { recursive: true, force: true })
})

test('范围A：非法 ID（路径穿越）被拒绝且不触碰越界文件', async () => {
  const fx = await makeFixture()
  const victim = path.join(fx.base, 'victim.txt')
  await writeFile(victim, 'do not delete')
  const registry = makeRegistry({ workspaces: [] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })

  for (const bad of ['../victim.txt', '..', 'a/b', '', 'session-1/../../x']) {
    const result = await deleteSession(ctx, { sessionId: bad, dshHome: fx.dshHome, ...fast })
    assert.equal(result.ok, false)
    assert.equal(result.code, 'bad-request')
  }
  assert.equal(exists(victim), true)
  await rm(fx.base, { recursive: true, force: true })
})

test('范围A：移入暂存区的条目失败时给出反馈，不误报成功（文件占用 / 无权限）', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx, emitted } = makeCtx({ registry, snapshots: fx.snapshots })
  const busy = Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY', path: a1.dir })
  const io = { exists: existsSync, move: async (source, target) => { if (source === a1.dir) throw busy; return rename(source, target) } }

  const result = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, io, ...fast })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'trash-failed')
  assert.match(result.message, /EBUSY/)
  assert.equal(result.details.fsCode, 'EBUSY')
  assert.equal(exists(a1.dir), true, '移入暂存区失败时原文件必须保留')
  assert.deepEqual(registry.get('ws-a').sessionIds, [IDS.s1], '失败时不得继续清理注册表')
  assert.deepEqual(emitted, [])
  const trashNames = existsSync(path.join(fx.dshHome, TRASH_DIR)) ? await readdir(path.join(fx.dshHome, TRASH_DIR)) : []
  assert.equal(trashNames.length, 0, '失败后不遗留半个暂存条目')
  const audit = await readAudit(fx.dshHome)
  assert.equal(audit.at(-1).ok, false)
  await rm(fx.base, { recursive: true, force: true })
})

test('范围A：删除后文件重新出现判定 resurrected 失败', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
  // 模拟宿主写回：rm 正常执行，但复查时目标仍存在
  const io = { rm: (target, options) => rm(target, options), exists: target => target === a1.dir || existsSync(target) }

  const result = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, io, ...fast })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'resurrected')
  assert.deepEqual(result.details.paths, [a1.dir])
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B：彻底删除工作区——经宿主注册表移除工作区，并清除其全部会话（含归档/子代理/未登记目录），不残留', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA, { size: 100 })
  const a2 = await fx.addSession(IDS.s2, fx.wsA, { size: 200 })
  const a3 = await fx.addSession(IDS.s3, fx.wsA, { origin: 'subagent', parentSession: IDS.s1, size: 50 })
  const orphan = await fx.addSession(IDS.orphan, fx.wsA, { size: 30 }) // 磁盘上存在但注册表未登记
  const b4 = await fx.addSession(IDS.s4, fx.wsB, { size: 70 })
  const registry = makeRegistry({
    workspaces: [
      { id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1, IDS.s2] }, // 子代理与孤儿目录不在登记中
      { id: 'ws-b', title: 'B', path: fx.wsB, sessionIds: [IDS.s4] },
    ],
    archived: [IDS.s2],
    pinned: [],
  })
  const { ctx, emitted } = makeCtx({ registry, snapshots: fx.snapshots })

  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-a', dshHome: fx.dshHome, ...fast })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.code, 'deleted')
  assert.equal(result.registryRemoved, true)
  assert.equal(result.sessionCount, 4)
  assert.equal(result.projDirRemoved, true)
  assert.ok(registry.calls.some(c => c[0] === 'delete' && c[1] === 'ws-a'), '必须调用宿主注册表 delete')
  assert.equal(registry.get('ws-a'), undefined, '工作区注册项应被移除')
  assert.deepEqual([...registry.archivedSessionIds], [], '归档记录应清理')

  for (const s of [a1, a2, a3, orphan]) {
    assert.equal(exists(s.dir), false, `会话目录应被删除：${s.dir}`)
    assert.equal(exists(s.cache), false, `投影缓存应被删除：${s.cache}`)
  }
  assert.equal(exists(path.join(fx.dshHome, 'sessions', projectKey(fx.wsA))), false, '工作区 sessions 项目目录应被移除')
  assert.equal(exists(b4.dir) && exists(b4.cache), true, '其他工作区会话不受影响')
  assert.ok(registry.get('ws-b'))
  assert.equal(exists(path.join(fx.wsA, 'keep-me.txt')), true, '工作区实体文件夹必须保留')
  assert.equal(exists(path.join(fx.dshHome, 'attachments', 'v1', 'shared.bin')), true, '共享附件库必须保留')
  assert.equal(emitted.length, 4)
  assert.ok(emitted.every(e => e[0] === 'api-session/removed'))
  const audit = await readAudit(fx.dshHome)
  assert.equal(audit.at(-1).action, 'delete-workspace')
  assert.equal(audit.at(-1).ok, true)
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B：注册表移除失败时中止，后续文件删除不执行', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const a2 = await fx.addSession(IDS.s2, fx.wsA)
  const registry = makeRegistry({
    workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1, IDS.s2] }],
    archived: [IDS.s2],
  })
  registry.flags.failDelete = true
  const { ctx, emitted } = makeCtx({ registry, snapshots: fx.snapshots })

  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-a', dshHome: fx.dshHome, ...fast })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'registry-failed')
  assert.ok(registry.get('ws-a'), '注册项仍在')
  assert.deepEqual([...registry.archivedSessionIds], [IDS.s2])
  assert.equal(exists(a1.dir) && exists(a1.cache) && exists(a2.dir) && exists(a2.cache), true)
  assert.deepEqual(emitted, [])
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B：工作区内有无法停止的活动会话时整体中止（不删注册表、不删文件）', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const a2 = await fx.addSession(IDS.s2, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1, IDS.s2] }] })
  const activity = { [IDS.s2]: [{ kind: 'job', items: [{ id: 'job-1' }] }] }
  const { ctx, emitted } = makeCtx({ registry, snapshots: fx.snapshots, activity, stopBehavior: 'ignore' })

  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-a', dshHome: fx.dshHome, ...fast })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'stop-failed')
  assert.equal(result.details.sessionId, IDS.s2)
  assert.ok(registry.get('ws-a'))
  assert.equal(registry.calls.some(c => c[0] === 'delete'), false, '停止失败时不得调用注册表删除')
  assert.equal(exists(a1.dir) && exists(a2.dir), true)
  assert.deepEqual(emitted, [])
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B：部分会话文件移入暂存区失败时汇总 partial，不报整体成功且可重试清理', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const a2 = await fx.addSession(IDS.s2, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1, IDS.s2] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
  const busy = Object.assign(new Error('EBUSY: locked'), { code: 'EBUSY', path: a2.dir })
  let failOnce = true
  const io = {
    move: async (source, target) => {
      if (source === a2.dir && failOnce) { failOnce = false; throw busy }
      return rename(source, target)
    },
    exists: existsSync,
  }

  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-a', dshHome: fx.dshHome, io, ...fast })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'partial')
  assert.equal(result.registryRemoved, true)
  assert.equal(result.failures.length, 1)
  assert.equal(result.failures[0].sessionId, IDS.s2)
  assert.equal(result.failures[0].code, 'trash-failed')
  assert.equal(exists(a1.dir), false)
  assert.equal(exists(a2.dir), true, '失败项保留以便重试')
  assert.equal(result.projDirRemoved, false, '仍有残留时不得移除工作区目录')

  // 解除占用后重试：残留应完全清理（幂等）
  const retry = await deleteWorkspace(ctx, { workspaceId: 'ws-a', dshHome: fx.dshHome, io, ...fast })
  assert.equal(retry.ok, true)
  assert.equal(exists(a2.dir) && exists(a2.cache), false)
  assert.equal(exists(path.join(fx.dshHome, 'sessions', projectKey(fx.wsA))), false)
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B：拒绝在当前会话所属工作区内执行（命令行保护）', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })

  const result = await deleteWorkspace(ctx, {
    workspaceId: 'ws-a', callerSessionId: IDS.s1, allowCallerInWorkspace: false, dshHome: fx.dshHome, ...fast,
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'refused-self-workspace')
  assert.ok(registry.get('ws-a'))
  assert.equal(exists(a1.dir), true)
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B：目标工作区不存在时幂等返回 already-gone', async () => {
  const fx = await makeFixture()
  const registry = makeRegistry({ workspaces: [] })
  const { ctx } = makeCtx({ registry, snapshots: [] })
  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-none', dshHome: fx.dshHome, ...fast })
  assert.equal(result.ok, true)
  assert.equal(result.code, 'already-gone')
  await rm(fx.base, { recursive: true, force: true })
})

test('inspectSession / inspectWorkspace 返回确认框需要的只读信息', async () => {
  const fx = await makeFixture()
  await fx.addSession(IDS.s1, fx.wsA, { size: 300 })
  await fx.addSession(IDS.s2, fx.wsA, { size: 120 })
  await fx.addSession(IDS.s3, fx.wsA, { origin: 'subagent', parentSession: IDS.s1, size: 40 })
  const registry = makeRegistry({
    workspaces: [{ id: 'ws-a', title: '工作区A', path: fx.wsA, sessionIds: [IDS.s1, IDS.s2] }],
    archived: [IDS.s2],
    pinned: [],
  })
  const activity = { [IDS.s1]: [{ kind: 'turn', items: [{ id: IDS.s1 }] }] }
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots, activity })

  const sInfo = await inspectSession(ctx, IDS.s1, { dshHome: fx.dshHome })
  assert.equal(sInfo.ok, true)
  assert.equal(sInfo.exists, true)
  assert.equal(sInfo.workspaceId, 'ws-a')
  assert.equal(sInfo.logBytes, 300)
  assert.equal(sInfo.subagentCount, 1)
  assert.equal(sInfo.activityBusy, true)
  assert.equal(sInfo.archived, false)

  const { io: recycleIo } = fakeRecycle()
  const wInfo = await inspectWorkspace(ctx, 'ws-a', { dshHome: fx.dshHome, io: recycleIo })
  assert.equal(wInfo.ok, true)
  assert.equal(wInfo.exists, true)
  assert.equal(wInfo.sessionCount, 3, '包含磁盘上同工作区目录下的子代理会话')
  assert.equal(wInfo.archivedCount, 1)
  assert.equal(wInfo.activeCount, 1)
  assert.equal(wInfo.logBytes, 460)
  assert.equal(wInfo.path, fx.wsA)

  const missing = await inspectWorkspace(ctx, 'ws-none', { dshHome: fx.dshHome })
  assert.equal(missing.ok, true)
  assert.equal(missing.exists, false)
  await rm(fx.base, { recursive: true, force: true })
})

test('文件夹守卫：拒绝根目录 / 用户主目录 / DSH_HOME / 符号链接，允许普通工作区文件夹', async () => {
  const fx = await makeFixture()
  const root = path.parse(fx.wsA).root
  assert.equal(checkFolderDeletionGuard(root, fx.dshHome).ok, false)
  assert.match(checkFolderDeletionGuard(root, fx.dshHome).reason, /根目录/)

  const home = os.homedir()
  assert.equal(checkFolderDeletionGuard(home, fx.dshHome).ok, false)
  assert.equal(checkFolderDeletionGuard(path.dirname(home), path.join(home, 'x', '.dsh')).ok, false, '用户主目录的上级目录同样拒绝')

  assert.equal(checkFolderDeletionGuard(fx.dshHome, fx.dshHome).ok, false)
  assert.equal(checkFolderDeletionGuard(path.join(fx.dshHome, 'sessions'), fx.dshHome).ok, false, 'DSH_HOME 内部拒绝')
  assert.equal(checkFolderDeletionGuard(fx.base, fx.dshHome).ok, false, '包含 DSH_HOME 的上级目录拒绝')

  const link = path.join(fx.base, 'ws-link')
  await symlink(fx.base, link, process.platform === 'win32' ? 'junction' : 'dir')
  const linkGuard = checkFolderDeletionGuard(link, fx.dshHome)
  assert.equal(linkGuard.ok, false, '符号链接/目录联接必须拒绝')
  assert.match(linkGuard.reason, /符号链接|目录联接/)

  const okGuard = checkFolderDeletionGuard(fx.wsA, fx.dshHome)
  assert.equal(okGuard.ok, true)
  assert.equal(okGuard.exists, true)

  const goneGuard = checkFolderDeletionGuard(path.join(fx.base, 'not-exist'), fx.dshHome)
  assert.equal(goneGuard.ok, true)
  assert.equal(goneGuard.exists, false)

  assert.equal(checkFolderDeletionGuard('relative/path', fx.dshHome).ok, false)
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B（可选）：显式 deleteFolder 时把工作区文件夹移入系统回收站（同盘移走，可还原）', async () => {
  const fx = await makeFixture()
  await mkdir(path.join(fx.wsA, 'src', 'nested'), { recursive: true })
  await writeFile(path.join(fx.wsA, 'src', 'nested', 'app.js'), 'console.log(1)')
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const b4 = await fx.addSession(IDS.s4, fx.wsB)
  const registry = makeRegistry({
    workspaces: [
      { id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] },
      { id: 'ws-b', title: 'B', path: fx.wsB, sessionIds: [IDS.s4] },
    ],
  })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
  const { io: recycleIo, calls: recycled } = fakeRecycle()

  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-a', deleteFolder: true, dshHome: fx.dshHome, io: recycleIo, ...fast })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.deleteFolder, true)
  assert.equal(result.folderDeleted, true)
  assert.equal(result.folderRecycled, true)
  assert.equal(result.folderPath, fx.wsA)
  assert.deepEqual(recycled, [fx.wsA], '文件夹必须交给系统回收站处理，而不是直接永久删除')
  assert.equal(exists(fx.wsA), false, '工作区文件夹应从原位置移走（进入回收站）')
  assert.equal(exists(a1.dir) && exists(a1.cache), false, '会话日志与缓存已移入插件暂存区')
  assert.ok(result.trash && result.trash.entryId, '会话数据进入插件暂存区')
  assert.equal(exists(b4.dir), true, '其他工作区不受影响')
  assert.equal(exists(fx.wsB), true, '其他工作区文件夹不受影响')
  assert.equal(exists(path.join(fx.dshHome, 'attachments', 'v1', 'shared.bin')), true, '共享附件库不受影响')
  const audit = await readAudit(fx.dshHome)
  assert.equal(audit.at(-1).deleteFolder, true)
  assert.equal(audit.at(-1).folderDeleted, true)
  assert.equal(audit.at(-1).folderRecycled, true)
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B：文件夹守卫拒绝时整体中止，不删注册表也不删会话', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.base, sessionIds: [IDS.s1] }] })
  const { ctx, emitted } = makeCtx({ registry, snapshots: fx.snapshots })
  const { io: recycleIo, calls: recycled } = fakeRecycle()

  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-a', deleteFolder: true, dshHome: fx.dshHome, io: recycleIo, ...fast })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'folder-refused')
  assert.match(result.message, /无法删除工作区文件夹/)
  assert.ok(registry.get('ws-a'), '注册表不得被移除')
  assert.equal(registry.calls.some(c => c[0] === 'delete'), false)
  assert.equal(exists(a1.dir) && exists(a1.cache), true)
  assert.equal(exists(fx.base), true)
  assert.deepEqual(recycled, [], '守卫拒绝后不得调用回收站')
  assert.deepEqual(emitted, [])
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B：系统回收站不可用（被关闭 / 非 Windows）时整体中止', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx, emitted } = makeCtx({ registry, snapshots: fx.snapshots })
  const { io: recycleIo, calls: recycled } = fakeRecycle({
    recycleInfo: async () => ({ supported: true, available: false, maxBytes: 0, reason: '该磁盘的回收站已关闭（删除即永久删除）' }),
  })

  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-a', deleteFolder: true, dshHome: fx.dshHome, io: recycleIo, ...fast })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'folder-recycle-unavailable')
  assert.match(result.message, /回收站已关闭/)
  assert.ok(registry.get('ws-a'))
  assert.equal(registry.calls.some(c => c[0] === 'delete'), false, '回收站不可用时不得移除注册表')
  assert.equal(exists(a1.dir) && exists(a1.cache), true)
  assert.equal(exists(fx.wsA), true)
  assert.deepEqual(recycled, [])
  assert.deepEqual(emitted, [])
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B：文件夹超过回收站容量上限时整体中止（不误删为永久删除）', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx, emitted } = makeCtx({ registry, snapshots: fx.snapshots })
  const { io: recycleIo, calls: recycled } = fakeRecycle({
    recycleInfo: async () => ({ supported: true, available: true, maxBytes: 10, reason: null }), // 10 字节上限，文件夹必然超出
  })

  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-a', deleteFolder: true, dshHome: fx.dshHome, io: recycleIo, ...fast })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'folder-too-large-for-bin')
  assert.match(result.message, /超过该磁盘回收站上限/)
  assert.equal(result.details.maxBytes, 10)
  assert.ok(registry.get('ws-a'))
  assert.equal(registry.calls.some(c => c[0] === 'delete'), false)
  assert.equal(exists(a1.dir) && exists(fx.wsA), true)
  assert.deepEqual(recycled, [])
  assert.deepEqual(emitted, [])
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B：回收站剩余容量不足时整体中止（避免被系统静默永久删除）', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx, emitted } = makeCtx({ registry, snapshots: fx.snapshots })
  const cap = 500 * 1024 * 1024
  const { io: recycleIo, calls: recycled } = fakeRecycle({
    recycleInfo: async () => ({ supported: true, available: true, maxBytes: cap, usedBytes: cap - 5, freeBytes: 5, reason: null }),
  })

  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-a', deleteFolder: true, dshHome: fx.dshHome, io: recycleIo, ...fast })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'folder-too-large-for-bin')
  assert.match(result.message, /回收站剩余容量不足/)
  assert.match(result.message, /请清空回收站后重试/)
  assert.equal(result.details.freeBytes, 5)
  assert.ok(registry.get('ws-a'))
  assert.equal(registry.calls.some(c => c[0] === 'delete'), false)
  assert.equal(exists(a1.dir) && exists(fx.wsA), true)
  assert.deepEqual(recycled, [])
  assert.deepEqual(emitted, [])
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B：移入回收站失败时汇总 partial，台账保留并可在重试时补做', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
  let failOnce = true
  const { io: recycleIo, calls: recycled } = fakeRecycle({
    recycle: async (dir) => {
      if (failOnce) { failOnce = false; return { ok: false, message: '移入回收站失败：回收站调用失败' } }
      recycled.push(dir)
      await rm(dir, { recursive: true, force: true })
      return { ok: true }
    },
  })

  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-a', deleteFolder: true, dshHome: fx.dshHome, io: recycleIo, ...fast })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'partial')
  assert.equal(result.deleteFolder, true)
  assert.equal(result.folderDeleted, false)
  assert.equal(result.folderRecycled, false)
  assert.equal(result.registryRemoved, true)
  assert.ok(result.failures.some(f => f.scope === 'folder' && f.code === 'recycle-failed'))
  assert.equal(exists(fx.wsA), true, '失败后文件夹保留')
  assert.equal(exists(a1.dir), false, '会话数据已移入暂存区')
  const pending = JSON.parse(await readFile(path.join(fx.dshHome, 'purge-delete-pending.json'), 'utf8'))
  assert.equal(pending.entries['ws-a'].deleteFolder, true, '台账需记住 deleteFolder 以便重试')

  // 重试时无需再次传 deleteFolder：从台账恢复并把文件夹移入回收站
  const retry = await deleteWorkspace(ctx, { workspaceId: 'ws-a', dshHome: fx.dshHome, io: recycleIo, ...fast })
  assert.equal(retry.ok, true, JSON.stringify(retry))
  assert.equal(retry.deleteFolder, true)
  assert.equal(retry.folderDeleted, true)
  assert.equal(retry.folderRecycled, true)
  assert.deepEqual(recycled, [fx.wsA])
  assert.equal(exists(fx.wsA), false)
  const ledger = JSON.parse(await readFile(path.join(fx.dshHome, 'purge-delete-pending.json'), 'utf8'))
  assert.equal(ledger.entries['ws-a'], undefined, '成功后清除台账')
  await rm(fx.base, { recursive: true, force: true })
})

test('范围B：工作区文件夹删除后原位置已不存在则视为已处理（幂等）', async () => {
  const fx = await makeFixture()
  await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
  await rm(fx.wsA, { recursive: true, force: true })
  const { io: recycleIo, calls: recycled } = fakeRecycle()

  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-a', deleteFolder: true, dshHome: fx.dshHome, io: recycleIo, ...fast })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.folderAlreadyAbsent, true)
  assert.equal(result.folderDeleted, true)
  assert.equal(result.folderRecycled, false)
  assert.deepEqual(recycled, [], '文件夹已不存在时不再调用回收站')
  await rm(fx.base, { recursive: true, force: true })
})

test('暂存区：列表、恢复、冲突保护与过期清理', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA, { size: 128 })
  const a2 = await fx.addSession(IDS.s2, fx.wsA, { size: 64 })
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1, IDS.s2] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })

  // 删除 s1 → 进入暂存区
  const first = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
  assert.equal(first.ok, true)
  assert.ok(first.trash && first.trash.entryId)
  assert.equal(exists(a1.dir) && exists(a1.cache), false)

  const listed = await listTrash(fx.dshHome)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].entryId, first.trash.entryId)
  assert.equal(listed[0].kind, 'session')
  assert.equal(listed[0].itemCount, 2)
  assert.ok(listed[0].items.some(i => i.kind === 'session-dir' && i.originalPath === a1.dir))
  assert.ok(listed[0].items.some(i => i.kind === 'cache-file' && i.originalPath === a1.cache))

  // 恢复 → 文件回到原路径，暂存条目消失
  const restored = await restoreTrashEntry(ctx, fx.dshHome, first.trash.entryId)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(restored.restored.length, 2)
  assert.equal(exists(a1.dir), true)
  assert.ok(exists(path.join(a1.dir, 'session.v4.jsonl.zstd')), true)
  assert.equal(exists(a1.cache), true)
  assert.equal((await listTrash(fx.dshHome)).length, 0, '恢复完后暂存条目清空')
  const again = await restoreTrashEntry(ctx, fx.dshHome, first.trash.entryId)
  assert.equal(again.ok, false)
  assert.equal(again.code, 'not-found')

  // 原路径已存在同名 → 冲突保护，不覆盖，条目保留
  const second = await deleteSession(ctx, { sessionId: IDS.s2, dshHome: fx.dshHome, ...fast })
  assert.equal(second.ok, true)
  await mkdir(a2.dir, { recursive: true })
  const conflict = await restoreTrashEntry(ctx, fx.dshHome, second.trash.entryId)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.failed[0].code, 'restore-conflict')
  assert.equal(conflict.remaining, 1)
  assert.equal((await listTrash(fx.dshHome)).length, 1, '冲突条目保留在暂存区')

  // 恢复最近一次删除（restoreLatestTrash）：先清掉冲突，再删 s2 产生新条目
  await rm(a2.dir, { recursive: true, force: true })
  const latest = await restoreLatestTrash(ctx, fx.dshHome, 'last')
  assert.equal(latest.ok, true, JSON.stringify(latest))
  assert.equal(exists(a2.dir), true)
  assert.equal(exists(a2.cache), true)

  // 过期清理：超过 7 天的条目被清除
  const third = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
  assert.equal(third.ok, true)
  assert.equal((await listTrash(fx.dshHome)).length, 1)
  const removed = await purgeExpiredTrash(fx.dshHome, Date.now() + 8 * 24 * 60 * 60 * 1000)
  assert.deepEqual(removed, [third.trash.entryId])
  assert.equal((await listTrash(fx.dshHome)).length, 0)
  assert.equal(exists(path.join(fx.dshHome, TRASH_DIR, third.trash.entryId)), false)
  await rm(fx.base, { recursive: true, force: true })
})

test('inspectWorkspace 返回工作区文件夹的守卫信息、大小与回收站可用性', async () => {
  const fx = await makeFixture()
  await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({
    workspaces: [
      { id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] },
      { id: 'ws-bad', title: 'Bad', path: fx.base, sessionIds: [] },
    ],
  })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
  const { io: recycleIo } = fakeRecycle()
  const okInfo = await inspectWorkspace(ctx, 'ws-a', { dshHome: fx.dshHome, io: recycleIo })
  assert.equal(okInfo.folder.guardOk, true)
  assert.equal(okInfo.folder.exists, true)
  assert.equal(okInfo.folder.path, fx.wsA)
  assert.equal(okInfo.folder.fileCount, 1, '工作区文件夹内 keep-me.txt')
  assert.ok(okInfo.folder.sizeBytes > 0)
  assert.equal(okInfo.folder.truncated, false)
  assert.equal(okInfo.folder.recycleSupported, true)
  assert.equal(okInfo.folder.recycleAvailable, true)
  assert.equal(okInfo.folder.recycleTooLarge, false)
  assert.equal(okInfo.folder.recycleMaxBytes, 500 * 1024 * 1024)

  const badInfo = await inspectWorkspace(ctx, 'ws-bad', { dshHome: fx.dshHome, io: recycleIo })
  assert.equal(badInfo.folder.guardOk, false)
  assert.match(badInfo.folder.guardReason, /\$DSH_HOME/)
  assert.equal(badInfo.folder.recycleAvailable, false)

  const { io: smallBinIo } = fakeRecycle({
    recycleInfo: async () => ({ supported: true, available: true, maxBytes: 5, reason: null }),
  })
  const tooLarge = await inspectWorkspace(ctx, 'ws-a', { dshHome: fx.dshHome, io: smallBinIo })
  assert.equal(tooLarge.folder.recycleTooLarge, true)
  assert.match(tooLarge.folder.recycleReason, /超过该磁盘回收站上限/)

  const cap = 500 * 1024 * 1024
  const { io: fullBinIo } = fakeRecycle({
    recycleInfo: async () => ({ supported: true, available: true, maxBytes: cap, usedBytes: cap - 5, freeBytes: 5, reason: null }),
  })
  const fullBin = await inspectWorkspace(ctx, 'ws-a', { dshHome: fx.dshHome, io: fullBinIo })
  assert.equal(fullBin.folder.recycleTooLarge, true)
  assert.equal(fullBin.folder.recycleFreeBytes, 5)
  assert.match(fullBin.folder.recycleReason, /超过回收站当前可用容量/)
  await rm(fx.base, { recursive: true, force: true })
})

test('自定义暂存区：默认位置、路径校验、配置文件生效、删除/恢复都走自定义目录', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })

  // 默认：<DSH_HOME>/purge-delete-trash
  const cfg0 = await getTrashConfig(fx.dshHome)
  assert.equal(cfg0.trashDir, path.resolve(path.join(fx.dshHome, TRASH_DIR)))
  assert.equal(cfg0.configured, false)
  assert.equal(await resolveTrashDir(fx.dshHome), cfg0.defaultDir)

  // 校验：相对路径 / 盘符根 / DSH 会话目录内部 均拒绝
  assert.equal(checkTrashDirGuard('relative\\trash', fx.dshHome).ok, false)
  assert.equal(checkTrashDirGuard(path.parse(fx.base).root, fx.dshHome).ok, false)
  assert.equal(checkTrashDirGuard(path.join(fx.dshHome, 'sessions', 'x'), fx.dshHome).ok, false)
  assert.equal(checkTrashDirGuard(path.join(fx.dshHome, 'storages', 'x'), fx.dshHome).ok, false)
  const badSet = await setTrashDir(fx.dshHome, 'relative\\trash')
  assert.equal(badSet.ok, false)
  assert.equal(badSet.code, 'bad-request')

  // 自定义位置：写配置文件并生效
  const custom = path.join(fx.base, 'custom-trash')
  const set = await setTrashDir(fx.dshHome, custom)
  assert.equal(set.ok, true, JSON.stringify(set))
  assert.equal(set.trashDir, path.resolve(custom))
  const saved = JSON.parse(await readFile(path.join(fx.dshHome, CONFIG_FILE), 'utf8'))
  assert.equal(saved.trashDir, path.resolve(custom))
  const cfg1 = await getTrashConfig(fx.dshHome)
  assert.equal(cfg1.trashDir, path.resolve(custom))
  assert.equal(cfg1.configured, true)

  // 删除会话 → 数据进入自定义暂存区，默认位置不产生目录
  const del = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
  assert.equal(del.ok, true, JSON.stringify(del))
  assert.equal(del.trash.dir, path.resolve(custom))
  assert.equal(exists(path.join(fx.dshHome, TRASH_DIR)), false, '默认暂存区位置不应再被使用')
  const entryFiles = await readdir(path.join(custom, del.trash.entryId))
  assert.ok(entryFiles.includes('meta.json'))
  assert.equal(entryFiles.filter(n => n.startsWith('log-')).length, 1)
  assert.equal(entryFiles.filter(n => n.startsWith('cache-')).length, 1)
  assert.equal((await listTrash(fx.dshHome)).length, 1)

  // 恢复 → 从自定义暂存区回到原路径
  const restored = await restoreTrashEntry(ctx, fx.dshHome, del.trash.entryId)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(exists(a1.dir), true)
  assert.equal(exists(a1.cache), true)
  assert.equal((await listTrash(fx.dshHome)).length, 0)

  // 环境变量优先于配置文件
  const envDir = path.join(fx.base, 'env-trash')
  process.env[TRASH_DIR_ENV] = envDir
  try {
    assert.equal(await resolveTrashDir(fx.dshHome), path.resolve(envDir))
    assert.equal((await getTrashConfig(fx.dshHome)).envOverride, true)
  } finally {
    delete process.env[TRASH_DIR_ENV]
  }

  // 恢复默认：清除配置项，回到默认位置
  const reset = await setTrashDir(fx.dshHome, 'default')
  assert.equal(reset.ok, true)
  assert.equal(reset.trashDir, path.resolve(path.join(fx.dshHome, TRASH_DIR)))
  const saved2 = JSON.parse(await readFile(path.join(fx.dshHome, CONFIG_FILE), 'utf8'))
  assert.equal(saved2.trashDir, undefined)
  assert.equal((await getTrashConfig(fx.dshHome)).configured, false)
  await rm(fx.base, { recursive: true, force: true })
})

test('自定义暂存区：修改位置时自动迁移旧暂存条目（含恢复仍可用）', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA)
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })

  const del = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
  assert.equal(del.ok, true)
  const oldRoot = path.join(fx.dshHome, TRASH_DIR)
  assert.equal(exists(path.join(oldRoot, del.trash.entryId)), true)

  const custom = path.join(fx.base, 'moved-trash')
  const set = await setTrashDir(fx.dshHome, custom)
  assert.equal(set.ok, true, JSON.stringify(set))
  assert.equal(set.migrated, 1)
  assert.deepEqual(set.migrateFailed, [])
  assert.equal(exists(path.join(oldRoot, del.trash.entryId)), false, '旧位置条目已迁走')
  assert.equal(exists(path.join(custom, del.trash.entryId, 'meta.json')), true, '新位置包含该条目')
  const listed = await listTrash(fx.dshHome)
  assert.equal(listed.length, 1)
  assert.equal(listed[0].entryId, del.trash.entryId)

  // 迁移后的条目仍可恢复，文件回到 DSH_HOME 原路径（跨盘时复制后删除）
  const restored = await restoreTrashEntry(ctx, fx.dshHome, del.trash.entryId)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(exists(a1.dir), true)
  assert.equal(exists(path.join(a1.dir, 'session.v4.jsonl.zstd')), true)
  assert.equal(exists(path.join(custom, del.trash.entryId)), false, '恢复后清空条目目录')
  await rm(fx.base, { recursive: true, force: true })
})

test('跨盘自定义暂存区：C 盘 DSH_HOME → D 盘暂存区可移入并恢复（若本机有 D 盘）', async (t) => {
  if (process.platform !== 'win32' || !existsSync('D:\\')) { t.skip('本机无 D 盘，跳过跨盘实测'); return }
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA, { size: 64 })
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
  const dBase = await mkdtemp('D:\\dsh-delete\\tmp-crossdrive-')
  try {
    const dTrash = path.join(dBase, 'trash')
    const set = await setTrashDir(fx.dshHome, dTrash)
    assert.equal(set.ok, true, JSON.stringify(set))
    const del = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
    assert.equal(del.ok, true, JSON.stringify(del))
    assert.equal(exists(a1.dir), false, '原 C 盘会话目录已移走')
    assert.equal(exists(a1.cache), false, '原 C 盘投影缓存已移走')
    assert.equal(exists(path.join(dTrash, del.trash.entryId, 'meta.json')), true, '条目位于 D 盘暂存区')
    assert.equal((await readdir(path.join(dTrash, del.trash.entryId))).filter(n => n.startsWith('log-')).length, 1)

    const restored = await restoreTrashEntry(ctx, fx.dshHome, del.trash.entryId)
    assert.equal(restored.ok, true, JSON.stringify(restored))
    assert.equal(exists(path.join(a1.dir, 'session.v4.jsonl.zstd')), true, '日志内容已恢复到 C 盘原路径')
    assert.equal(await readFile(path.join(a1.dir, 'session.v4.jsonl.zstd'), 'utf8'), 'x'.repeat(64))
    assert.equal(exists(a1.cache), true)
    assert.equal(exists(path.join(dTrash, del.trash.entryId)), false)
  } finally {
    await rm(dBase, { recursive: true, force: true })
    await rm(fx.base, { recursive: true, force: true })
  }
})

test('DSH 0.4 兼容：Workspace 通过 defaultEnvironmentId / environments.mainDirectory 解析路径', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA, { size: 256 })
  const registry = makeRegistry04({ workspaces: [{ id: 'ws-04', title: '工作区 0.4', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
  const entity = registry.get('ws-04')
  assert.equal('path' in entity, false, 'DSH 0.4 Workspace 实体不再直接带 path')
  assert.equal(getWorkspacePath(registry, entity), fx.wsA)

  const { io } = fakeRecycle()
  const info = await inspectWorkspace(ctx, 'ws-04', { dshHome: fx.dshHome, io })
  assert.equal(info.ok, true, JSON.stringify(info))
  assert.equal(info.path, fx.wsA)
  assert.equal(info.sessionCount, 1)

  const result = await deleteWorkspace(ctx, { workspaceId: 'ws-04', dshHome: fx.dshHome, ...fast })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.registryRemoved, true)
  assert.equal(registry.get('ws-04'), undefined)
  assert.equal(exists(a1.dir), false)
  assert.equal(exists(a1.cache), false)
  await rm(fx.base, { recursive: true, force: true })
})

test('恢复会话后自动重新挂接并通过 api-session/added 通知前端（免重启立即可见）', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA, { size: 64 })
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: '工作区A', path: fx.wsA, sessionIds: [IDS.s1] }] })
  const ws = registry.get('ws-a')
  ws.attachSession = async function (id) { if (!this.sessionIds.includes(id)) this.sessionIds.push(id) }
  const host = makeCtx({ registry, snapshots: fx.snapshots })
  const origGet = host.ctx.get.bind(host.ctx)
  host.ctx.get = (name) => name === 'sessionController'
    ? { list: async () => ({ items: [{ sessionId: IDS.s1, agentAvailable: false, updatedAt: Date.now(), running: false, blank: false }] }) }
    : origGet(name)

  const del = await deleteSession(host.ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
  assert.equal(del.ok, true, JSON.stringify(del))
  assert.equal(exists(a1.dir), false)
  assert.equal(registry.get('ws-a').sessionIds.includes(IDS.s1), false)

  const restored = await restoreTrashEntry(host.ctx, fx.dshHome, del.trash.entryId)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(exists(a1.dir), true)
  assert.equal(registry.get('ws-a').sessionIds.includes(IDS.s1), true, '会话应自动挂回原工作区')
  assert.ok(restored.reattached.includes(IDS.s1))
  assert.ok(restored.announced.includes(IDS.s1), '应通过 sessionController 摘要通知前端')
  assert.ok(host.emitted.some(e => e[0] === 'api-session/added' && e[1] && e[1].sessionId === IDS.s1))
  assert.match(restored.message, /会话已重新出现在列表中/)
  await rm(fx.base, { recursive: true, force: true })
})

test('恢复工作区后通过 registry.create 重建工作区并挂回全部会话', async () => {
  const fx = await makeFixture()
  await fx.addSession(IDS.s1, fx.wsA, { size: 64 })
  await fx.addSession(IDS.s2, fx.wsA, { size: 64 })
  const registry = makeRegistry04({ workspaces: [{ id: 'ws-04', title: '工作区 0.4', path: fx.wsA, sessionIds: [IDS.s1, IDS.s2] }] })
  const host = makeCtx({ registry, snapshots: fx.snapshots })
  const origGet = host.ctx.get.bind(host.ctx)
  host.ctx.get = (name) => name === 'sessionController'
    ? { list: async () => ({ items: [
      { sessionId: IDS.s1, agentAvailable: false, updatedAt: Date.now(), running: false, blank: false },
      { sessionId: IDS.s2, agentAvailable: false, updatedAt: Date.now(), running: false, blank: false },
    ] }) }
    : origGet(name)

  const del = await deleteWorkspace(host.ctx, { workspaceId: 'ws-04', dshHome: fx.dshHome, ...fast })
  assert.equal(del.ok, true, JSON.stringify(del))
  const restored = await restoreTrashEntry(host.ctx, fx.dshHome, del.trash.entryId)
  assert.equal(restored.ok, true, JSON.stringify(restored))
  assert.equal(restored.workspaceRecreated, true)
  assert.deepEqual([...restored.reattached].sort(), [IDS.s1, IDS.s2].sort())
  assert.ok(registry.calls.some(c => c[0] === 'create' && c[1] === fx.wsA))
  assert.equal(registry.list().some(ws => ws.title === '工作区 0.4' && ws.sessionIds.length === 2), true)
  assert.equal(host.emitted.filter(e => e[0] === 'api-session/added').length, 2)
  assert.match(restored.message, /重建工作区/)
  await rm(fx.base, { recursive: true, force: true })
})

const DAY = 24 * 60 * 60 * 1000

test('P0-2 清理设置：保留天数、容量上限、启动自动清理与统计', async () => {
  const fx = await makeFixture()
  await fx.addSession(IDS.s1, fx.wsA, { size: 128 })
  await fx.addSession(IDS.s2, fx.wsA, { size: 128 })
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1, IDS.s2] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
  try {
    const cfg0 = await getTrashConfig(fx.dshHome)
    assert.equal(cfg0.retentionDays, 7)
    assert.equal(cfg0.maxBytes, 0)
    assert.equal(cfg0.autoCleanOnStartup, true)

    const bad = await updatePluginSettings(fx.dshHome, { retentionDays: 0 })
    assert.equal(bad.ok, false)
    assert.equal(bad.code, 'bad-request')

    const del1 = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
    assert.equal(del1.ok, true, JSON.stringify(del1))
    const upd = await updatePluginSettings(fx.dshHome, { retentionDays: 3, maxBytes: 0, autoCleanOnStartup: false })
    assert.equal(upd.ok, true, JSON.stringify(upd))
    assert.equal(upd.config.retentionDays, 3)
    assert.equal(upd.config.autoCleanOnStartup, false)
    assert.equal(upd.updatedEntries, 1, '已有暂存条目到期时间应随保留天数同步更新')
    let entries = await listTrash(fx.dshHome)
    assert.equal(entries[0].expiresAt - entries[0].time, 3 * DAY)

    const del2 = await deleteSession(ctx, { sessionId: IDS.s2, dshHome: fx.dshHome, ...fast })
    assert.equal(del2.ok, true, JSON.stringify(del2))
    entries = await listTrash(fx.dshHome)
    const newest = entries.find(e => e.entryId === del2.trash.entryId)
    assert.equal(newest.expiresAt - newest.time, 3 * DAY, '新删除的条目应使用配置的保留天数')

    const stats = await getTrashStats(fx.dshHome)
    assert.equal(stats.entryCount, 2)
    assert.ok(stats.currentBytes > 0)
    assert.equal(stats.freedBytes, 0)

    const quota = await enforceTrashQuota(fx.dshHome, 1)
    assert.equal(quota.ok, true)
    assert.equal(quota.evicted.length, 2, '容量上限为 1 字节时应从旧到新清完所有条目')
    assert.equal((await listTrash(fx.dshHome)).length, 0)
    const statsAfter = await getTrashStats(fx.dshHome)
    assert.equal(statsAfter.entryCount, 0)
    assert.equal(statsAfter.currentBytes, 0)
    assert.ok(statsAfter.freedBytes > 0)
    assert.equal(statsAfter.purgedEntries, 2)
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})

test('P0-1 清理中心一键体检与清理：过期暂存/空目录/无主缓存，不碰活动会话与工作区文件', async () => {
  const fx = await makeFixture()
  const a1 = await fx.addSession(IDS.s1, fx.wsA, { size: 128 })
  const a2 = await fx.addSession(IDS.s2, fx.wsA, { size: 128 })
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1, IDS.s2] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
  try {
    const del = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
    assert.equal(del.ok, true, JSON.stringify(del))
    const trashRoot = await resolveTrashDir(fx.dshHome)
    const metaPath = path.join(trashRoot, del.trash.entryId, 'meta.json')
    const meta = JSON.parse(await readFile(metaPath, 'utf8'))
    meta.expiresAt = Date.now() - 1000
    await writeFile(metaPath, JSON.stringify(meta, null, 2))

    const sessionsRoot = path.join(fx.dshHome, 'sessions')
    const emptySessionDir = path.join(sessionsRoot, projectKey(fx.wsA), 'empty-session-dir')
    const emptyProjectDir = path.join(sessionsRoot, '--empty-project--')
    await mkdir(emptySessionDir, { recursive: true })
    await mkdir(emptyProjectDir, { recursive: true })

    const cacheRoot = path.join(fx.dshHome, 'storages', 'session_projcache', 'sessions')
    const oldOrphan = path.join(cacheRoot, encodeSegment(IDS.orphan) + '.json')
    const freshOrphanId = 'session-88888888-8888-4888-8888-888888888888'
    const freshOrphan = path.join(cacheRoot, encodeSegment(freshOrphanId) + '.json')
    await writeFile(oldOrphan, '{"orphan":true}')
    await writeFile(freshOrphan, '{"fresh":true}')
    const oldTime = new Date(Date.now() - 2 * DAY)
    await utimes(oldOrphan, oldTime, oldTime)

    const scan = await scanCleanup(ctx, fx.dshHome)
    assert.equal(scan.ok, true)
    const byId = Object.fromEntries(scan.categories.map(c => [c.id, c]))
    assert.equal(byId['expired-trash'].count, 1)
    assert.ok(byId['expired-trash'].bytes > 0)
    assert.ok(byId['empty-dirs'].count >= 2)
    assert.equal(byId['orphan-caches'].count, 1, '只应命中超过 24 小时且无对应会话的缓存')
    assert.equal(byId['orphan-caches'].items[0].sessionId, IDS.orphan)
    assert.equal(byId['pending-workspaces'].safe, false, '未完成清理台账必须显式确认')
    assert.ok(scan.totalReclaimableBytes > 0)

    const report = await cleanupNow(ctx, fx.dshHome, { categories: ['expired-trash', 'empty-dirs', 'orphan-caches'] })
    assert.equal(report.ok, true, JSON.stringify(report))
    assert.equal(report.cleaned.expiredTrash, 1)
    assert.equal(report.cleaned.orphanCaches, 1)
    assert.ok(report.cleaned.emptyDirs >= 2)
    assert.ok(report.freedBytes > 0)
    assert.equal(report.failures.length, 0)
    assert.equal((await listTrash(fx.dshHome)).length, 0)
    assert.equal(exists(oldOrphan), false)
    assert.equal(exists(freshOrphan), true, '新近无主缓存不应被误删')
    assert.equal(exists(emptySessionDir), false)
    assert.equal(exists(emptyProjectDir), false)
    assert.equal(exists(a2.dir), true, '活动会话目录必须保留')
    assert.equal(exists(a2.cache), true)
    assert.equal(await readFile(path.join(fx.wsA, 'keep-me.txt'), 'utf8'), 'workspace file must survive')
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})

test('P0-3 恢复冲突处理（自动重命名/备份/跳过）与 SHA-256 完整性校验', async () => {
  {
    const fx = await makeFixture()
    const a1 = await fx.addSession(IDS.s1, fx.wsA, { size: 128 })
    const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
    const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
    try {
      const del = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
      assert.equal(del.ok, true, JSON.stringify(del))
      const entry = (await listTrash(fx.dshHome))[0]
      assert.equal(entry.items.length, 2)
      for (const item of entry.items) assert.match(item.sha256 || '', /^[0-9a-f]{64}$/, '移入暂存区时应记录 SHA-256 清单')

      await mkdir(a1.dir, { recursive: true })
      await writeFile(path.join(a1.dir, 'session.v4.jsonl.zstd'), 'LOCAL-LOG')
      await writeFile(a1.cache, 'LOCAL-CACHE')

      const fail = await restoreTrashEntry(ctx, fx.dshHome, entry.entryId)
      assert.equal(fail.ok, false)
      assert.equal(fail.code, 'restore-conflict')
      assert.equal(fail.conflicts.length, 2)
      assert.equal(fail.remaining, 2)
      assert.equal((await listTrash(fx.dshHome)).length, 1, '冲突失败后条目应保留在暂存区')

      const renamed = await restoreTrashEntry(ctx, fx.dshHome, entry.entryId, { onConflict: 'rename' })
      assert.equal(renamed.ok, true, JSON.stringify(renamed))
      assert.equal(renamed.restored.length, 2)
      assert.ok(renamed.restored.every(p => p.includes('.restored-')))
      assert.equal(await readFile(path.join(a1.dir, 'session.v4.jsonl.zstd'), 'utf8'), 'LOCAL-LOG', '原路径文件必须保持不动')
      assert.equal(await readFile(a1.cache, 'utf8'), 'LOCAL-CACHE')
      assert.equal((await listTrash(fx.dshHome)).length, 0)
      assert.match(renamed.message, /自动重命名/)
      assert.ok(renamed.verified >= 0)
    } finally {
      await rm(fx.base, { recursive: true, force: true })
    }
  }
  {
    const fx = await makeFixture()
    const a1 = await fx.addSession(IDS.s1, fx.wsA, { size: 128 })
    const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
    const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
    try {
      const del = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
      const entry = (await listTrash(fx.dshHome))[0]
      await mkdir(a1.dir, { recursive: true })
      await writeFile(path.join(a1.dir, 'session.v4.jsonl.zstd'), 'LOCAL-LOG')
      await writeFile(a1.cache, 'LOCAL-CACHE')
      const backedUp = await restoreTrashEntry(ctx, fx.dshHome, entry.entryId, { onConflict: 'backup' })
      assert.equal(backedUp.ok, true, JSON.stringify(backedUp))
      assert.ok(backedUp.backupDir && backedUp.backupDir.includes(RESTORE_BACKUP_DIR))
      assert.equal(backedUp.restored.length, 2)
      assert.ok(backedUp.restored.every(p => p.startsWith(backedUp.backupDir)))
      assert.equal(await readFile(path.join(a1.dir, 'session.v4.jsonl.zstd'), 'utf8'), 'LOCAL-LOG')
      assert.equal(await readFile(a1.cache, 'utf8'), 'LOCAL-CACHE')
      assert.match(backedUp.message, /备份目录/)
    } finally {
      await rm(fx.base, { recursive: true, force: true })
    }
  }
  {
    const fx = await makeFixture()
    const a1 = await fx.addSession(IDS.s1, fx.wsA, { size: 128 })
    const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
    const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
    try {
      const del = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
      const entry = (await listTrash(fx.dshHome))[0]
      await writeFile(a1.cache, 'LOCAL-CACHE')
      const skipped = await restoreTrashEntry(ctx, fx.dshHome, entry.entryId, { onConflict: 'skip' })
      assert.equal(skipped.ok, true, JSON.stringify(skipped))
      assert.equal(skipped.restored.length, 1)
      assert.equal(skipped.skipped.length, 1)
      assert.equal(skipped.remaining, 1)
      assert.equal(await readFile(a1.cache, 'utf8'), 'LOCAL-CACHE')
      assert.equal(exists(path.join(a1.dir, 'session.v4.jsonl.zstd')), true, '不冲突的日志项应正常恢复')
      assert.equal((await listTrash(fx.dshHome))[0].items.length, 1, '跳过的项目应留在暂存区')
      assert.match(skipped.message, /跳过/)
    } finally {
      await rm(fx.base, { recursive: true, force: true })
    }
  }
  {
    const fx = await makeFixture()
    await fx.addSession(IDS.s1, fx.wsA, { size: 128 })
    const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [IDS.s1] }] })
    const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
    try {
      const del = await deleteSession(ctx, { sessionId: IDS.s1, dshHome: fx.dshHome, ...fast })
      const root = await resolveTrashDir(fx.dshHome)
      const entryDir = path.join(root, del.trash.entryId)
      const storedLog = path.join(entryDir, 'log-0', 'session.v4.jsonl.zstd')
      await writeFile(storedLog, 'TAMPERED')
      const corrupt = await restoreTrashEntry(ctx, fx.dshHome, del.trash.entryId)
      assert.equal(corrupt.ok, false)
      assert.ok(corrupt.failed.some(f => f.code === 'restore-corrupt'), JSON.stringify(corrupt))
      assert.equal(exists(path.join(fx.dshHome, 'sessions', projectKey(fx.wsA), encodeSegment(IDS.s1))), false, '校验失败时不得把损坏数据移回原路径')
      assert.equal((await listTrash(fx.dshHome)).length, 1)
    } finally {
      await rm(fx.base, { recursive: true, force: true })
    }
  }
})

test('P0-4 Git 安全检查：inspectWorkspace 返回未提交/未跟踪/领先远端状态', async () => {
  const fx = await makeFixture()
  const registry = makeRegistry({ workspaces: [{ id: 'ws-a', title: 'A', path: fx.wsA, sessionIds: [] }] })
  const { ctx } = makeCtx({ registry, snapshots: fx.snapshots })
  try {
    const plain = await inspectWorkspace(ctx, 'ws-a', { dshHome: fx.dshHome })
    assert.equal(plain.ok, true)
    assert.equal(plain.git.isRepo, false, '普通目录不应被误判为 Git 仓库')
    await mkdir(path.join(fx.wsA, '.git'), { recursive: true })
    const withGit = await inspectWorkspace(ctx, 'ws-a', {
      dshHome: fx.dshHome,
      gitProbe: () => ({ isRepo: true, available: true, branch: 'main', dirty: true, changedCount: 3, modifiedCount: 2, untrackedCount: 1, ahead: 2, behind: 0 }),
    })
    assert.equal(withGit.ok, true)
    assert.equal(withGit.git.isRepo, true)
    assert.equal(withGit.git.dirty, true)
    assert.equal(withGit.git.changedCount, 3)
    assert.equal(withGit.git.untrackedCount, 1)
    assert.equal(withGit.git.ahead, 2)
    const failedProbe = await inspectGitState(fx.wsA, { gitProbe: () => { throw new Error('git not installed') } })
    assert.equal(failedProbe.isRepo, true)
    assert.equal(failedProbe.available, false)
    assert.match(failedProbe.reason, /git not installed/)
  } finally {
    await rm(fx.base, { recursive: true, force: true })
  }
})