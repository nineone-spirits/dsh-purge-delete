/**
 * dsh-purge-delete · 宿主删除核心（仅依赖 Node 内置模块与 DSH 宿主公开的 Cordis 服务/事件）
 *
 * 两种严格隔离的删除范围：
 *   A. deleteSession   —— 仅当前会话：停止活动 → 日志目录与投影缓存移入插件暂存区（保留 7 天，可恢复）→ 移除注册表中的会话记录
 *   B. deleteWorkspace —— 整个工作区：停止全部活动会话 → 经宿主注册表移除工作区 → 会话数据移入插件暂存区（7 天可恢复）；
 *                          可选 deleteFolder：工作区实体文件夹走 Windows 系统回收站（可在回收站还原，不直接永久删除）
 *
 * 安全底线：
 *   - 任何会话数据路径必须位于 <DSH_HOME>/sessions 或 <DSH_HOME>/storages/session_projcache/sessions 之下；
 *   - 工作区文件夹删除受硬性守卫保护（拒绝根目录、用户主目录、$DSH_HOME、符号链接等），且先校验回收站可用与容量；
 *   - 工作区移除只调用宿主 workspaceRegistry 公开接口，不直接改写 workspace.json；
 *   - 每次操作写一行审计日志（不含会话正文）。
 */

import { existsSync as nodeExistsSync, realpathSync, lstatSync } from 'node:fs'
import { lstat, readdir, rm, appendFile, readFile as fspReadFile, writeFile as fspWriteFile, rename, cp, mkdir, stat } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'

export const PLUGIN_ID = 'dsh-purge-delete'
export const AUDIT_FILE = 'purge-delete.log'
export const PENDING_FILE = 'purge-delete-pending.json'
export const TRASH_DIR = 'purge-delete-trash'
export const TRASH_RETENTION_DAYS = 7
const RECYCLE_CACHE_TTL_MS = 60_000
const execFileAsync = promisify(execFile)

const SAFE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._~-]{0,127}$/
const SAFE_SEGMENT_RE = /^[A-Za-z0-9~._-]{1,255}$/

/** 宿主侧统一的结构化错误；code 稳定，message 面向用户。 */
export class PurgeError extends Error {
  /**
   * @param {string} code 稳定错误码。
   * @param {string} message 用户可见说明。
   * @param {Record<string, unknown>} [details] 附加信息（路径、失败项等）。
   */
  constructor(code, message, details) {
    super(message)
    this.name = 'PurgeError'
    this.code = code
    this.details = details ?? null
  }
}

/** 把任意异常归一为 PurgeError。 */
export function toPurgeError(error) {
  if (error instanceof PurgeError) return error
  const code = error && typeof error === 'object' && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]*$/.test(error.code)
    ? error.code
    : 'internal'
  const message = error instanceof Error ? error.message : String(error)
  return new PurgeError(code === 'internal' ? 'internal' : 'fs-error', `文件系统操作失败（${code}）：${message}`, {
    fsCode: code,
    path: error && typeof error === 'object' && typeof error.path === 'string' ? error.path : undefined,
  })
}

/** 校验会话 / 工作区 ID：只允许单段安全字符，拒绝路径分隔符与 `..`。 */
export function isSafeId(id) {
  return typeof id === 'string' && SAFE_ID_RE.test(id) && id !== '.' && id !== '..' && !id.includes('..')
}

/**
 * 将任意字符串编码为单段安全路径名（与 @deepseek-ai/dsh-session-persistence-jsonl 的 encodeSegment 一致）。
 * @param {string} raw 原始片段。
 * @returns {string} 编码后的单个路径段。
 */
export function encodeSegment(raw) {
  if (typeof raw !== 'string' || raw.length === 0) throw new PurgeError('bad-request', '路径片段为空')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

/** 解码 encodeSegment 产出的路径段（用于从工作区会话目录反推会话 ID）。 */
export function decodeSegment(segment) {
  return String(segment).replace(/~([0-9A-Fa-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
}

/**
 * 工作区路径 → sessions 下的项目目录键（与 @deepseek-ai/dsh-session-persistence-jsonl 的 projectKey 一致）。
 * @param {string} cwd 工作区规范绝对路径。
 * @returns {string} 形如 `--D-foo--` 的目录名。
 */
export function projectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) throw new PurgeError('bad-request', '工作区路径为空')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

/** 解析 DSH_HOME：优先环境变量，其次 ~/.dsh。 */
export function resolveDshHome(env = process.env) {
  const fromEnv = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return fromEnv.length > 0 ? path.resolve(fromEnv) : path.join(os.homedir(), '.dsh')
}

function isWithin(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target))
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel)
}

function realOrNearest(p) {
  let cur = path.resolve(p)
  while (!nodeExistsSync(cur)) {
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  try {
    return realpathSync.native(cur)
  } catch {
    return cur
  }
}

/**
 * 断言 target 严格位于 root 之下（含符号链接逃逸检查），返回规范化后的绝对路径。
 * @param {string} root 允许删除的根目录。
 * @param {string} target 待删路径。
 * @returns {string} 规范化绝对路径。
 */
export function assertInsideRoot(root, target) {
  const r = path.resolve(root)
  const t = path.resolve(target)
  if (!isWithin(r, t)) {
    throw new PurgeError('path-outside-root', `拒绝删除：路径不在允许范围内（${t}）`, { root: r, path: t })
  }
  const rr = realOrNearest(r)
  let stats
  try {
    stats = lstatSync(t)
  } catch {
    stats = undefined
  }
  if (stats !== undefined) {
    // 目标存在：按真实路径（解析符号链接 / 联接）判断，越界即拒绝。
    let rt
    try {
      rt = realpathSync.native(t)
    } catch {
      rt = path.join(realOrNearest(path.dirname(t)), path.basename(t))
    }
    if (rt === rr || !isWithin(rr, rt)) {
      throw new PurgeError('path-outside-root', `拒绝删除：路径经链接解析后越出允许范围（${t}）`, { root: r, path: t })
    }
  } else {
    // 目标不存在（已删除的幂等重试）：最近的存在祖先不得越出根目录。
    const ancestor = realOrNearest(t)
    if (ancestor !== rr && !isWithin(rr, ancestor)) {
      throw new PurgeError('path-outside-root', `拒绝删除：路径经链接解析后越出允许范围（${t}）`, { root: r, path: t })
    }
  }
  return t
}

function samePath(a, b) {
  const x = path.resolve(a)
  const y = path.resolve(b)
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y
}

/**
 * 工作区实体文件夹删除的硬性守卫（仅在用户显式选择「同时删除工作区文件夹」时使用）。
 * 拒绝：文件系统根目录、用户主目录（或其上级目录）、$DSH_HOME（含其内部及包含它的上级目录）、
 * 符号链接 / 目录联接、非目录路径；路径不存在时视为已删除（幂等）。
 * @param {string} folderPath 工作区路径。
 * @param {string} [dshHome] DSH 数据目录。
 * @returns {{ok: boolean, exists: boolean, reason?: string}}
 */
export function checkFolderDeletionGuard(folderPath, dshHome = resolveDshHome()) {
  if (typeof folderPath !== 'string' || folderPath.trim() === '' || !path.isAbsolute(folderPath)) {
    return { ok: false, exists: false, reason: '工作区路径不是绝对路径' }
  }
  const p = path.resolve(folderPath)
  const home = path.resolve(os.homedir())
  const dh = path.resolve(dshHome)
  const specialReason = (candidate, realHome, realDh) => {
    const root = path.parse(candidate).root
    if (samePath(candidate, root)) return '文件系统根目录'
    if (samePath(candidate, realHome) || isWithin(candidate, realHome)) return '用户主目录或其上级目录'
    if (samePath(candidate, realDh) || isWithin(candidate, realDh) || isWithin(realDh, candidate)) return 'DSH 数据目录（$DSH_HOME）或其内部/上级目录'
    return null
  }
  const lexical = specialReason(p, home, dh)
  if (lexical !== null) return { ok: false, exists: true, reason: `拒绝删除${lexical}` }

  let stats
  try {
    stats = lstatSync(p)
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, exists: false }
    return { ok: false, exists: false, reason: `无法访问工作区文件夹：${error && error.message ? error.message : String(error)}` }
  }
  if (stats.isSymbolicLink()) return { ok: false, exists: true, reason: '工作区路径是符号链接或目录联接，拒绝递归删除' }
  if (!stats.isDirectory()) return { ok: false, exists: true, reason: '工作区路径不是文件夹' }
  try {
    const real = realpathSync.native(p)
    const realReason = specialReason(real, realOrNearest(home), realOrNearest(dh))
    if (realReason !== null) return { ok: false, exists: true, reason: `拒绝删除${realReason}` }
  } catch (error) {
    return { ok: false, exists: true, reason: `无法解析工作区文件夹的真实路径：${error && error.message ? error.message : String(error)}` }
  }
  return { ok: true, exists: true }
}

function svc(ctx, name) {
  if (ctx === undefined || ctx === null) return undefined
  try {
    const viaGet = typeof ctx.get === 'function' ? ctx.get(name) : undefined
    if (viaGet !== undefined && viaGet !== null) return viaGet
  } catch { /* 服务未就绪时 ctx.get 可能抛错 */ }
  try {
    const direct = ctx[name]
    if (direct !== undefined && direct !== null) return direct
  } catch { /* 忽略 */ }
  return undefined
}

const defaultIo = {
  rm: (target, options) => rm(target, options),
  exists: target => nodeExistsSync(target),
  move: (source, target) => movePath(source, target),
  recycleInfo: dirPath => getRecycleInfo(dirPath),
  recycle: dirPath => recycleToSystemBin(dirPath),
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function describeActivity(activity) {
  if (!Array.isArray(activity) || activity.length === 0) return '无'
  return activity.map((entry) => {
    const count = Array.isArray(entry?.items) ? entry.items.length : 0
    return count > 0 ? `${String(entry?.kind ?? 'activity')}×${count}` : String(entry?.kind ?? 'activity')
  }).join('、')
}

async function listSnapshots(ctx) {
  const persistence = svc(ctx, 'sessionPersistence')
  if (persistence === undefined || typeof persistence.list !== 'function') return []
  try {
    const list = await persistence.list()
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

async function getActivity(ctx, sessionId) {
  if (typeof ctx?.waterfall !== 'function') return { ok: true, activity: [] }
  try {
    const result = await ctx.waterfall('workspace/session-activity', { sessionId }, () => Promise.resolve([]))
    return { ok: true, activity: Array.isArray(result) ? result : [] }
  } catch (error) {
    return { ok: false, activity: [], error: error instanceof Error ? error.message : String(error) }
  }
}

async function stopActivity(ctx, sessionId) {
  if (typeof ctx?.parallel !== 'function') return { ok: true }
  try {
    await ctx.parallel('workspace/session-stop', { sessionId })
    return { ok: true }
  } catch (error) {
    const failures = error instanceof AggregateError ? error.errors : [error]
    return { ok: false, error: failures.map(f => (f instanceof Error ? f.message : String(f))).join('; ') }
  }
}

async function waitForIdle(ctx, sessionId, timeoutMs, pollMs) {
  const deadline = Date.now() + timeoutMs
  let last = []
  for (;;) {
    await sleep(pollMs)
    const probe = await getActivity(ctx, sessionId)
    if (!probe.ok) return { ok: false, activity: last, error: probe.error }
    last = probe.activity
    if (last.length === 0) return { ok: true, activity: [] }
    if (Date.now() >= deadline) return { ok: false, activity: last }
  }
}

/**
 * 停止目标会话的活动任务并等待收敛。
 * @returns {Promise<{ok: boolean, wasActive: boolean, activity?: unknown[], message?: string}>}
 */
async function ensureIdle(ctx, sessionId, opts) {
  const check = await getActivity(ctx, sessionId)
  if (!check.ok) {
    return { ok: false, wasActive: false, activity: [], message: `无法确认会话是否仍在运行：${check.error}` }
  }
  if (check.activity.length === 0) return { ok: true, wasActive: false }
  await stopActivity(ctx, sessionId)
  const settled = await waitForIdle(ctx, sessionId, opts.stopTimeoutMs, opts.pollMs)
  if (!settled.ok) {
    return {
      ok: false,
      wasActive: true,
      activity: settled.activity,
      message: `无法停止运行中的会话（${describeActivity(settled.activity)}）${settled.error ? `：${settled.error}` : ''}，请先手动停止后重试`,
    }
  }
  return { ok: true, wasActive: true }
}

async function isDirectory(p) {
  try {
    return (await lstat(p)).isDirectory()
  } catch {
    return false
  }
}

async function pathSize(p) {
  try {
    const st = await lstat(p)
    if (st.isFile()) return st.size
    if (!st.isDirectory()) return 0
    let total = 0
    for (const ent of await readdir(p, { withFileTypes: true })) {
      total += await pathSize(path.join(p, ent.name))
    }
    return total
  } catch {
    return 0
  }
}

/** 有界的文件夹统计：不跟随符号链接，超过条目/时间预算即停止并标记 truncated。 */
async function folderStats(rootDir, limits) {
  const maxEntries = limits?.maxEntries ?? 20000
  const maxMs = limits?.maxMs ?? 500
  const startedAt = Date.now()
  let sizeBytes = 0
  let fileCount = 0
  let dirCount = 0
  let entries = 0
  let truncated = false
  const stack = [{ dir: rootDir, depth: 0 }]
  while (stack.length > 0) {
    const current = stack.pop()
    let list
    try {
      list = await readdir(current.dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of list) {
      entries += 1
      if (entries > maxEntries || Date.now() - startedAt > maxMs) {
        truncated = true
        return { sizeBytes, fileCount, dirCount, truncated }
      }
      const full = path.join(current.dir, ent.name)
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) {
        dirCount += 1
        if (current.depth < 32) stack.push({ dir: full, depth: current.depth + 1 })
      } else if (ent.isFile()) {
        fileCount += 1
        try {
          sizeBytes += (await lstat(full)).size
        } catch { /* 文件在统计期间消失时忽略 */ }
      }
    }
  }
  return { sizeBytes, fileCount, dirCount, truncated }
}

function audit(dshHome, entry) {
  try {
    const line = JSON.stringify({ time: new Date().toISOString(), plugin: PLUGIN_ID, ...entry }) + '\n'
    return appendFile(path.join(dshHome, AUDIT_FILE), line, 'utf8').catch(() => undefined)
  } catch {
    return Promise.resolve()
  }
}

/* ── 未完成工作区清理的持久台账：注册表已移除但会话文件未删干净时登记，供重试 / 重启后补删 ── */

async function readPendingLedger(dshHome) {
  try {
    const text = await fspReadFile(path.join(dshHome, PENDING_FILE), 'utf8')
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') return parsed
  } catch { /* 台账不存在或损坏时按空处理 */ }
  return { entries: {} }
}

async function writePendingLedger(dshHome, ledger) {
  try {
    await fspWriteFile(path.join(dshHome, PENDING_FILE), JSON.stringify(ledger, null, 2), 'utf8')
  } catch { /* 台账写失败不阻断主流程；内存中的本次流程仍安全 */ }
}

async function addPending(dshHome, workspaceId, entry) {
  const ledger = await readPendingLedger(dshHome)
  ledger.entries[workspaceId] = { ...entry, startedAt: new Date().toISOString() }
  await writePendingLedger(dshHome, ledger)
}

async function removePending(dshHome, workspaceId) {
  const ledger = await readPendingLedger(dshHome)
  if (Object.prototype.hasOwnProperty.call(ledger.entries, workspaceId)) {
    delete ledger.entries[workspaceId]
    await writePendingLedger(dshHome, ledger)
  }
}

async function getPending(dshHome, workspaceId) {
  const ledger = await readPendingLedger(dshHome)
  const entry = ledger.entries[workspaceId]
  return entry && typeof entry === 'object' ? entry : undefined
}

/** 列出仍待补删的工作区 ID（供宿主入口在启动后补完）。 */
export async function listPendingWorkspaces(dshHome) {
  const ledger = await readPendingLedger(dshHome)
  return Object.keys(ledger.entries)
}

/* ── 插件暂存区（应用内回收站）：会话日志与投影缓存移入这里保留 TRASH_RETENTION_DAYS 天，可一键恢复 ── */

const TRASH_ENTRY_RE = /^trash-[A-Za-z0-9-]+$/
export const CONFIG_FILE = 'purge-delete-config.json'
export const TRASH_DIR_ENV = 'DSH_PURGE_DELETE_TRASH_DIR'

function defaultTrashDir(dshHome) {
  return path.resolve(path.join(dshHome, TRASH_DIR))
}

/** 校验自定义暂存区路径：必须是绝对路径，不能是盘符根，不能位于 DSH 会话数据目录内部。 */
export function checkTrashDirGuard(dirPath, dshHome = resolveDshHome()) {
  if (typeof dirPath !== 'string' || dirPath.trim() === '') return { ok: false, reason: '暂存区路径不能为空' }
  const raw = dirPath.trim()
  if (!path.isAbsolute(raw)) return { ok: false, reason: '暂存区路径必须是绝对路径（例如 D:\\dsh-purge-delete-trash）' }
  const resolved = path.resolve(raw)
  if (resolved === path.parse(resolved).root) return { ok: false, reason: '不能把暂存区设为盘符根目录' }
  const { sessionsRoot } = roots(dshHome)
  const storagesRoot = path.join(dshHome, 'storages')
  const withinOrSame = (root, target) => {
    const rel = path.relative(path.resolve(root), path.resolve(target))
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  }
  if (withinOrSame(sessionsRoot, resolved) || withinOrSame(storagesRoot, resolved)) {
    return { ok: false, reason: '不能把暂存区设在 DSH 的会话数据目录（sessions / storages）内部' }
  }
  return { ok: true, resolved }
}

async function readPluginConfig(dshHome) {
  try {
    const text = await fspReadFile(path.join(dshHome, CONFIG_FILE), 'utf8')
    const cfg = JSON.parse(text)
    return cfg && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {}
  } catch {
    return {}
  }
}

async function writePluginConfig(dshHome, cfg) {
  await mkdir(dshHome, { recursive: true })
  await fspWriteFile(path.join(dshHome, CONFIG_FILE), JSON.stringify(cfg, null, 2) + '\n', 'utf8')
}

/**
 * 解析当前生效的暂存区目录。优先级：环境变量 DSH_PURGE_DELETE_TRASH_DIR > 配置文件 <DSH_HOME>/purge-delete-config.json 的 trashDir > 默认 <DSH_HOME>/purge-delete-trash。
 * 非法配置会被忽略并回退到默认位置。
 */
export async function resolveTrashDir(dshHome, opts) {
  if (typeof opts?.trashDir === 'string' && opts.trashDir.trim() !== '') {
    const g = checkTrashDirGuard(opts.trashDir, dshHome)
    if (g.ok) return g.resolved
  }
  const envDir = process.env[TRASH_DIR_ENV]
  if (typeof envDir === 'string' && envDir.trim() !== '') {
    const g = checkTrashDirGuard(envDir, dshHome)
    if (g.ok) return g.resolved
  }
  const cfg = await readPluginConfig(dshHome)
  if (typeof cfg.trashDir === 'string' && cfg.trashDir.trim() !== '') {
    const g = checkTrashDirGuard(cfg.trashDir, dshHome)
    if (g.ok) return g.resolved
  }
  return defaultTrashDir(dshHome)
}

/** 读取暂存区配置信息（生效位置、默认位置、配置文件、是否被环境变量覆盖）。 */
export async function getTrashConfig(dshHome) {
  const cfg = await readPluginConfig(dshHome)
  const trashDir = await resolveTrashDir(dshHome)
  const envOverride = typeof process.env[TRASH_DIR_ENV] === 'string' && process.env[TRASH_DIR_ENV].trim() !== ''
  return {
    trashDir,
    defaultDir: defaultTrashDir(dshHome),
    configured: typeof cfg.trashDir === 'string' && cfg.trashDir.trim() !== '',
    configFile: path.join(dshHome, CONFIG_FILE),
    envOverride,
  }
}

/**
 * 设置自定义暂存区位置（或传 null/'default' 恢复默认）。
 * 若旧暂存区已有条目，会尝试把它们迁移到新位置（同盘 rename，跨盘复制后删除）；迁移失败的条目留在原位置并报告。
 */
export async function setTrashDir(dshHome, newDir) {
  const isReset = newDir === null || newDir === undefined || (typeof newDir === 'string' && (newDir.trim() === '' || newDir.trim().toLowerCase() === 'default'))
  const oldRoot = await resolveTrashDir(dshHome)
  let targetRoot
  if (isReset) {
    targetRoot = defaultTrashDir(dshHome)
  } else {
    const guard = checkTrashDirGuard(newDir, dshHome)
    if (!guard.ok) return { ok: false, code: 'bad-request', message: guard.reason }
    targetRoot = guard.resolved
  }
  try {
    const st = await lstat(targetRoot).catch(() => null)
    if (st !== null && !st.isDirectory()) {
      return { ok: false, code: 'bad-request', message: `目标路径已存在同名文件，无法作为暂存区目录：${targetRoot}` }
    }
    await mkdir(targetRoot, { recursive: true })
  } catch (error) {
    return { ok: false, code: 'fs-error', message: `无法创建暂存区目录 ${targetRoot}：${error instanceof Error ? error.message : String(error)}` }
  }
  // 迁移旧暂存条目到新位置
  let migrated = 0
  const migrateFailed = []
  if (oldRoot !== targetRoot) {
    const entries = await listTrashEntries(oldRoot)
    for (const entry of entries) {
      const from = path.join(oldRoot, entry.entryId)
      const to = path.join(targetRoot, entry.entryId)
      try {
        if (await lstat(to).then(() => true, () => false)) throw new Error('目标位置已存在同名条目')
        await movePath(from, to)
        migrated += 1
      } catch (error) {
        migrateFailed.push({ entryId: entry.entryId, message: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  const cfg = await readPluginConfig(dshHome)
  if (isReset) delete cfg.trashDir
  else cfg.trashDir = targetRoot
  await writePluginConfig(dshHome, cfg)
  const envOverride = typeof process.env[TRASH_DIR_ENV] === 'string' && process.env[TRASH_DIR_ENV].trim() !== ''
  return { ok: true, trashDir: targetRoot, oldTrashDir: oldRoot, migrated, migrateFailed, envOverride }
}

function trashExpiresAt(entry) {
  return entry.time + TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000
}

async function writeTrashMeta(root, entry) {
  const dir = path.join(root, entry.entryId)
  await mkdir(dir, { recursive: true })
  await fspWriteFile(path.join(dir, 'meta.json'), JSON.stringify(entry, null, 2), 'utf8')
}

async function readTrashMeta(root, entryId) {
  try {
    const text = await fspReadFile(path.join(root, entryId, 'meta.json'), 'utf8')
    const meta = JSON.parse(text)
    if (meta && typeof meta === 'object' && meta.entryId === entryId && Array.isArray(meta.items)) return meta
  } catch { /* 不存在或损坏 */ }
  return undefined
}

async function listTrashEntries(root) {
  let names = []
  try {
    names = (await readdir(root, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name)
  } catch (error) {
    if (error?.code !== 'ENOENT') return []
  }
  const entries = []
  for (const name of names) {
    if (!TRASH_ENTRY_RE.test(name)) continue
    const meta = await readTrashMeta(root, name)
    if (meta !== undefined) entries.push(meta)
  }
  entries.sort((a, b) => (b.time || 0) - (a.time || 0))
  return entries
}

async function createTrashEntry(root, meta) {
  const now = Date.now()
  const entryId = `trash-${now}-${randomBytes(3).toString('hex')}`
  const entry = { entryId, time: now, expiresAt: now + TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000, ...meta, items: [] }
  await writeTrashMeta(root, entry)
  return entry
}

async function movePath(source, target) {
  try {
    await rename(source, target)
  } catch (error) {
    if (error?.code !== 'EXDEV' && error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
    // 跨卷（例如 C: 的 DSH_HOME → D: 的自定义暂存区）或权限受限时退化为复制后删除
    await cp(source, target, { recursive: true, force: false, errorOnExist: true })
    await rm(source, { recursive: true, force: true, maxRetries: 3, retryDelay: 120 })
  }
}

/**
 * 把一个文件/目录移入暂存条目；成功后记录到 meta.items。
 * @returns {Promise<object>} 记录项。
 */
async function stashItem(root, entry, kind, originalPath, io) {
  const index = entry.items.length
  const storedName = kind === 'session-dir' ? `log-${index}` : `cache-${index}.json`
  const target = path.join(root, entry.entryId, storedName)
  const move = typeof io?.move === 'function' ? io.move : movePath
  await move(originalPath, target)
  const item = { kind, originalPath, storedName }
  entry.items.push(item)
  await writeTrashMeta(root, entry)
  return item
}

/** 清理超过保留期的暂存条目。 */
export async function purgeExpiredTrash(dshHome, now = Date.now()) {
  const root = await resolveTrashDir(dshHome)
  const entries = await listTrashEntries(root)
  const removed = []
  for (const entry of entries) {
    if (now >= trashExpiresAt(entry)) {
      try {
        await rm(path.join(root, entry.entryId), { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
        removed.push(entry.entryId)
      } catch { /* 下次再试 */ }
    }
  }
  return removed
}

/**
 * 列出暂存区条目（只读）。
 * @returns {Promise<object[]>} 条目摘要（含是否已过期）。
 */
export async function listTrash(dshHome, now = Date.now()) {
  const root = await resolveTrashDir(dshHome)
  const entries = await listTrashEntries(root)
  const rows = []
  for (const entry of entries) {
    const sizeBytes = await pathSize(path.join(root, entry.entryId))
    rows.push({
      entryId: entry.entryId,
      time: entry.time,
      expiresAt: trashExpiresAt(entry),
      expired: now >= trashExpiresAt(entry),
      kind: entry.kind,
      sessionId: entry.sessionId ?? null,
      workspaceId: entry.workspaceId ?? null,
      workspaceTitle: entry.workspaceTitle ?? null,
      workspacePath: entry.workspacePath ?? null,
      sessionIds: Array.isArray(entry.sessionIds) ? entry.sessionIds : null,
      itemCount: entry.items.length,
      sizeBytes,
      items: entry.items.map(item => ({ kind: item.kind, originalPath: item.originalPath })),
    })
  }
  return rows
}

/**
 * 从暂存区恢复一个条目：把会话日志目录与投影缓存移回原路径。
 * 仅在原路径位于 <DSH_HOME>/sessions 或 <DSH_HOME>/storages/session_projcache/sessions 之下时允许恢复。
 * @returns {Promise<object>} { ok, entryId, restored, failed, remaining }
 */
export async function restoreTrashEntry(ctx, dshHome, entryId) {
  const id = typeof entryId === 'string' ? entryId : ''
  if (!TRASH_ENTRY_RE.test(id)) return { ok: false, code: 'bad-request', message: '非法的暂存条目 ID' }
  const root = await resolveTrashDir(dshHome)
  const entry = await readTrashMeta(root, id)
  if (entry === undefined) return { ok: false, code: 'not-found', message: '暂存条目不存在或已被清理' }
  const { sessionsRoot, projCacheRoot } = roots(dshHome)
  const restored = []
  const restoredItems = []
  const failed = []
  const remaining = []
  for (const item of entry.items) {
    const stored = path.join(root, id, item.storedName)
    try {
      if (item.kind === 'session-dir') {
        assertInsideRoot(sessionsRoot, item.originalPath)
      } else if (item.kind === 'cache-file') {
        assertInsideRoot(projCacheRoot, item.originalPath)
      } else {
        throw new PurgeError('bad-trash-item', '未知的暂存条目类型')
      }
      if (!(await lstat(stored).then(() => true, () => false))) {
        throw new PurgeError('trash-missing', '暂存文件已不存在')
      }
      if (await lstat(item.originalPath).then(() => true, () => false)) {
        throw new PurgeError('restore-conflict', '原路径已存在同名文件或目录')
      }
      await mkdir(path.dirname(item.originalPath), { recursive: true })
      await movePath(stored, item.originalPath)
      restored.push(item.originalPath)
      restoredItems.push(item)
    } catch (error) {
      const err = toPurgeError(error)
      failed.push({ kind: item.kind, originalPath: item.originalPath, code: err.code, message: err.message })
      remaining.push(item)
    }
  }
  // 未恢复的项回写 meta，恢复完的条目删除
  if (remaining.length === 0) {
    try { await rm(path.join(root, id), { recursive: true, force: true }) } catch { /* 忽略 */ }
  } else if (remaining.length !== entry.items.length) {
    entry.items = remaining
    await writeTrashMeta(root, entry)
  }
  const ok = failed.length === 0

  // 文件恢复后尝试重新挂回工作区并通知前端，让会话无需重启 DSH 即可重新出现（不受支持时退回重启提示）。
  let reattach = null
  let announced = []
  if (ok && restoredItems.length > 0) {
    const ids = [...new Set(restoredItems.map(restoredSessionIdFromItem).filter(sid => typeof sid === 'string' && sid !== ''))]
    try {
      reattach = await reattachRestoredEntry(ctx, svc(ctx, 'workspaceRegistry'), entry, ids)
    } catch (error) {
      reattach = { workspaceRecreated: false, workspaceId: null, attached: [], attachFailed: [], reason: 'reattach-error', error: error instanceof Error ? error.message : String(error) }
    }
    if (reattach.attached.length > 0) announced = await announceRestoredSessions(ctx, reattach.attached)
  }

  let message
  if (!ok) {
    message = `恢复完成 ${restored.length} 项，${failed.length} 项失败：${failed.map(f => f.message).join('；')}`
  } else if (reattach !== null && reattach.reason === 'workspace-folder-missing') {
    message = `已恢复 ${restored.length} 项文件，但工作区文件夹不存在，未能重建工作区；请先从系统回收站还原工作区文件夹后再恢复工作区`
  } else if (reattach !== null && reattach.workspaceRecreated) {
    message = `已恢复 ${restored.length} 项并重建工作区${announced.length > 0 ? '，会话已重新出现在列表中' : '（刷新或重启 DSH 后会话会出现在列表中）'}`
  } else if (announced.length > 0) {
    message = `已恢复 ${restored.length} 项到原路径，会话已重新出现在列表中`
  } else if (reattach !== null && reattach.attached.length > 0) {
    message = `已恢复 ${restored.length} 项到原路径，已重新挂接会话（若列表未刷新请重启 DSH）`
  } else {
    message = `已恢复 ${restored.length} 项到原路径（会话数据需重启 DSH 后才会在列表中重新出现）`
  }

  return {
    ok,
    entryId: id,
    restored,
    failed,
    remaining: remaining.length,
    workspaceRecreated: reattach?.workspaceRecreated === true,
    reattached: reattach?.attached ?? [],
    attachFailed: reattach?.attachFailed ?? [],
    announced,
    message,
  }
}

/** 恢复最近一次删除的暂存条目（可选指定 entryId）。 */
export async function restoreLatestTrash(ctx, dshHome, entryId) {
  if (typeof entryId === 'string' && entryId !== '' && entryId !== 'last') return restoreTrashEntry(ctx, dshHome, entryId)
  const root = await resolveTrashDir(dshHome)
  const entries = await listTrashEntries(root)
  if (entries.length === 0) return { ok: false, code: 'not-found', message: '暂存区为空，没有可恢复的删除记录' }
  return restoreTrashEntry(ctx, dshHome, entries[0].entryId)
}

function restoredSessionIdFromItem(item) {
  try {
    if (item?.kind === 'session-dir') {
      return decodeSegment(path.basename(path.resolve(item.originalPath)))
    }
    if (item?.kind === 'cache-file') {
      const base = path.basename(path.resolve(item.originalPath))
      if (base.endsWith('.json')) return decodeSegment(base.slice(0, -5))
    }
  } catch { /* 无法从路径反推出会话 ID 时跳过自动挂接 */ }
  return null
}

function findWorkspaceByPath(registry, workspacePath) {
  if (!registry || typeof registry.list !== 'function' || typeof workspacePath !== 'string' || workspacePath === '') return undefined
  const target = path.resolve(workspacePath)
  try {
    return registry.list().find(ws => {
      const p = getWorkspacePath(registry, ws)
      return p !== null && path.resolve(p) === target
    })
  } catch {
    return undefined
  }
}

/**
 * 恢复文件后尽力把会话重新挂回工作区（0.3/0.4 公开接口）：
 * - session：挂回原 cwd 对应的工作区；
 * - workspace：若目录仍在，通过 registry.create 重建工作区并挂回恢复的会话。
 * 任何一步不受宿主支持或失败都不影响已恢复的文件，只把原因写进结果。
 */
async function reattachRestoredEntry(ctx, registry, entry, restoredSessionIds) {
  const result = { workspaceRecreated: false, workspaceId: null, attached: [], attachFailed: [], reason: null, error: null }
  if (!registry || typeof registry.list !== 'function' || !Array.isArray(restoredSessionIds) || restoredSessionIds.length === 0) return result

  if (entry.kind === 'workspace') {
    const wsPath = typeof entry.workspacePath === 'string' && entry.workspacePath !== '' ? entry.workspacePath : null
    if (wsPath === null) { result.reason = 'workspace-path-unknown'; return result }
    let isDir = false
    try { isDir = (await stat(wsPath)).isDirectory() } catch { isDir = false }
    if (!isDir) { result.reason = 'workspace-folder-missing'; return result }
    let ws = findWorkspaceByPath(registry, wsPath)
    if (ws === undefined && typeof registry.create === 'function') {
      try {
        ws = await registry.create(wsPath, typeof entry.workspaceTitle === 'string' && entry.workspaceTitle !== '' ? entry.workspaceTitle : path.basename(wsPath))
        result.workspaceRecreated = true
      } catch (error) {
        result.reason = 'workspace-recreate-failed'
        result.error = error instanceof Error ? error.message : String(error)
        return result
      }
    }
    if (ws === undefined) { result.reason = 'workspace-not-found'; return result }
    result.workspaceId = typeof ws.id === 'string' ? ws.id : (typeof entry.workspaceId === 'string' ? entry.workspaceId : null)
    for (const sessionId of restoredSessionIds) {
      if (Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) { result.attached.push(sessionId); continue }
      if (typeof ws.attachSession !== 'function') {
        result.attachFailed.push({ sessionId, message: '当前宿主工作区实体不支持 attachSession' })
        continue
      }
      try {
        await ws.attachSession(sessionId)
        result.attached.push(sessionId)
      } catch (error) {
        result.attachFailed.push({ sessionId, message: error instanceof Error ? error.message : String(error) })
      }
    }
    return result
  }

  if (entry.kind === 'session') {
    const sessionId = typeof entry.sessionId === 'string' && entry.sessionId !== '' ? entry.sessionId : restoredSessionIds[0]
    if (!sessionId || !restoredSessionIds.includes(sessionId)) return result
    let ws = registry.list().find(w => Array.isArray(w.sessionIds) && w.sessionIds.includes(sessionId))
    if (ws === undefined && typeof entry.cwd === 'string' && entry.cwd !== '') ws = findWorkspaceByPath(registry, entry.cwd)
    if (ws === undefined) { result.reason = 'workspace-not-found'; return result }
    if (Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) { result.attached.push(sessionId); return result }
    if (typeof ws.attachSession !== 'function') {
      result.attachFailed.push({ sessionId, message: '当前宿主工作区实体不支持 attachSession' })
      return result
    }
    try {
      await ws.attachSession(sessionId)
      result.attached.push(sessionId)
    } catch (error) {
      result.attachFailed.push({ sessionId, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return result
}

/** 修改后通过会话控制器重新读取摘要并通知前端（api-session/added），避免必须重启 DSH 才能看到恢复的会话。 */
async function announceRestoredSessions(ctx, sessionIds) {
  if (!ctx || !Array.isArray(sessionIds) || sessionIds.length === 0) return []
  const controller = svc(ctx, 'sessionController')
  if (!controller || typeof controller.list !== 'function') return []
  let items = []
  try {
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 4000)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      const value = await controller.list({}, abort.signal)
      items = Array.isArray(value?.items) ? value.items : (Array.isArray(value) ? value : [])
    } finally {
      clearTimeout(timer)
    }
  } catch {
    return []
  }
  const announced = []
  for (const sessionId of sessionIds) {
    const summary = items.find(item => String(item?.sessionId ?? item?.id ?? '') === sessionId)
    if (!summary) continue
    try {
      if (typeof ctx.emit === 'function') {
        ctx.emit('api-session/added', summary)
        announced.push(sessionId)
      }
    } catch { /* 通知失败保留重启兜底 */ }
  }
  return announced
}

/* ── Windows 系统回收站：工作区实体文件夹的删除方式（同盘移动，不占双份空间，可从回收站还原） ── */

const recycleInfoCache = new Map()

const RECYCLE_INFO_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
try {
  $letter = $env:DSH_PD_DRIVE
  $line = (& mountvol ($letter + '\\') /L) -join ''
  $guid = $null
  if ($line -match 'Volume\\{([^}]+)\\}') { $guid = '{' + $Matches[1] + '}' }
  $key = "HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\BitBucket\\Volume\\" + $guid
  $props = Get-ItemProperty -Path $key -ErrorAction SilentlyContinue
  $nuke = 0; if ($props -and $props.NukeOnDelete) { $nuke = [int]$props.NukeOnDelete }
  $maxMb = 0; if ($props -and $props.MaxCapacity) { $maxMb = [int]$props.MaxCapacity }
  $disk = Get-CimInstance Win32_LogicalDisk -Filter ("DeviceID='" + $letter + "'") -ErrorAction SilentlyContinue
  $sizeBytes = 0; if ($disk) { $sizeBytes = [int64]$disk.Size }
  if ($maxMb -le 0 -and $sizeBytes -gt 0) { $maxMb = [int]([math]::Floor($sizeBytes / 1MB * 0.05)) }
  $policy = Get-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer' -ErrorAction SilentlyContinue
  $noRecycle = 0; if ($policy -and $policy.NoRecycleFiles) { $noRecycle = [int]$policy.NoRecycleFiles }
  @{ ok = $true; nuke = $nuke; noRecycle = $noRecycle; maxMb = $maxMb } | ConvertTo-Json -Compress
} catch {
  @{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
}
`

const RECYCLE_DELETE_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class DshPurgeDeleteRecycle {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct SHFILEOPSTRUCT {
    public IntPtr hwnd;
    public uint wFunc;
    public IntPtr pFrom;
    public IntPtr pTo;
    public ushort fFlags;
    [MarshalAs(UnmanagedType.Bool)] public bool fAnyOperationsAborted;
    public IntPtr hNameMappings;
    public IntPtr lpszProgressTitle;
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern int SHFileOperation(ref SHFILEOPSTRUCT FileOp);
  public static int Recycle(string path) {
    SHFILEOPSTRUCT fs = new SHFILEOPSTRUCT();
    fs.wFunc = 3;
    IntPtr from = Marshal.StringToHGlobalUni(path + "\\0");
    try {
      fs.pFrom = from;
      fs.fFlags = 0x40 | 0x10 | 0x4 | 0x400 | 0x200;
      return SHFileOperation(ref fs);
    } finally {
      Marshal.FreeHGlobal(from);
    }
  }
}
"@
  $code = [DshPurgeDeleteRecycle]::Recycle($env:DSH_PD_TARGET)
  exit $code
} catch {
  Write-Output $_.Exception.Message
  exit 1
}
`

/**
 * 统计某磁盘当前用户回收站已占用字节数（读取 `$Recycle.Bin` 下可读 SID 目录里的 `$R*` 数据项）。
 * 读取不到其他用户的 SID 目录会跳过；扫描超时/无法读取时返回 null（未知）。
 */
async function getRecycleBinUsedBytes(drive) {
  const root = `${drive}\\$Recycle.Bin`
  let sidDirs
  try {
    sidDirs = await readdir(root, { withFileTypes: true })
  } catch {
    return null
  }
  const counter = { entries: 0, deadline: Date.now() + 1800 }
  const walkSize = async (target) => {
    let st
    try { st = await lstat(target) } catch { return 0 }
    if (st.isSymbolicLink()) return 0
    if (st.isFile()) return st.size
    if (!st.isDirectory()) return 0
    let sum = 0
    let list
    try { list = await readdir(target, { withFileTypes: true }) } catch { return sum }
    for (const ent of list) {
      counter.entries += 1
      if (counter.entries > 30000 || Date.now() > counter.deadline) throw new Error('bin-scan-timeout')
      const full = path.join(target, ent.name)
      if (ent.isSymbolicLink()) continue
      if (ent.isDirectory()) sum += await walkSize(full)
      else if (ent.isFile()) {
        try { sum += (await lstat(full)).size } catch { /* 跳过不可读项 */ }
      }
    }
    return sum
  }
  let total = 0
  let readable = 0
  try {
    for (const sid of sidDirs) {
      if (!sid.isDirectory()) continue
      const sidDir = path.join(root, sid.name)
      let names
      try { names = await readdir(sidDir) } catch { continue }
      readable += 1
      for (const name of names) {
        if (!/^\$r/i.test(name)) continue
        counter.entries += 1
        if (counter.entries > 30000 || Date.now() > counter.deadline) throw new Error('bin-scan-timeout')
        total += await walkSize(path.join(sidDir, name))
      }
    }
  } catch {
    return null
  }
  return readable > 0 ? total : null
}

/**
 * 查询某磁盘的回收站状态与容量上限（仅 Windows；策略结果缓存 60 秒，已占用/可用容量每次实时统计）。
 * @returns {Promise<{supported: boolean, available: boolean, maxBytes: number, usedBytes: number|null, freeBytes: number|null, reason: string | null}>}
 */
export async function getRecycleInfo(dirPath) {
  if (process.platform !== 'win32') {
    return { supported: false, available: false, maxBytes: 0, usedBytes: null, freeBytes: null, reason: '当前系统不是 Windows，不支持系统回收站' }
  }
  const resolved = path.resolve(dirPath)
  const drive = resolved.slice(0, 2).toUpperCase()
  const cached = recycleInfoCache.get(drive)
  let policy
  if (cached !== undefined && Date.now() - cached.at < RECYCLE_CACHE_TTL_MS) {
    policy = cached.info
  } else {
    try {
      const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', RECYCLE_INFO_SCRIPT], {
        env: { ...process.env, DSH_PD_DRIVE: drive },
        timeout: 8000,
        windowsHide: true,
      })
      const parsed = JSON.parse(String(stdout).trim().split('\n').pop())
      if (parsed && parsed.ok === true) {
        const maxBytes = Math.max(0, Number(parsed.maxMb) || 0) * 1024 * 1024
        let reason = null
        if (Number(parsed.noRecycle) === 1) reason = '组策略已关闭回收站（文件将被直接永久删除）'
        else if (Number(parsed.nuke) === 1) reason = '该磁盘的回收站已关闭（删除即永久删除）'
        policy = { supported: true, available: reason === null, maxBytes, reason }
      } else {
        policy = { supported: true, available: false, maxBytes: 0, reason: `无法读取回收站配置：${parsed && parsed.error ? parsed.error : '未知错误'}` }
      }
    } catch (error) {
      policy = { supported: true, available: false, maxBytes: 0, reason: `无法读取回收站配置：${error instanceof Error ? error.message : String(error)}` }
    }
    recycleInfoCache.set(drive, { at: Date.now(), info: policy })
  }
  let usedBytes = null
  let freeBytes = null
  if (policy.supported && policy.available && policy.maxBytes > 0) {
    usedBytes = await getRecycleBinUsedBytes(drive)
    if (usedBytes !== null) freeBytes = Math.max(0, policy.maxBytes - usedBytes)
  }
  return { ...policy, usedBytes, freeBytes }
}

/**
 * 把目录移入 Windows 系统回收站（同盘移动，可从回收站还原）。
 * @param {string} dirPath 待回收的目录绝对路径。
 * @returns {Promise<{ok: boolean, message?: string}>}
 */
export async function recycleToSystemBin(dirPath) {
  if (process.platform !== 'win32') return { ok: false, message: '当前系统不是 Windows，不支持系统回收站' }
  try {
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', RECYCLE_DELETE_SCRIPT], {
      env: { ...process.env, DSH_PD_TARGET: path.resolve(dirPath) },
      timeout: 120000,
      windowsHide: true,
    })
    return { ok: true }
  } catch (error) {
    const detail = error && typeof error === 'object' && typeof error.stdout === 'string' && error.stdout.trim() !== ''
      ? error.stdout.trim()
      : (error instanceof Error ? error.message : String(error))
    return { ok: false, message: `移入回收站失败：${detail}` }
  }
}

function roots(dshHome) {
  const sessionsRoot = path.join(dshHome, 'sessions')
  const projCacheRoot = path.join(dshHome, 'storages', 'session_projcache', 'sessions')
  return { sessionsRoot, projCacheRoot }
}

/** 定位一个会话可能存在的日志目录与投影缓存文件（不信任外部传入的路径）。 */
async function locateSessionFiles(dshHome, sessionId, snapshots) {
  const { sessionsRoot, projCacheRoot } = roots(dshHome)
  const encoded = encodeSegment(sessionId)
  const logDirs = new Set()

  const snap = snapshots.find(s => String(s?.header?.id ?? '') === sessionId)
  if (snap && snap.location && typeof snap.location.path === 'string') {
    const dir = path.dirname(path.resolve(snap.location.path))
    if (isWithin(sessionsRoot, dir) && path.basename(dir) === encoded) logDirs.add(dir)
  }

  let projectEntries = []
  try {
    projectEntries = await readdir(sessionsRoot, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error
  }
  for (const ent of projectEntries) {
    if (!ent.isDirectory()) continue
    const candidate = path.join(sessionsRoot, ent.name, encoded)
    if (await isDirectory(candidate)) logDirs.add(path.resolve(candidate))
  }

  const cacheFile = path.join(projCacheRoot, `${encoded}.json`)
  return { snap, logDirs: [...logDirs], cacheFile }
}

/**
 * 解析工作区实体对应的主目录。
 * DSH 0.3 Workspace 直接带 path；DSH 0.4 改为 defaultEnvironmentId，
 * 目录由 registry.environments.mainDirectory(id) 提供。
 * @param {object | undefined} registry workspaceRegistry 服务。
 * @param {object | undefined} workspace 工作区实体。
 * @returns {string | null} 工作区绝对路径；无法解析时为 null。
 */
export function getWorkspacePath(registry, workspace) {
  if (!workspace || typeof workspace !== 'object') return null
  if (typeof workspace.path === 'string' && workspace.path !== '') return workspace.path
  const environments = registry && typeof registry === 'object' ? registry.environments : undefined
  if (environments && typeof environments.mainDirectory === 'function' && typeof workspace.defaultEnvironmentId === 'string' && workspace.defaultEnvironmentId !== '') {
    try {
      const dir = environments.mainDirectory(workspace.defaultEnvironmentId)
      if (typeof dir === 'string' && dir !== '') return dir
    } catch { /* 环境记录暂不可读 */ }
  }
  return null
}

/** 收集一个工作区名下的全部会话 ID 与其 sessions 下的项目目录。 */
async function collectWorkspaceSessions(workspace, dshHome, snapshots, workspacePath) {
  const { sessionsRoot } = roots(dshHome)
  const ids = new Set()
  for (const id of workspace.sessionIds ?? []) ids.add(String(id))

  const rootPath = typeof workspacePath === 'string' && workspacePath !== '' ? workspacePath : null
  let projDir = null
  const dirIds = new Set()
  if (rootPath !== null) {
    projDir = path.join(sessionsRoot, projectKey(rootPath))
    try {
      for (const ent of await readdir(projDir, { withFileTypes: true })) {
        if (ent.isDirectory()) dirIds.add(decodeSegment(ent.name))
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }

  for (const snap of snapshots) {
    const id = String(snap?.header?.id ?? '')
    if (id === '') continue
    const cwdMatches = rootPath !== null && typeof snap.header.cwd === 'string' && snap.header.cwd === rootPath
    const located = projDir !== null && typeof snap?.location?.path === 'string' && isWithin(projDir, snap.location.path)
    if (cwdMatches || located) ids.add(id)
  }
  for (const id of dirIds) ids.add(id)
  return { ids: [...ids], projDir }
}

/** 删除后复查：等待宿主写回落盘窗口，若文件重新出现则再删一次；仍存在即判定“未生效”。 */
async function verifyGone(removals, io, sleepFn) {
  await sleepFn(350)
  for (const r of removals) {
    if (r.existed && io.exists(r.target)) {
      try {
        await io.rm(r.target, { recursive: true, force: true, maxRetries: 3, retryDelay: 150 })
      } catch { /* 复查阶段仍失败则在下面统一报告 */ }
    }
  }
  await sleepFn(250)
  return removals.filter(r => r.existed && io.exists(r.target)).map(r => r.target)
}

function formatBytesForMessage(n) {
  if (typeof n !== 'number' || !isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = n
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1 }
  return (i === 0 ? String(v) : v.toFixed(v >= 100 ? 0 : 1)) + ' ' + units[i]
}

function normalizeOpts(opts) {
  const o = opts ?? {}
  return {
    dshHome: o.dshHome || resolveDshHome(),
    stopTimeoutMs: Number.isFinite(o.stopTimeoutMs) ? o.stopTimeoutMs : 8000,
    pollMs: Number.isFinite(o.pollMs) ? o.pollMs : 200,
    io: { ...defaultIo, ...(o.io ?? {}) },
    sleep: o.sleep ?? sleep,
  }
}

/**
 * 范围 A：彻底删除会话（单会话）。
 * @param {object} ctx 宿主根上下文。
 * @param {{sessionId: string, callerSessionId?: string, dshHome?: string, stopTimeoutMs?: number, pollMs?: number, io?: object, sleep?: Function}} opts 参数。
 * @returns {Promise<object>} 结果对象（ok / code / message / 明细）。
 */
export async function deleteSession(ctx, opts) {
  const o = normalizeOpts(opts)
  const startedAt = Date.now()
  const sessionId = typeof opts?.sessionId === 'string' ? opts.sessionId : ''
  const base = { action: 'delete-session', targetId: sessionId }
  try {
    if (!isSafeId(sessionId)) throw new PurgeError('bad-request', '非法的会话 ID（拒绝包含路径分隔符或越界字符的标识）', { sessionId })
    if (opts?.callerSessionId && String(opts.callerSessionId) === sessionId) {
      throw new PurgeError('refused-self-delete', '当前会话不能删除自己')
    }
    const registry = svc(ctx, 'workspaceRegistry')
    if (registry === undefined) throw new PurgeError('unavailable', '当前宿主未提供工作区注册表接口，无法执行彻底删除')
    const store = svc(ctx, 'sessions')
    const { sessionsRoot, projCacheRoot } = roots(o.dshHome)
    const snapshots = await listSnapshots(ctx)
    const located = await locateSessionFiles(o.dshHome, sessionId, snapshots)
    const live = store !== undefined && typeof store.get === 'function' && store.get(sessionId) !== undefined
    const owner = registry.list().find(ws => ws.sessionIds.includes(sessionId))
    const ownerPath = owner !== undefined ? getWorkspacePath(registry, owner) : null
    const archived = registry.archivedSessionIds.includes(sessionId)
    const pinned = registry.pinnedSessionIds.includes(sessionId)
    const hadFiles = located.logDirs.some(dir => o.io.exists(dir)) || o.io.exists(located.cacheFile)
    const exists = hadFiles || live || owner !== undefined || archived || pinned
    if (!exists) {
      await audit(o.dshHome, { ...base, ok: true, code: 'already-gone', durationMs: Date.now() - startedAt })
      return { ok: true, code: 'already-gone', sessionId, message: '目标已不存在（可能已被删除）' }
    }

    const idle = await ensureIdle(ctx, sessionId, o)
    if (!idle.ok) throw new PurgeError('stop-failed', idle.message, { activity: idle.activity ?? [] })

    // 会话日志与投影缓存移入插件暂存区（保留 7 天，可从暂存区恢复），不再直接物理销毁。
    await purgeExpiredTrash(o.dshHome).catch(() => [])
    const trashRootDir = await resolveTrashDir(o.dshHome)
    const existingDirs = located.logDirs.filter(dir => o.io.exists(dir))
    const cacheExists = o.io.exists(located.cacheFile)
    let trash = null
    const moved = []
    if (existingDirs.length > 0 || cacheExists) {
      trash = await createTrashEntry(trashRootDir, {
        kind: 'session', sessionId,
        cwd: typeof located.snap?.header?.cwd === 'string' ? located.snap.header.cwd : (ownerPath ?? null),
      })
      try {
        for (const dir of existingDirs) {
          assertInsideRoot(sessionsRoot, dir)
          const item = await stashItem(trashRootDir, trash, 'session-dir', dir, o.io)
          moved.push({ originalPath: dir, storedPath: path.join(trashRootDir, trash.entryId, item.storedName) })
        }
        if (cacheExists) {
          assertInsideRoot(projCacheRoot, located.cacheFile)
          const item = await stashItem(trashRootDir, trash, 'cache-file', located.cacheFile, o.io)
          moved.push({ originalPath: located.cacheFile, storedPath: path.join(trashRootDir, trash.entryId, item.storedName) })
        }
      } catch (error) {
        // 回滚已移入暂存区的条目，避免半移动状态
        for (const m of moved.reverse()) {
          try { await movePath(m.storedPath, m.originalPath) } catch { /* 尽力回滚 */ }
        }
        try { await rm(path.join(trashRootDir, trash.entryId), { recursive: true, force: true }) } catch { /* 忽略 */ }
        const err = toPurgeError(error)
        throw new PurgeError('trash-failed', `无法把会话数据移入插件暂存区：${err.message}`, err.details)
      }
      await o.sleep(30)
      const stillThere = moved.filter(m => o.io.exists(m.originalPath)).map(m => m.originalPath)
      if (stillThere.length > 0) {
        throw new PurgeError('resurrected', '删除未生效：会话文件仍存在于原位置（可能仍被运行中的宿主写回）', { paths: stillThere })
      }
    }

    try {
      for (const ws of registry.list()) {
        if (ws.sessionIds.includes(sessionId)) await ws.detachSession(sessionId)
      }
      if (registry.archivedSessionIds.includes(sessionId)) await registry.unarchiveSession(sessionId)
      if (registry.pinnedSessionIds.includes(sessionId)) await registry.unpinSession(sessionId)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      throw new PurgeError('registry-failed', `会话文件已删除，但清理注册表中的会话记录失败：${reason}`, { cause: reason })
    }

    try {
      if (typeof ctx?.emit === 'function') ctx.emit('api-session/removed', sessionId)
    } catch { /* 通知失败不影响删除结果 */ }

    const removedPaths = moved.map(m => m.originalPath)
    const trashInfo = trash !== null ? { entryId: trash.entryId, expiresAt: trash.expiresAt, dir: trashRootDir } : null
    await audit(o.dshHome, {
      ...base, ok: true, code: 'deleted', stoppedLiveWork: idle.wasActive, removedPaths,
      trashEntryId: trashInfo?.entryId ?? null, durationMs: Date.now() - startedAt,
    })
    return {
      ok: true,
      code: 'deleted',
      sessionId,
      stoppedLiveWork: idle.wasActive,
      removedPaths,
      trash: trashInfo,
      message: trashInfo !== null
        ? `已彻底删除会话（数据已移入插件暂存区，${TRASH_RETENTION_DAYS} 天内可恢复）`
        : '已彻底删除会话',
    }
  } catch (error) {
    const err = toPurgeError(error)
    await audit(o.dshHome, { ...base, ok: false, code: err.code, message: err.message, durationMs: Date.now() - startedAt })
    return { ok: false, code: err.code, message: err.message, details: err.details ?? null }
  }
}

/**
 * 范围 B：彻底删除工作区（经宿主注册表移除工作区及其全部会话）。
 * @param {object} ctx 宿主根上下文。
 * @param {{workspaceId: string, callerSessionId?: string, allowCallerInWorkspace?: boolean, dshHome?: string, stopTimeoutMs?: number, pollMs?: number, io?: object, sleep?: Function}} opts 参数。
 * @returns {Promise<object>} 结果对象（ok / code / message / 逐项明细）。
 */
export async function deleteWorkspace(ctx, opts) {
  const o = normalizeOpts(opts)
  const startedAt = Date.now()
  const workspaceId = typeof opts?.workspaceId === 'string' ? opts.workspaceId : ''
  const base = { action: 'delete-workspace', targetId: workspaceId }
  try {
    if (!isSafeId(workspaceId)) throw new PurgeError('bad-request', '非法的工作区 ID', { workspaceId })
    const registry = svc(ctx, 'workspaceRegistry')
    if (registry === undefined) throw new PurgeError('unavailable', '当前宿主未提供工作区注册表接口，无法执行彻底删除')
    let entity = registry.get(workspaceId)
    let resumedFromPending = false
    let pendingEntry
    if (entity === undefined) {
      const pending = await getPending(o.dshHome, workspaceId)
      if (pending === undefined) {
        await audit(o.dshHome, { ...base, ok: true, code: 'already-gone', durationMs: Date.now() - startedAt })
        return { ok: true, code: 'already-gone', workspaceId, message: '目标已不存在（可能已被删除）' }
      }
      if (typeof pending.path !== 'string' || !path.isAbsolute(pending.path)) {
        await removePending(o.dshHome, workspaceId)
        throw new PurgeError('pending-corrupt', '上次未完成清理的记录已损坏，无法继续补删；已清除该记录', { workspaceId })
      }
      // 注册表已在上次移除，但仍有会话数据残留：按台账继续补删。
      resumedFromPending = true
      pendingEntry = pending
      entity = {
        id: workspaceId,
        title: '',
        path: pending.path,
        sessionIds: Array.isArray(pending.sessionIds) ? pending.sessionIds.map(String) : [],
      }
    }

    const workspacePath = getWorkspacePath(registry, entity) || (resumedFromPending ? pendingEntry.path : null)
    if (typeof workspacePath !== 'string' || !path.isAbsolute(workspacePath)) {
      throw new PurgeError('workspace-path-unavailable', '无法确定工作区目录（宿主注册表未返回工作区路径）', { workspaceId })
    }

    // 是否同时删除工作区实体文件夹：仅当调用方显式要求（或上次未完成清理的台账里已登记）时启用。
    const deleteFolder = opts?.deleteFolder === true || (resumedFromPending && pendingEntry?.deleteFolder === true)
    if (deleteFolder) {
      const guard = checkFolderDeletionGuard(workspacePath, o.dshHome)
      if (!guard.ok) {
        throw new PurgeError('folder-refused', `无法删除工作区文件夹：${guard.reason}`, { path: workspacePath, reason: guard.reason })
      }
      if (guard.exists) {
        // 文件夹走系统回收站：先确认回收站可用且容量足够，否则整体中止（不删注册表、不删会话、不删文件夹）。
        const recycleInfo = await o.io.recycleInfo(workspacePath)
        if (!recycleInfo.supported || !recycleInfo.available) {
          throw new PurgeError('folder-recycle-unavailable', `无法把工作区文件夹移入系统回收站：${recycleInfo.reason || '回收站不可用'}`, { path: workspacePath, reason: recycleInfo.reason ?? null })
        }
        const fullStats = await folderStats(workspacePath, { maxEntries: 500000, maxMs: 4000 })
        if (fullStats.truncated) {
          throw new PurgeError('folder-size-unknown', '工作区文件夹过大，无法在限定时间内完成回收站容量校验，已中止删除；请手动清理或移走该文件夹后重试', { path: workspacePath })
        }
        if (recycleInfo.maxBytes > 0 && fullStats.sizeBytes > recycleInfo.maxBytes) {
          throw new PurgeError('folder-too-large-for-bin', `工作区文件夹约 ${formatBytesForMessage(fullStats.sizeBytes)}，超过该磁盘回收站上限约 ${formatBytesForMessage(recycleInfo.maxBytes)}，未执行删除；请清空回收站后重试，或手动删除该文件夹`, {
            path: workspacePath, sizeBytes: fullStats.sizeBytes, maxBytes: recycleInfo.maxBytes,
          })
        }
        if (typeof recycleInfo.freeBytes === 'number' && fullStats.sizeBytes > recycleInfo.freeBytes) {
          const usedText = typeof recycleInfo.usedBytes === 'number' ? `、已占用约 ${formatBytesForMessage(recycleInfo.usedBytes)}` : ''
          throw new PurgeError('folder-too-large-for-bin', `回收站剩余容量不足：工作区文件夹约 ${formatBytesForMessage(fullStats.sizeBytes)}，回收站上限约 ${formatBytesForMessage(recycleInfo.maxBytes)}${usedText}、可用约 ${formatBytesForMessage(recycleInfo.freeBytes)}，未执行删除；请清空回收站后重试，或手动删除该文件夹`, {
            path: workspacePath, sizeBytes: fullStats.sizeBytes, maxBytes: recycleInfo.maxBytes, usedBytes: recycleInfo.usedBytes ?? null, freeBytes: recycleInfo.freeBytes,
          })
        }
      }
    }

    const { sessionsRoot, projCacheRoot } = roots(o.dshHome)
    const snapshots = await listSnapshots(ctx)
    const { ids, projDir } = await collectWorkspaceSessions(entity, o.dshHome, snapshots, workspacePath)

    if (opts?.callerSessionId && ids.includes(String(opts.callerSessionId)) && opts?.allowCallerInWorkspace !== true) {
      throw new PurgeError('refused-self-workspace', '当前会话属于该工作区，不能在此会话内删除；请切换到其他工作区后再执行', { callerSessionId: String(opts.callerSessionId) })
    }

    // 1. 停止该工作区下全部活动会话；任一停止失败则整体中止（注册表与文件均不触碰）。
    const activeStopped = []
    for (const id of ids) {
      const idle = await ensureIdle(ctx, id, o)
      if (!idle.ok) {
        throw new PurgeError('stop-failed', idle.message, { sessionId: id, activity: idle.activity ?? [] })
      }
      if (idle.wasActive) activeStopped.push(id)
    }

    // 2. 经宿主注册表公开接口移除整个工作区；失败则中止，后续文件删除不执行。
    let registryRemoved = resumedFromPending
    if (!resumedFromPending) {
      // 先登记“未完成清理台账”：注册表移除后若文件删除未完成，重试或重启后可继续补删。
      await addPending(o.dshHome, workspaceId, { path: workspacePath, sessionIds: ids, deleteFolder })
      try {
        registryRemoved = await registry.delete(workspaceId)
      } catch (error) {
        await removePending(o.dshHome, workspaceId)
        const reason = error instanceof Error ? error.message : String(error)
        throw new PurgeError('registry-failed', `工作区移除失败：${reason}，未删除任何文件，可重试`, { cause: reason })
      }
    }

    // 3. 清理该工作区会话在注册表中的全局归档 / 置顶记录。
    const failures = []
    const registryProblems = []
    for (const id of ids) {
      try {
        if (registry.archivedSessionIds.includes(id)) await registry.unarchiveSession(id)
      } catch (error) {
        registryProblems.push({ sessionId: id, scope: 'archive', message: error instanceof Error ? error.message : String(error) })
      }
      try {
        if (registry.pinnedSessionIds.includes(id)) await registry.unpinSession(id)
      } catch (error) {
        registryProblems.push({ sessionId: id, scope: 'pin', message: error instanceof Error ? error.message : String(error) })
      }
    }

    // 4. 将该工作区全部会话的日志目录与投影缓存移入插件暂存区（保留 TRASH_RETENTION_DAYS 天，可从暂存区恢复）。
    await purgeExpiredTrash(o.dshHome).catch(() => [])
    const trashRootDir = await resolveTrashDir(o.dshHome)
    const removedPaths = []
    let trash = null
    for (const id of ids) {
      const located = await locateSessionFiles(o.dshHome, id, snapshots)
      const existingDirs = located.logDirs.filter(dir => o.io.exists(dir))
      const cacheExists = o.io.exists(located.cacheFile)
      if (existingDirs.length === 0 && !cacheExists) continue
      try {
        if (trash === null) {
          trash = await createTrashEntry(trashRootDir, {
            kind: 'workspace', workspaceId, workspaceTitle: entity.title ?? '', workspacePath, sessionIds: ids,
          })
        }
        for (const dir of existingDirs) {
          assertInsideRoot(sessionsRoot, dir)
          await stashItem(trashRootDir, trash, 'session-dir', dir, o.io)
          removedPaths.push(dir)
        }
        if (cacheExists) {
          assertInsideRoot(projCacheRoot, located.cacheFile)
          await stashItem(trashRootDir, trash, 'cache-file', located.cacheFile, o.io)
          removedPaths.push(located.cacheFile)
        }
      } catch (error) {
        const err = toPurgeError(error)
        const wrapped = error instanceof PurgeError ? error : new PurgeError('trash-failed', `无法把会话数据移入插件暂存区：${err.message}`, err.details ?? null)
        failures.push({ sessionId: id, code: wrapped.code, message: wrapped.message, details: wrapped.details ?? null })
      }
    }
    // 工作区在 sessions 下的项目目录：仅当已清空时移除（目录内仍有失败项时保留并计入残留）。
    let projDirRemoved = false
    try {
      if (await isDirectory(projDir)) {
        assertInsideRoot(sessionsRoot, projDir)
        const left = await readdir(projDir)
        if (left.length === 0) {
          await o.io.rm(projDir, { recursive: true, force: false })
          projDirRemoved = true
        }
      }
    } catch (error) {
      failures.push({ sessionId: null, code: toPurgeError(error).code, message: `清理工作区会话目录失败：${error instanceof Error ? error.message : String(error)}`, details: { path: projDir } })
    }

    // 4.5 可选：把工作区实体文件夹移入系统回收站（仅在用户显式勾选时执行；受守卫与回收站容量校验保护）。
    let folderDeleted = false
    let folderRecycled = false
    let folderAlreadyAbsent = false
    if (deleteFolder) {
      try {
        const guard = checkFolderDeletionGuard(workspacePath, o.dshHome)
        if (!guard.ok) throw new PurgeError('folder-refused', `无法删除工作区文件夹：${guard.reason}`, { path: workspacePath, reason: guard.reason })
        if (!guard.exists) {
          folderAlreadyAbsent = true
          folderDeleted = true
        } else {
          const recycled = await o.io.recycle(workspacePath)
          if (recycled && recycled.ok === false) {
            throw new PurgeError('recycle-failed', recycled.message || '移入系统回收站失败', { path: workspacePath })
          }
          await o.sleep(250)
          if (o.io.exists(workspacePath)) {
            throw new PurgeError('recycle-failed', '工作区文件夹在移入回收站后仍然存在（可能被占用，或回收站调用未生效）', { path: workspacePath })
          }
          folderDeleted = true
          folderRecycled = true
        }
      } catch (error) {
        const e = toPurgeError(error)
        failures.push({
          sessionId: null, scope: 'folder', code: e.code,
          message: `删除工作区文件夹失败：${e.message}`, details: e.details ?? { path: workspacePath },
        })
      }
    }

    // 5. 删除后复查（防宿主写回造成“复活”）。
    const checks = [...new Set(removedPaths)].map(target => ({ target, existed: true }))
    const resurrected = await verifyGone(checks, o.io, o.sleep)
    if (resurrected.length > 0) {
      failures.push({ sessionId: null, code: 'resurrected', message: '删除未生效：部分文件在删除后重新出现', details: { paths: resurrected } })
    }

    // 6. 通知前端移除会话行。
    for (const id of ids) {
      try {
        if (typeof ctx?.emit === 'function') ctx.emit('api-session/removed', id)
      } catch { /* 忽略 */ }
    }

    const ok = failures.length === 0 && registryProblems.length === 0
    const code = ok ? 'deleted' : (registryProblems.length > 0 && failures.length === 0 ? 'registry-cleanup-failed' : 'partial')
    if (ok) await removePending(o.dshHome, workspaceId)
    const trashInfo = trash !== null ? { entryId: trash.entryId, expiresAt: trash.expiresAt, dir: trashRootDir } : null
    await audit(o.dshHome, {
      ...base, ok, code, registryRemoved, resumedFromPending, deleteFolder, folderDeleted, folderRecycled, folderAlreadyAbsent,
      sessionCount: ids.length, removedCount: removedPaths.length,
      trashEntryId: trashInfo?.entryId ?? null,
      failedCount: failures.length, registryProblems, stoppedActive: activeStopped, durationMs: Date.now() - startedAt,
    })
    const successMessage = deleteFolder
      ? (folderRecycled
        ? `已删除工作区及 ${ids.length} 个会话（会话数据在插件暂存区保留 ${TRASH_RETENTION_DAYS} 天，可恢复；工作区文件夹已移入系统回收站）`
        : `已删除工作区及 ${ids.length} 个会话${folderAlreadyAbsent ? '（工作区文件夹已不存在）' : ''}${trashInfo ? `（会话数据在插件暂存区保留 ${TRASH_RETENTION_DAYS} 天，可恢复）` : ''}`)
      : `已删除工作区及 ${ids.length} 个会话${trashInfo ? `（会话数据在插件暂存区保留 ${TRASH_RETENTION_DAYS} 天，可恢复）` : ''}`
    return {
      ok,
      code,
      workspaceId,
      registryRemoved,
      resumedFromPending,
      deleteFolder,
      folderDeleted,
      folderRecycled,
      folderAlreadyAbsent,
      folderPath: deleteFolder ? workspacePath : null,
      trash: trashInfo,
      sessionCount: ids.length,
      removedCount: removedPaths.length,
      projDirRemoved,
      stoppedLiveWork: activeStopped.length > 0,
      failures,
      registryProblems,
      message: ok
        ? successMessage
        : `工作区已从注册表移除，但有 ${failures.length} 项数据未能删除${registryProblems.length > 0 ? `、${registryProblems.length} 项注册记录清理失败` : ''}，请重试`,
    }
  } catch (error) {
    const err = toPurgeError(error)
    await audit(o.dshHome, { ...base, ok: false, code: err.code, message: err.message, durationMs: Date.now() - startedAt })
    return { ok: false, code: err.code, message: err.message, details: err.details ?? null }
  }
}

/**
 * 补完上次中断的工作区清理（宿主启动后调用）：仅处理台账中登记过的工作区，仍走同一套删除实现。
 * @param {object} ctx 宿主根上下文。
 * @param {{dshHome?: string}} [opts] 参数。
 * @returns {Promise<object[]>} 每个待补删工作区的处理结果。
 */
export async function resumePendingWorkspaceCleanup(ctx, opts) {
  const dshHome = opts?.dshHome || resolveDshHome()
  const ids = await listPendingWorkspaces(dshHome)
  const results = []
  for (const workspaceId of ids) {
    if (!isSafeId(workspaceId)) continue
    results.push(await deleteWorkspace(ctx, { ...opts, workspaceId, dshHome }))
  }
  return results
}

/** 读取会话信息（只读），供确认框展示影响范围。 */
export async function inspectSession(ctx, sessionId, opts) {
  const o = normalizeOpts(opts)
  if (!isSafeId(sessionId)) return { ok: false, code: 'bad-request', message: '非法的会话 ID' }
  const registry = svc(ctx, 'workspaceRegistry')
  const store = svc(ctx, 'sessions')
  const { sessionsRoot } = roots(o.dshHome)
  const snapshots = await listSnapshots(ctx)
  const located = await locateSessionFiles(o.dshHome, sessionId, snapshots)
  const live = store !== undefined && typeof store.get === 'function' && store.get(sessionId) !== undefined
  const owner = registry?.list().find(ws => ws.sessionIds.includes(sessionId))
  const ownerPath = owner !== undefined ? getWorkspacePath(registry, owner) : null
  const archived = registry?.archivedSessionIds.includes(sessionId) === true
  const pinned = registry?.pinnedSessionIds.includes(sessionId) === true
  const probe = await getActivity(ctx, sessionId)
  const activity = probe.activity
  let logBytes = typeof located.snap?.sizeBytes === 'number' ? located.snap.sizeBytes : 0
  if (!located.snap || logBytes === 0) {
    logBytes = 0
    for (const dir of located.logDirs) logBytes += await pathSize(dir)
  }
  const hasCache = o.io.exists(located.cacheFile)
  const hadFiles = located.logDirs.some(dir => o.io.exists(dir)) || hasCache
  const exists = hadFiles || live || owner !== undefined || archived || pinned
  const subagentCount = snapshots.filter(s => String(s?.header?.parentSession ?? '') === sessionId && s?.header?.origin === 'subagent').length
  const trashDir = await resolveTrashDir(o.dshHome)
  return {
    ok: true,
    kind: 'session',
    exists,
    sessionId,
    trashDir,
    workspaceId: owner !== undefined ? String(owner.id) : null,
    workspaceTitle: owner !== undefined ? owner.title : null,
    cwd: typeof located.snap?.header?.cwd === 'string' ? located.snap.header.cwd : (ownerPath ?? null),
    live,
    activity,
    activityBusy: activity.length > 0,
    activityText: describeActivity(activity),
    archived,
    pinned,
    logDirCount: located.logDirs.length,
    logBytes,
    hasCache,
    subagentCount,
  }
}

/** 读取工作区信息（只读），供确认框展示影响范围。 */
export async function inspectWorkspace(ctx, workspaceId, opts) {
  const o = normalizeOpts(opts)
  if (!isSafeId(workspaceId)) return { ok: false, code: 'bad-request', message: '非法的工作区 ID' }
  const registry = svc(ctx, 'workspaceRegistry')
  if (registry === undefined) return { ok: false, code: 'unavailable', message: '当前宿主未提供工作区注册表接口' }
  const entity = registry.get(workspaceId)
  if (entity === undefined) return { ok: true, kind: 'workspace', exists: false, workspaceId }
  const workspacePath = getWorkspacePath(registry, entity)
  if (typeof workspacePath !== 'string' || !path.isAbsolute(workspacePath)) {
    return { ok: false, code: 'workspace-path-unavailable', message: '无法确定工作区目录（宿主注册表未返回可用的工作区路径）' }
  }
  const snapshots = await listSnapshots(ctx)
  const { ids } = await collectWorkspaceSessions(entity, o.dshHome, snapshots, workspacePath)
  let logBytes = 0
  let archivedCount = 0
  const activeSessionIds = []
  const activityBySession = {}
  for (const id of ids) {
    const snap = snapshots.find(s => String(s?.header?.id ?? '') === id)
    if (typeof snap?.sizeBytes === 'number') logBytes += snap.sizeBytes
    if (registry.archivedSessionIds.includes(id)) archivedCount += 1
    const probe = await getActivity(ctx, id)
    if (probe.activity.length > 0) {
      activeSessionIds.push(id)
      activityBySession[id] = describeActivity(probe.activity)
    }
  }
  const guard = checkFolderDeletionGuard(workspacePath, o.dshHome)
  const stats = guard.ok && guard.exists ? await folderStats(workspacePath) : { sizeBytes: 0, fileCount: 0, dirCount: 0, truncated: false }
  let recycleSupported = false
  let recycleAvailable = false
  let recycleReason = null
  let recycleMaxBytes = 0
  let recycleUsedBytes = null
  let recycleFreeBytes = null
  let recycleTooLarge = false
  let recycleTooLargeReason = null
  if (guard.ok && guard.exists) {
    const recycleInfo = await o.io.recycleInfo(workspacePath)
    recycleSupported = recycleInfo.supported === true
    recycleAvailable = recycleSupported && recycleInfo.available === true
    recycleReason = recycleInfo.reason ?? null
    recycleMaxBytes = Number(recycleInfo.maxBytes) || 0
    recycleUsedBytes = typeof recycleInfo.usedBytes === 'number' ? recycleInfo.usedBytes : null
    recycleFreeBytes = typeof recycleInfo.freeBytes === 'number' ? recycleInfo.freeBytes : null
    if (recycleAvailable && !stats.truncated) {
      if (recycleMaxBytes > 0 && stats.sizeBytes > recycleMaxBytes) {
        recycleTooLarge = true
        recycleTooLargeReason = '文件夹约 ' + formatBytesForMessage(stats.sizeBytes) + '，超过该磁盘回收站上限约 ' + formatBytesForMessage(recycleMaxBytes)
      } else if (recycleFreeBytes !== null && stats.sizeBytes > recycleFreeBytes) {
        recycleTooLarge = true
        recycleTooLargeReason = '文件夹约 ' + formatBytesForMessage(stats.sizeBytes) + '，超过回收站当前可用容量约 ' + formatBytesForMessage(recycleFreeBytes) + '（请清空回收站后重试）'
      }
    }
    if (stats.truncated && recycleAvailable) recycleReason = '文件夹过大，未能完成大小统计'
    else if (recycleTooLargeReason !== null) recycleReason = recycleTooLargeReason
  }
  return {
    ok: true,
    kind: 'workspace',
    exists: true,
    workspaceId,
    title: entity.title,
    path: workspacePath,
    trashDir: await resolveTrashDir(o.dshHome),
    folder: {
      path: workspacePath,
      exists: guard.exists === true,
      guardOk: guard.ok,
      guardReason: guard.reason ?? null,
      sizeBytes: stats.sizeBytes,
      fileCount: stats.fileCount,
      dirCount: stats.dirCount,
      truncated: stats.truncated,
      recycleSupported,
      recycleAvailable,
      recycleReason,
      recycleMaxBytes,
      recycleUsedBytes,
      recycleFreeBytes,
      recycleTooLarge,
    },
    sessionIds: ids,
    sessionCount: ids.length,
    archivedCount,
    activeCount: activeSessionIds.length,
    activeSessionIds,
    activityBySession,
    logBytes,
  }
}