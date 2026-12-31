/**
 * dsh-purge-delete · 宿主半区入口（DSH 0.3.x / Cordis 插件）
 *
 * 职责：
 *   1. 在宿主本地 Web 服务上注册私有 HTTP 路由，供客户端半区调用：
 *        GET  /dsh-purge-delete/api/state          → { ok, token, platform, version }
 *        GET  /dsh-purge-delete/api/inspect        → 只读目标信息（?kind=session|workspace&id=...）
 *        POST /dsh-purge-delete/api/delete-session → { sessionId, confirm: true, callerSessionId? }
 *        POST /dsh-purge-delete/api/delete-workspace → { workspaceId, confirm: true, callerSessionId? }
 *   2. 注册全局斜杠命令 /purge-delete，与 UI 共用同一套宿主删除实现。
 *
 * 安全：删除路由要求自定义请求头（阻断跨源）与每次启动随机令牌；同源/跨站检查；不提供 CORS。
 */

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import {
  deleteSession, deleteWorkspace, inspectSession, inspectWorkspace, resumePendingWorkspaceCleanup,
  listTrash, restoreTrashEntry, restoreLatestTrash, purgeExpiredTrash,
  scanCleanup, cleanupNow, getTrashConfig, setTrashDir, updatePluginSettings, getTrashStats,
  resolveDshHome, isSafeId, PLUGIN_ID,
} from './core.js'

const API_PREFIX = '/dsh-purge-delete/api'
const COMMAND_NAME = 'purge-delete'
const MAX_BODY_BYTES = 16 * 1024
const TOKEN = randomBytes(24).toString('hex')
const VERSION = '0.5.0'

function formatBytesForMessage(n) {
  if (!Number.isFinite(n) || n <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = n
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) { value /= 1024; idx += 1 }
  return (idx === 0 ? String(Math.round(value)) : value.toFixed(value >= 100 ? 0 : 1)) + ' ' + units[idx]
}

function sendJson(res, status, payload, extraHeaders) {
  if (res.headersSent) {
    try { res.end() } catch { /* 已结束 */ }
    return
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(extraHeaders ?? {}),
  })
  res.end(JSON.stringify(payload))
}

function headerValue(value) {
  return Array.isArray(value) ? String(value[0] ?? '') : String(value ?? '')
}

/**
 * 同源 / 跨站检查：浏览器明确标记 cross-site 的一律拒绝；Origin 存在时必须与 Host 同主机。
 * Desktop 的 IPC 代理可能剥掉 Origin/Host（参考 dsh-market #648），缺失时不作为拒绝理由，
 * 此时仍由自定义请求头 + 启动令牌把关。
 * @returns {string | null} 拒绝原因，通过时返回 null。
 */
function guardRequest(req) {
  const site = headerValue(req.headers['sec-fetch-site']).toLowerCase()
  if (site === 'cross-site') return 'cross-site request rejected'
  const host = headerValue(req.headers.host).toLowerCase()
  const origin = headerValue(req.headers.origin)
  if (origin !== '' && origin !== 'null') {
    let originHost = ''
    try {
      originHost = new URL(origin).host.toLowerCase()
    } catch {
      return 'untrusted origin'
    }
    if (host !== '' && originHost !== host) {
      const oh = originHost.replace(/:\d+$/, '')
      const hh = host.replace(/:\d+$/, '')
      const loopback = name => name === 'localhost' || name === '[::1]' || name === '::1' || /^127\./.test(name)
      if (!(oh === hh && loopback(oh))) return 'untrusted origin'
    }
  }
  return null
}

function hasValidToken(req) {
  const marker = headerValue(req.headers['x-dsh-purge-delete'])
  if (marker !== '1') return false
  const supplied = Buffer.from(headerValue(req.headers['x-dsh-purge-delete-token']), 'utf8')
  const expected = Buffer.from(TOKEN, 'utf8')
  return supplied.length === expected.length && timingSafeEqual(supplied, expected)
}

async function readJsonBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) {
      const error = new Error('请求体过大')
      error.code = 'body-too-large'
      throw error
    }
    chunks.push(chunk)
  }
  if (size === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch {
    const error = new Error('请求体不是合法 JSON')
    error.code = 'bad-request'
    throw error
  }
}

function methodNotAllowed(res, allow) {
  sendJson(res, 405, { ok: false, code: 'method-not-allowed', message: '请求方法不被允许' }, { allow })
}

function forbidden(res, message) {
  sendJson(res, 403, { ok: false, code: 'forbidden', message })
}

function badRequest(res, message) {
  sendJson(res, 400, { ok: false, code: 'bad-request', message })
}

async function handleState(req, res) {
  sendJson(res, 200, { ok: true, token: TOKEN, platform: process.platform, version: VERSION })
}

async function handleInspect(ctx, dshHome, req, res, url) {
  const kind = url.searchParams.get('kind') ?? ''
  const id = url.searchParams.get('id') ?? ''
  if (kind !== 'session' && kind !== 'workspace') return badRequest(res, 'kind 只能是 session 或 workspace')
  if (!isSafeId(id)) return badRequest(res, '非法的目标 ID')
  const info = kind === 'session'
    ? await inspectSession(ctx, id, { dshHome })
    : await inspectWorkspace(ctx, id, { dshHome })
  sendJson(res, 200, { ok: true, info })
}

async function handleDelete(ctx, dshHome, req, res, kind) {
  if (!hasValidToken(req)) return forbidden(res, '缺少或无效的删除令牌（请从本插件界面重试）')
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    if (error.code === 'body-too-large') return sendJson(res, 413, { ok: false, code: error.code, message: error.message })
    return badRequest(res, error.message)
  }
  if (body.confirm !== true) return badRequest(res, '缺少显式确认（confirm: true）')
  const callerSessionId = typeof body.callerSessionId === 'string' && body.callerSessionId !== '' ? body.callerSessionId : undefined
  const result = kind === 'session'
    ? await deleteSession(ctx, { sessionId: body.sessionId, callerSessionId, dshHome })
    : await deleteWorkspace(ctx, {
      workspaceId: body.workspaceId,
      callerSessionId,
      allowCallerInWorkspace: true,
      deleteFolder: body.deleteFolder === true,
      dshHome,
    })
  sendJson(res, 200, result)
}

async function handleTrashList(dshHome, req, res) {
  const entries = await listTrash(dshHome)
  const cfg = await getTrashConfig(dshHome)
  const stats = await getTrashStats(dshHome)
  sendJson(res, 200, {
    ok: true,
    entries,
    trashDir: cfg.trashDir,
    config: {
      retentionDays: cfg.retentionDays,
      maxBytes: cfg.maxBytes,
      autoCleanOnStartup: cfg.autoCleanOnStartup,
    },
    stats,
  })
}

async function handleTrashRestore(ctx, dshHome, req, res) {
  if (!hasValidToken(req)) return forbidden(res, '缺少或无效的操作令牌（请从本插件界面重试）')
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    if (error.code === 'body-too-large') return sendJson(res, 413, { ok: false, code: error.code, message: error.message })
    return badRequest(res, error.message)
  }
  if (body.confirm !== true) return badRequest(res, '缺少显式确认（confirm: true）')
  const entryId = typeof body.entryId === 'string' && body.entryId !== '' ? body.entryId : 'last'
  const allowedConflict = ['fail', 'rename', 'backup', 'skip']
  const onConflict = allowedConflict.includes(body.onConflict) ? body.onConflict : 'fail'
  const result = entryId === 'last'
    ? await restoreLatestTrash(ctx, dshHome, 'last', { onConflict })
    : await restoreTrashEntry(ctx, dshHome, entryId, { onConflict })
  sendJson(res, 200, result)
}

async function handleTrashDirSet(dshHome, req, res) {
  if (!hasValidToken(req)) return forbidden(res, '缺少或无效的操作令牌（请从本插件界面重试）')
  let body
  try {
    body = await readJsonBody(req)
  } catch (error) {
    if (error.code === 'body-too-large') return sendJson(res, 413, { ok: false, code: error.code, message: error.message })
    return badRequest(res, error.message)
  }
  if (body.confirm !== true) return badRequest(res, '缺少显式确认（confirm: true）')
  const reset = body.reset === true
  const dir = typeof body.trashDir === 'string' ? body.trashDir : ''
  if (!reset && dir.trim() === '') return badRequest(res, '请提供暂存区的绝对路径（例如 D:\\dsh-purge-delete-trash）')
  const result = await setTrashDir(dshHome, reset ? null : dir)
  if (!result.ok) return sendJson(res, 400, result)
  sendJson(res, 200, result)
}

async function readPostBody(req, res) {
  try {
    return await readJsonBody(req)
  } catch (error) {
    if (error.code === 'body-too-large') sendJson(res, 413, { ok: false, code: error.code, message: error.message })
    else badRequest(res, error.message)
    return null
  }
}

async function handleSettingsUpdate(dshHome, req, res) {
  if (!hasValidToken(req)) return forbidden(res, '缺少或无效的操作令牌（请从本插件界面重试）')
  const body = await readPostBody(req, res)
  if (body === null) return
  if (body.confirm !== true) return badRequest(res, '缺少显式确认（confirm: true）')
  const patch = {}
  if (body.retentionDays !== undefined) patch.retentionDays = body.retentionDays
  if (body.maxBytes !== undefined) patch.maxBytes = body.maxBytes
  if (body.autoCleanOnStartup !== undefined) patch.autoCleanOnStartup = body.autoCleanOnStartup
  if (Object.keys(patch).length === 0) return badRequest(res, '没有可更新的清理设置')
  const result = await updatePluginSettings(dshHome, patch)
  if (!result.ok) return sendJson(res, 400, result)
  sendJson(res, 200, result)
}

async function handleCleanupScan(ctx, dshHome, req, res) {
  const result = await scanCleanup(ctx, dshHome)
  sendJson(res, 200, result)
}

async function handleCleanup(ctx, dshHome, req, res) {
  if (!hasValidToken(req)) return forbidden(res, '缺少或无效的操作令牌（请从本插件界面重试）')
  const body = await readPostBody(req, res)
  if (body === null) return
  if (body.confirm !== true) return badRequest(res, '缺少显式确认（confirm: true）')
  const allowed = ['expired-trash', 'empty-dirs', 'orphan-caches', 'pending-workspaces']
  let categories
  if (body.categories !== undefined) {
    if (!Array.isArray(body.categories)) return badRequest(res, 'categories 必须是数组')
    const unknown = body.categories.filter(c => typeof c !== 'string' || !allowed.includes(c))
    if (unknown.length > 0) return badRequest(res, '未知的清理分类：' + unknown.join('、'))
    categories = body.categories
  }
  const result = await cleanupNow(ctx, dshHome, { categories })
  sendJson(res, 200, result)
}

async function handleOpenFolder(dshHome, req, res) {
  if (!hasValidToken(req)) return forbidden(res, '缺少或无效的操作令牌（请从本插件界面重试）')
  const body = await readPostBody(req, res)
  if (body === null) return
  const target = body.target === 'recycle' ? 'recycle' : (body.target === 'trash' ? 'trash' : '')
  if (target === '') return badRequest(res, 'target 只能是 trash 或 recycle')
  let openedPath = ''
  try {
    if (target === 'trash') {
      const cfg = await getTrashConfig(dshHome)
      openedPath = cfg.trashDir
      await mkdir(openedPath, { recursive: true })
      if (process.platform === 'win32') {
        spawn('explorer.exe', [openedPath], { detached: true, stdio: 'ignore' }).unref()
      } else if (process.platform === 'darwin') {
        spawn('open', [openedPath], { detached: true, stdio: 'ignore' }).unref()
      } else {
        spawn('xdg-open', [openedPath], { detached: true, stdio: 'ignore' }).unref()
      }
    } else {
      if (process.platform !== 'win32') {
        return sendJson(res, 400, { ok: false, code: 'unsupported', message: '当前系统不支持打开 Windows 回收站' })
      }
      spawn('explorer.exe', ['shell:RecycleBinFolder'], { detached: true, stdio: 'ignore' }).unref()
    }
  } catch (error) {
    return sendJson(res, 500, { ok: false, code: 'open-failed', message: error instanceof Error ? error.message : String(error) })
  }
  sendJson(res, 200, { ok: true, target, path: openedPath })
}

function registerRoutes(ctx, webServer, dshHome) {
  const disposers = []
  const add = (route) => {
    const dispose = webServer.register(route)
    if (typeof dispose === 'function') disposers.push(dispose)
  }
  const wrap = (handler) => async (req, res) => {
    try {
      const rejected = guardRequest(req)
      if (rejected !== null) return forbidden(res, rejected)
      await handler(req, res)
    } catch (error) {
      const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : 'internal'
      sendJson(res, 500, { ok: false, code, message: error instanceof Error ? error.message : String(error) })
    }
  }
  try {
    add({
      kind: 'exact',
      auth: 'required',
      path: `${API_PREFIX}/state`,
      handler: wrap(async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') return methodNotAllowed(res, 'GET')
        await handleState(req, res)
      }),
    })
    add({
      kind: 'exact',
      auth: 'required',
      path: `${API_PREFIX}/inspect`,
      handler: wrap(async (req, res) => {
        if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
        const url = new URL(req.url ?? '/', 'http://localhost')
        await handleInspect(ctx, dshHome, req, res, url)
      }),
    })
    add({
      kind: 'exact',
      auth: 'required',
      path: `${API_PREFIX}/delete-session`,
      handler: wrap(async (req, res) => {
        if (req.method === 'OPTIONS') return methodNotAllowed(res, 'POST')
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
        await handleDelete(ctx, dshHome, req, res, 'session')
      }),
    })
    add({
      kind: 'exact',
      auth: 'required',
      path: `${API_PREFIX}/delete-workspace`,
      handler: wrap(async (req, res) => {
        if (req.method === 'OPTIONS') return methodNotAllowed(res, 'POST')
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
        await handleDelete(ctx, dshHome, req, res, 'workspace')
      }),
    })
    add({
      kind: 'exact',
      auth: 'required',
      path: `${API_PREFIX}/trash`,
      handler: wrap(async (req, res) => {
        if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
        await handleTrashList(dshHome, req, res)
      }),
    })
    add({
      kind: 'exact',
      auth: 'required',
      path: `${API_PREFIX}/restore-trash`,
      handler: wrap(async (req, res) => {
        if (req.method === 'OPTIONS') return methodNotAllowed(res, 'POST')
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
        await handleTrashRestore(ctx, dshHome, req, res)
      }),
    })
    add({
      kind: 'exact',
      auth: 'required',
      path: `${API_PREFIX}/trash-dir`,
      handler: wrap(async (req, res) => {
        if (req.method === 'OPTIONS') return methodNotAllowed(res, 'POST')
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
        await handleTrashDirSet(dshHome, req, res)
      }),
    })
    add({
      kind: 'exact',
      auth: 'required',
      path: `${API_PREFIX}/settings`,
      handler: wrap(async (req, res) => {
        if (req.method === 'OPTIONS') return methodNotAllowed(res, 'POST')
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
        await handleSettingsUpdate(dshHome, req, res)
      }),
    })
    add({
      kind: 'exact',
      auth: 'required',
      path: `${API_PREFIX}/cleanup/scan`,
      handler: wrap(async (req, res) => {
        if (req.method !== 'GET') return methodNotAllowed(res, 'GET')
        await handleCleanupScan(ctx, dshHome, req, res)
      }),
    })
    add({
      kind: 'exact',
      auth: 'required',
      path: `${API_PREFIX}/cleanup`,
      handler: wrap(async (req, res) => {
        if (req.method === 'OPTIONS') return methodNotAllowed(res, 'POST')
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
        await handleCleanup(ctx, dshHome, req, res)
      }),
    })
    add({
      kind: 'exact',
      auth: 'required',
      path: `${API_PREFIX}/open-folder`,
      handler: wrap(async (req, res) => {
        if (req.method === 'OPTIONS') return methodNotAllowed(res, 'POST')
        if (req.method !== 'POST') return methodNotAllowed(res, 'POST')
        await handleOpenFolder(dshHome, req, res)
      }),
    })
  } catch (error) {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* 忽略 */ }
    }
    throw error
  }
  return () => {
    for (const dispose of disposers.reverse()) {
      try { dispose() } catch { /* 忽略 */ }
    }
  }
}

const USAGE = '用法：\n'
  + '  /purge-delete session <sessionId> --confirm             彻底删除指定会话（不可指定当前会话），数据移入插件暂存区（默认保留 7 天）\n'
  + '  /purge-delete workspace <workspaceId> --confirm         经宿主注册表彻底删除指定工作区及其全部会话（会话数据移入暂存区）\n'
  + '  在 workspace 命令后追加 --delete-folder 可同时把工作区实体文件夹移入 Windows 系统回收站（默认保留文件夹）\n'
  + '  /purge-delete restore [entryId|last] [--rename|--backup|--skip]  从插件暂存区恢复（原路径冲突时可选自动重命名/备份/跳过）\n'
  + '  /purge-delete trash                                     列出插件暂存区中的删除记录及当前暂存区位置\n'
  + '  /purge-delete config                                    查看暂存区位置与清理设置\n'
  + '  /purge-delete config trash <绝对路径>                    设置自定义暂存区位置（如 D:\\dsh-purge-delete-trash），旧条目自动迁移\n'
  + '  /purge-delete config trash default                      恢复默认暂存区（<DSH_HOME>\\purge-delete-trash）\n'
  + '  /purge-delete config days <1-30>                        设置暂存区保留天数（同步更新已有条目的到期时间）\n'
  + '  /purge-delete config max <MB>                           设置暂存区容量上限（0=不限；超出时从旧到新清理）\n'
  + '  /purge-delete config auto <on|off>                      设置启动时是否自动清理过期暂存条目\n'
  + '注意：送入系统回收站或插件暂存区的数据，清空/超过保留天数后无法找回。'

async function handleCommand(ctx, dshHome, invocation) {
  const raw = String(invocation?.rawInput ?? '').trim()
  const parts = raw.length === 0 ? [] : raw.split(/\s+/)
  if (parts.length === 0 || parts[0] === 'help' || parts[0] === '--help' || parts[0] === '-h') {
    return { kind: 'success', text: USAGE }
  }
  const kind = parts[0].toLowerCase()
  if (kind === 'config') {
    const sub = parts[1] !== undefined ? parts[1].toLowerCase() : ''
    if (sub === 'days' || sub === 'max' || sub === 'auto') {
      let patch
      if (sub === 'days') {
        const n = Number(parts[2])
        if (!Number.isInteger(n) || n < 1 || n > 30) return { kind: 'error', text: '保留天数必须是 1–30 的整数' }
        patch = { retentionDays: n }
      } else if (sub === 'max') {
        const mb = Number(parts[2])
        if (!Number.isFinite(mb) || mb < 0) return { kind: 'error', text: '容量上限必须是非负数字（单位 MB，0 表示不限）' }
        patch = { maxBytes: Math.round(mb * 1024 * 1024) }
      } else {
        const val = String(parts[2] ?? '').toLowerCase()
        if (val !== 'on' && val !== 'off') return { kind: 'error', text: '用法：/purge-delete config auto <on|off>' }
        patch = { autoCleanOnStartup: val === 'on' }
      }
      const result = await updatePluginSettings(dshHome, patch)
      if (!result.ok) return { kind: 'error', text: `更新清理设置失败（${result.code}）：${result.message}` }
      const cfg = result.config
      return {
        kind: 'success',
        text: `清理设置已保存：保留 ${cfg.retentionDays} 天 · 容量上限 ${cfg.maxBytes > 0 ? Math.round(cfg.maxBytes / 1024 / 1024) + ' MB' : '不限'} · 启动自动清理 ${cfg.autoCleanOnStartup ? '开' : '关'}${result.updatedEntries > 0 ? `（已更新 ${result.updatedEntries} 个暂存条目的到期时间）` : ''}`,
      }
    }
    if (parts[1] !== undefined && sub !== 'trash') {
      return { kind: 'error', text: `未知的配置项：${parts[1]}\n用法：/purge-delete config [trash|days|max|auto]` }
    }
    if (parts[1] !== undefined) {
      const targetRaw = parts.slice(2).join(' ').trim().replace(/^["']|["']$/g, '')
      if (targetRaw === '') return { kind: 'error', text: '请提供暂存区绝对路径（如 D:\\dsh-purge-delete-trash），或输入 default 恢复默认' }
      const result = await setTrashDir(dshHome, targetRaw)
      if (!result.ok) return { kind: 'error', text: `设置暂存区失败（${result.code}）：${result.message}` }
      const lines = [`暂存区已设为：${result.trashDir}`]
      if (result.migrated > 0) lines.push(`已从旧位置 ${result.oldTrashDir} 迁移 ${result.migrated} 个暂存条目`)
      if (Array.isArray(result.migrateFailed) && result.migrateFailed.length > 0) {
        lines.push(`有 ${result.migrateFailed.length} 个旧条目未能迁移，仍留在 ${result.oldTrashDir}：${result.migrateFailed.map(m => `${m.entryId}（${m.message}）`).join('；')}`)
      }
      if (result.envOverride) lines.push('注意：当前环境变量 DSH_PURGE_DELETE_TRASH_DIR 已设置，会覆盖配置文件中的位置')
      return { kind: 'success', text: lines.join('\n') }
    }
    const cfg = await getTrashConfig(dshHome)
    return {
      kind: 'success',
      text: `暂存区位置：${cfg.trashDir}${cfg.configured ? '' : '（默认）'}${cfg.envOverride ? '（被环境变量 DSH_PURGE_DELETE_TRASH_DIR 覆盖）' : ''}\n配置文件：${cfg.configFile}\n保留天数：${cfg.retentionDays} 天 · 容量上限：${cfg.maxBytes > 0 ? Math.round(cfg.maxBytes / 1024 / 1024) + ' MB' : '不限'} · 启动自动清理：${cfg.autoCleanOnStartup ? '开' : '关'}\n修改：/purge-delete config trash|days|max|auto ...`,
    }
  }
  if (kind === 'restore') {
    let target = ''
    let onConflict = 'fail'
    for (const part of parts.slice(1)) {
      if (part === '--rename') onConflict = 'rename'
      else if (part === '--backup') onConflict = 'backup'
      else if (part === '--skip') onConflict = 'skip'
      else if (target === '') target = part
      else return { kind: 'error', text: `多余的参数：${part}\n${USAGE}` }
    }
    if (target === '') target = 'last'
    if (target !== 'last' && !/^trash-[A-Za-z0-9-]+$/.test(target)) return { kind: 'error', text: '非法的暂存条目 ID' }
    const result = target === 'last'
      ? await restoreLatestTrash(ctx, dshHome, 'last', { onConflict })
      : await restoreTrashEntry(ctx, dshHome, target, { onConflict })
    if (result.ok) return { kind: 'success', text: result.message }
    const conflictTip = result.code === 'restore-conflict' ? '\n可追加 --rename（自动重命名）、--backup（恢复到备份目录）或 --skip（跳过冲突项）后重试' : ''
    return { kind: 'error', text: `恢复失败（${result.code}）：${result.message}${conflictTip}` }
  }
  if (kind === 'trash') {
    const entries = await listTrash(dshHome)
    const cfg = await getTrashConfig(dshHome)
    const stats = await getTrashStats(dshHome)
    if (entries.length === 0) return { kind: 'success', text: `插件暂存区为空。\n暂存区位置：${cfg.trashDir}\n累计已释放：${formatBytesForMessage(stats.freedBytes)}` }
    const lines = entries.map(e => `- ${e.entryId}｜${new Date(e.time).toLocaleString()}｜${e.kind === 'workspace' ? '工作区 ' + (e.workspaceId ?? '') : '会话 ' + (e.sessionId ?? '')}｜${e.itemCount} 项｜${formatBytesForMessage(e.sizeBytes)}｜到期 ${new Date(e.expiresAt).toLocaleString()}`)
    return { kind: 'success', text: `暂存区位置：${cfg.trashDir}\n当前占用：${formatBytesForMessage(stats.currentBytes)}（${entries.length} 条）· 累计已释放：${formatBytesForMessage(stats.freedBytes)}\n插件暂存区（保留 ${cfg.retentionDays} 天，可恢复）：\n` + lines.join('\n') }
  }
  if (kind !== 'session' && kind !== 'workspace') {
    return { kind: 'error', text: `未知的删除类型：${parts[0]}\n${USAGE}` }
  }
  let targetId = ''
  let confirmed = false
  let deleteFolder = false
  for (const part of parts.slice(1)) {
    if (part === '--confirm' || part === '-y') confirmed = true
    else if (part === '--delete-folder') deleteFolder = true
    else if (targetId === '') targetId = part
    else return { kind: 'error', text: `多余的参数：${part}\n${USAGE}` }
  }
  if (targetId === '') return { kind: 'error', text: USAGE }
  if (!isSafeId(targetId)) return { kind: 'error', text: '非法的目标 ID（不能包含路径分隔符或越界字符）' }
  if (!confirmed) return { kind: 'error', text: '需要显式确认：请在命令末尾追加 --confirm（彻底删除不可恢复）' }
  if (deleteFolder && kind !== 'workspace') return { kind: 'error', text: '--delete-folder 只适用于 workspace 命令' }

  const callerSessionId = String(invocation?.agent?.session?.id ?? '')
  if (kind === 'session') {
    if (callerSessionId !== '' && callerSessionId === targetId) {
      return { kind: 'error', text: '当前会话不能删除自己' }
    }
    const result = await deleteSession(ctx, { sessionId: targetId, callerSessionId, dshHome })
    if (result.ok) {
      return {
        kind: 'success',
        text: result.code === 'already-gone'
          ? `目标已不存在（可能已被删除）：${targetId}`
          : `已彻底删除会话 ${targetId}${result.stoppedLiveWork ? '（已先停止其运行中的任务）' : ''}${result.trash ? `（会话数据在插件暂存区保留 7 天，可用 /purge-delete restore last 恢复）` : ''}`,
      }
    }
    return { kind: 'error', text: `彻底删除会话失败（${result.code}）：${result.message}` }
  }

  const result = await deleteWorkspace(ctx, {
    workspaceId: targetId, callerSessionId, allowCallerInWorkspace: false, deleteFolder, dshHome,
  })
  if (result.ok) {
    return {
      kind: 'success',
      text: result.code === 'already-gone'
        ? `目标已不存在（可能已被删除）：${targetId}`
        : result.code === 'deleted' || result.ok === true
          ? `已删除工作区 ${targetId} 及其 ${result.sessionCount} 个会话${result.deleteFolder ? `，工作区文件夹已${result.folderRecycled ? '移入系统回收站' : '处理'}` : ''}${result.trash ? `（会话数据在插件暂存区保留 7 天，可用 /purge-delete restore last 恢复）` : ''}`
          : result.message,
    }
  }
  const failedLines = Array.isArray(result.failures) && result.failures.length > 0
    ? '\n' + result.failures.map(f => `- ${f.sessionId ?? '（工作区目录）'}：${f.message}`).join('\n')
    : ''
  return { kind: 'error', text: `彻底删除工作区失败（${result.code}）：${result.message}${failedLines}` }
}

/**
 * 宿主插件入口：等待 webServer / commands 服务就绪后注册路由与命令；服务重建时自动跟随。
 * @param {object} ctx 宿主根上下文。
 */
export function apply(ctx) {
  const dshHome = resolveDshHome()

  ctx.inject(['webServer'], (child) => {
    child.effect(() => registerRoutes(ctx, child.webServer, dshHome), 'dsh-purge-delete: private routes')
    // 启动后补完上次中断的工作区清理（仅处理台账中登记过的工作区；无台账时为空操作）。
    try {
      const timer = setTimeout(async () => {
        try {
          const cfg = await getTrashConfig(dshHome)
          if (cfg.autoCleanOnStartup) await purgeExpiredTrash(dshHome)
        } catch { /* 自动清理失败不影响启动 */ }
        resumePendingWorkspaceCleanup(ctx, { dshHome }).catch(() => undefined)
      }, 1500)
      if (typeof timer.unref === 'function') timer.unref()
    } catch { /* 忽略 */ }
  })

  ctx.inject(['commands'], (child) => {
    child.effect(() => child.commands.register({
      name: COMMAND_NAME,
      description: '彻底删除指定会话或工作区（会话数据入暂存区可恢复，文件夹可走系统回收站；需 --confirm）',
      recordInput: false,
      handler: invocation => handleCommand(ctx, dshHome, invocation),
    }), 'dsh-purge-delete: command')
  })
}

export const name = PLUGIN_ID
export default { name: PLUGIN_ID, apply }