/**
 * dsh-purge-delete · 客户端半区（手写 bundle，格式与外壳模块加载器一致：window.__ModuleLoader__.load）
 *
 * 仅使用平台基座自带的 react；其余能力走客户端公开服务：
 *   - ctx.contextMenus.register(...)  向会话菜单 / 工作区菜单追加红色危险项（provider 注入）
 *   - ctx.slots.inject('shell.overlay') 挂载自绘确认框
 *   - ctx.get('uiWorkspace')           删除当前会话/当前工作区后切走主视图
 * 宿主通信：同源 GET/POST 到 /dsh-purge-delete/api/*，删除请求带自定义头与启动令牌。
 */
window.__ModuleLoader__.load({
  id: 'dsh-purge-delete',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement

    var PLUGIN_ID = 'dsh-purge-delete'
    var API = 'dsh-purge-delete/api'
    var STYLE_ID = PLUGIN_ID + '-styles'
    var CURRENT_KEY = 'dsh.sessions.current'

    var hostCtx = null
    var TOKEN = ''

    /* ───────────────────────── 样式 ───────────────────────── */

    var CSS = ''
      + '.pd-mask{position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.48);display:flex;align-items:center;justify-content:center;padding:24px}'
      + '.pd-dialog{width:min(540px,100%);max-height:86vh;overflow:auto;box-sizing:border-box;border-radius:14px;padding:20px 22px;'
      + 'background:var(--dsw-alias-bg-layer-1,#1c1c1c);color:var(--dsw-alias-label-primary,#f3f3f3);'
      + 'border:1px solid var(--dsw-alias-border-l1,#3a3a3a);box-shadow:0 24px 64px rgba(0,0,0,.5);font-size:13px;line-height:1.6}'
      + '.pd-title{margin:0 0 12px;font-size:16px;font-weight:600}'
      + '.pd-rows{display:flex;flex-direction:column;gap:4px;margin:0 0 12px;padding:10px 12px;border-radius:10px;'
      + 'background:var(--dsw-alias-bg-layer-2,#262626);border:1px solid var(--dsw-alias-border-l1,#3a3a3a)}'
      + '.pd-row{word-break:break-all}'
      + '.pd-row-dim{opacity:.72}'
      + '.pd-row-danger{color:#ff6b6b;font-weight:600}'
      + '.pd-warn{color:#ff6b6b;font-weight:600;margin:0 0 12px}'
      + '.pd-check{display:flex;align-items:center;gap:8px;cursor:pointer;user-select:none;margin:0 0 12px}'
      + '.pd-check input{width:15px;height:15px;accent-color:#e5484d;cursor:pointer;flex:none}'
      + '.pd-check-blocked{opacity:.55;cursor:not-allowed}'
      + '.pd-check-blocked input{cursor:not-allowed}'
      + '.pd-error{background:rgba(229,72,77,.12);border:1px solid rgba(229,72,77,.55);color:#ff8a8a;border-radius:8px;'
      + 'padding:10px 12px;margin:0 0 12px;white-space:pre-wrap;word-break:break-all}'
      + '.pd-actions{display:flex;justify-content:flex-end;align-items:center;gap:10px}'
      + '.pd-btn{height:34px;padding:0 16px;border-radius:8px;border:1px solid var(--dsw-alias-border-l1,#3a3a3a);'
      + 'background:transparent;color:inherit;font-size:13px;cursor:pointer}'
      + '.pd-btn:focus-visible{outline:2px solid #e5484d;outline-offset:2px}'
      + '.pd-btn:disabled{opacity:.45;cursor:not-allowed}'
      + '.pd-btn-danger{background:#e5484d;border-color:#e5484d;color:#fff;font-weight:600}'
      + '.pd-btn-danger:hover:not(:disabled){background:#d93c42}'
      + '.pd-btn-primary{background:#3b82f6;border-color:#3b82f6;color:#fff;font-weight:600}'
      + '.pd-btn-primary:hover:not(:disabled){background:#2f74e0}'
      + '.pd-btn-small{height:28px;padding:0 10px;font-size:12px;flex:none}'
      + '.pd-status{margin-right:auto;opacity:.75}'
      + '.pd-trashbar{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:0 0 12px;padding:8px 10px;'
      + 'border-radius:8px;background:var(--dsw-alias-bg-layer-2,#262626);border:1px solid var(--dsw-alias-border-l1,#3a3a3a);font-size:12px}'
      + '.pd-trashpath{opacity:.85;word-break:break-all}'
      + '.pd-trashsettings{display:flex;flex-direction:column;gap:8px;margin:0 0 12px;padding:10px 12px;border-radius:8px;'
      + 'background:var(--dsw-alias-bg-layer-2,#262626);border:1px solid var(--dsw-alias-border-l1,#3a3a3a)}'
      + '.pd-trashsettings .pd-error{margin:0}'
      + '.pd-trashlabel{font-size:12px;opacity:.85}'
      + '.pd-input{height:32px;padding:0 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,#3a3a3a);'
      + 'background:var(--dsw-alias-bg-layer-1,#1c1c1c);color:inherit;font-size:13px;box-sizing:border-box;width:100%}'
      + '.pd-input:focus-visible{outline:2px solid #3b82f6;outline-offset:1px}'
      + '.pd-settings-actions{display:flex;justify-content:flex-end;gap:8px}'
      + '.pd-saved{color:#3ecf8e;font-size:12px;word-break:break-all}'
      + '.pd-trash-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:14px 0 8px}'
      + '.pd-trash-head .pd-title{margin:0;font-size:14px}'
      + '.pd-trashlist{display:flex;flex-direction:column;gap:8px;margin:0 0 12px;max-height:240px;overflow:auto}'
      + '.pd-trashitem{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:9px 10px;border-radius:8px;'
      + 'background:var(--dsw-alias-bg-layer-2,#262626);border:1px solid var(--dsw-alias-border-l1,#3a3a3a)}'
      + '.pd-trashmain{min-width:0;flex:1;display:flex;flex-direction:column;gap:2px}'
      + '.pd-trashtitle{font-weight:600;word-break:break-all}'
      + '.pd-trashmeta{font-size:12px;opacity:.74;word-break:break-all}'
      + '.pd-empty{padding:10px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,#262626);'
      + 'border:1px dashed var(--dsw-alias-border-l1,#3a3a3a);opacity:.75;font-size:12px}'

    function mountStyle() {
      if (typeof document === 'undefined') return null
      var old = document.getElementById(STYLE_ID)
      if (old) old.remove()
      var tag = document.createElement('style')
      tag.id = STYLE_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
      return tag
    }

    /* ───────────────────────── 状态存储 ───────────────────────── */

    var IDLE = {
      open: false, kind: null, targetId: '', targetTitle: '', targetPath: '',
      phase: 'idle', info: null, error: null, checked: false, deleteFolder: false,
      trashDir: '', settingsOpen: false, settingsInput: '', settingsSaving: false, settingsError: null, settingsSaved: '',
      trashEntries: [], trashLoading: false, trashError: null, restoreBusyId: '', restoreMessage: '',
    }
    var state = IDLE
    var listeners = new Set()
    var seq = 0

    function getState() { return state }
    function subscribe(fn) {
      listeners.add(fn)
      return function () { listeners.delete(fn) }
    }
    function setState(patch) {
      state = Object.assign({}, state, patch)
      listeners.forEach(function (fn) { try { fn() } catch (e) { /* 忽略单个订阅者异常 */ } })
    }
    function closeDialog() {
      seq += 1
      setState(IDLE)
    }

    /* ───────────────────────── 工具函数 ───────────────────────── */

    function apiPath(rel) {
      var cleaned = String(rel).replace(/^\/+/, '')
      try {
        if (typeof document !== 'undefined' && document.baseURI) return new URL(cleaned, document.baseURI).pathname
      } catch (e) { /* 回退 */ }
      return '/' + cleaned
    }

    function currentSessionId() {
      try {
        var raw = window.localStorage.getItem(CURRENT_KEY)
        if (!raw) return ''
        var parsed = JSON.parse(raw)
        if (parsed && typeof parsed === 'object' && typeof parsed.sessionId === 'string') return parsed.sessionId
      } catch (e) { /* 私有键不可读时视为无当前会话 */ }
      return ''
    }

    function shortId(id) {
      var s = String(id || '')
      if (s.length <= 22) return s
      return s.slice(0, 14) + '…' + s.slice(-6)
    }

    function formatBytes(n) {
      if (typeof n !== 'number' || !isFinite(n) || n <= 0) return '0 B'
      var units = ['B', 'KB', 'MB', 'GB']
      var i = 0
      var v = n
      while (v >= 1024 && i < units.length - 1) { v = v / 1024; i += 1 }
      return (i === 0 ? String(v) : v.toFixed(v >= 100 ? 0 : 1)) + ' ' + units[i]
    }

    function formatRemaining(expiresAt) {
      if (typeof expiresAt !== 'number' || !isFinite(expiresAt)) return ''
      var diff = expiresAt - Date.now()
      if (diff <= 0) return '已过期，将在下次启动时自动清理'
      var totalMinutes = Math.max(1, Math.floor(diff / 60000))
      var days = Math.floor(totalMinutes / 1440)
      var hours = Math.floor((totalMinutes % 1440) / 60)
      var minutes = totalMinutes % 60
      if (days > 0) return '保留剩余 ' + days + ' 天' + (hours > 0 ? ' ' + hours + ' 小时' : '')
      if (hours > 0) return '保留剩余 ' + hours + ' 小时' + (minutes > 0 ? ' ' + minutes + ' 分钟' : '')
      return '保留剩余 ' + minutes + ' 分钟'
    }

    function trashEntryTitle(entry) {
      if (entry.kind === 'workspace') {
        var name = entry.workspaceTitle || entry.workspaceId || '（未命名工作区）'
        return '工作区：' + name
      }
      return '会话：' + shortId(entry.sessionId || '')
    }

    function notify(text, success, action) {
      try {
        if (hostCtx && hostCtx.contextMenus && typeof hostCtx.contextMenus.notify === 'function') {
          if (action) hostCtx.contextMenus.notify(text, success === true, action)
          else hostCtx.contextMenus.notify(text, success === true)
          return
        }
      } catch (e) { /* 忽略 */ }
      console.log('[dsh-purge-delete] ' + text)
    }

    /* ───────────────────────── 宿主通信 ───────────────────────── */

    function apiGet(sub, params) {
      var query = ''
      if (params) {
        var pairs = []
        Object.keys(params).forEach(function (k) {
          if (params[k] !== undefined && params[k] !== null) {
            pairs.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(params[k])))
          }
        })
        if (pairs.length > 0) query = '?' + pairs.join('&')
      }
      return fetch(apiPath(API + sub) + query, {
        method: 'GET',
        cache: 'no-store',
        headers: { accept: 'application/json' },
      }).then(function (res) {
        return res.json().catch(function () { return null }).then(function (data) {
          if (!data) throw new Error('HTTP ' + res.status)
          return data
        })
      })
    }

    function ensureToken(force) {
      if (TOKEN && !force) return Promise.resolve(TOKEN)
      return apiGet('/state').then(function (data) {
        if (!data || data.ok !== true || typeof data.token !== 'string') throw new Error('无法获取宿主删除令牌')
        TOKEN = data.token
        return TOKEN
      })
    }

    function postOnce(sub, body, token) {
      return fetch(apiPath(API + sub), {
        method: 'POST',
        cache: 'no-store',
        headers: {
          'content-type': 'application/json',
          'x-dsh-purge-delete': '1',
          'x-dsh-purge-delete-token': token,
        },
        body: JSON.stringify(body),
      }).then(function (res) {
        return res.json().catch(function () { return null }).then(function (data) {
          if (!data) throw new Error('HTTP ' + res.status)
          data.__status = res.status
          return data
        })
      })
    }

    function apiPost(sub, body) {
      return ensureToken(false).then(function (token) {
        return postOnce(sub, body, token)
      }).then(function (data) {
        if (data && data.ok === false && data.code === 'forbidden') {
          // 宿主重载后令牌会变化：刷新一次令牌再重试
          return ensureToken(true).then(function (token) { return postOnce(sub, body, token) })
        }
        return data
      })
    }

    /* ───────────────────────── 交互流程 ───────────────────────── */

    function openDialog(kind, target) {
      seq += 1
      var mine = seq
      setState({
        open: true, kind: kind, targetId: target.id, targetTitle: target.title || '', targetPath: target.path || '',
        phase: 'loading', info: null, error: null, checked: false, deleteFolder: false,
        trashDir: '', settingsOpen: false, settingsInput: '', settingsSaving: false, settingsError: null, settingsSaved: '',
        trashEntries: [], trashLoading: false, trashError: null, restoreBusyId: '', restoreMessage: '',
      })
      apiGet('/inspect', { kind: kind, id: target.id }).then(function (data) {
        if (mine !== seq || !getState().open) return
        if (!data || data.ok !== true) {
          setState({ phase: 'load-error', error: { message: (data && data.message) || '读取目标信息失败' } })
          return
        }
        setState({
          phase: 'confirm',
          info: data.info || null,
          trashDir: data.info && typeof data.info.trashDir === 'string' ? data.info.trashDir : '',
        })
      }).catch(function (err) {
        if (mine !== seq || !getState().open) return
        setState({
          phase: 'load-error',
          error: { message: '无法连接宿主插件接口：' + (err && err.message ? err.message : String(err)) },
        })
      })
    }

    /* ───────────────────────── 暂存区位置设置（按钮 / 菜单入口） ───────────────────────── */

    function openTrashSettings() {
      var s = getState()
      if (!s.open || s.phase === 'working') return
      setState({ settingsOpen: true, settingsInput: s.trashDir || '', settingsSaving: false, settingsError: null, settingsSaved: '' })
    }

    function closeTrashSettings() {
      setState({ settingsOpen: false, settingsSaving: false, settingsError: null, settingsSaved: '' })
    }

    function setTrashInput(value) {
      setState({ settingsInput: String(value || ''), settingsSaved: '' })
    }

    function openSettingsDialog() {
      seq += 1
      var mine = seq
      setState({
        open: true, kind: 'settings', targetId: '', targetTitle: '', targetPath: '',
        phase: 'loading', info: null, error: null, checked: false, deleteFolder: false,
        trashDir: '', settingsOpen: true, settingsInput: '', settingsSaving: false, settingsError: null, settingsSaved: '',
        trashEntries: [], trashLoading: true, trashError: null, restoreBusyId: '', restoreMessage: '',
      })
      apiGet('/trash').then(function (data) {
        if (mine !== seq || !getState().open) return
        if (!data || data.ok !== true) {
          setState({ phase: 'load-error', trashLoading: false, error: { message: (data && data.message) || '读取暂存区配置失败' } })
          return
        }
        var dir = typeof data.trashDir === 'string' ? data.trashDir : ''
        var entries = Array.isArray(data.entries) ? data.entries : []
        setState({ phase: 'confirm', trashDir: dir, settingsInput: dir, trashEntries: entries, trashLoading: false })
      }).catch(function (err) {
        if (mine !== seq || !getState().open) return
        setState({ phase: 'load-error', trashLoading: false, error: { message: '无法连接宿主插件接口：' + (err && err.message ? err.message : String(err)) } })
      })
    }

    function loadTrashEntries() {
      var mine = seq
      setState({ trashLoading: true, trashError: null })
      apiGet('/trash').then(function (data) {
        if (mine !== seq || !getState().open) return
        if (!data || data.ok !== true) {
          setState({ trashLoading: false, trashError: data || { message: '读取暂存区失败' } })
          return
        }
        setState({
          trashLoading: false,
          trashError: null,
          trashEntries: Array.isArray(data.entries) ? data.entries : [],
          trashDir: typeof data.trashDir === 'string' ? data.trashDir : getState().trashDir,
        })
      }).catch(function (err) {
        if (mine !== seq || !getState().open) return
        setState({ trashLoading: false, trashError: { code: 'network', message: '无法连接宿主插件接口：' + (err && err.message ? err.message : String(err)) } })
      })
    }

    function restoreTrashItem(entry) {
      var s = getState()
      if (!s.open || s.restoreBusyId) return
      var entryId = entry && typeof entry.entryId === 'string' ? entry.entryId : ''
      if (entryId === '') return
      setState({ restoreBusyId: entryId, trashError: null, restoreMessage: '' })
      apiPost('/restore-trash', { entryId: entryId, confirm: true }).then(function (result) {
        var cur = getState()
        if (!cur.open) return
        if (result && result.ok === true) {
          var remaining = (cur.trashEntries || []).filter(function (item) { return item.entryId !== entryId })
          setState({
            restoreBusyId: '', trashError: null,
            restoreMessage: result.message || '已恢复',
            trashEntries: result.remaining && result.remaining > 0 ? cur.trashEntries : remaining,
          })
          notify(result.message || '已恢复', true)
          if (result.remaining && result.remaining > 0) loadTrashEntries()
          return
        }
        setState({ restoreBusyId: '', trashError: result || { message: '恢复失败' } })
      }).catch(function (err) {
        if (!getState().open) return
        setState({ restoreBusyId: '', trashError: { code: 'network', message: '请求宿主失败：' + (err && err.message ? err.message : String(err)) } })
      })
    }

    function saveTrashSettings(reset) {
      var s = getState()
      if (!s.open || s.settingsSaving === true) return
      var body
      if (reset === true) {
        body = { reset: true, confirm: true }
      } else {
        var value = String(s.settingsInput || '').trim()
        if (value === '') {
          setState({ settingsError: { code: 'bad-request', message: '请输入暂存区的绝对路径（例如 D:\\dsh-purge-delete-trash）' }, settingsSaved: '' })
          return
        }
        body = { trashDir: value, confirm: true }
      }
      setState({ settingsSaving: true, settingsError: null, settingsSaved: '' })
      apiPost('/trash-dir', body).then(function (result) {
        var cur = getState()
        if (!cur.open) return
        if (result && result.ok === true) {
          var summary = '插件暂存区已设为 ' + (result.trashDir || '')
          if (typeof result.migrated === 'number' && result.migrated > 0) summary += '（已迁移 ' + result.migrated + ' 个旧暂存条目）'
          if (Array.isArray(result.migrateFailed) && result.migrateFailed.length > 0) {
            summary += '；' + result.migrateFailed.length + ' 个旧条目未能迁移，仍留在原位置：' + result.migrateFailed.map(function (m) { return m.entryId || '' }).join('、')
          }
          if (cur.kind === 'settings') {
            setState({
              trashDir: typeof result.trashDir === 'string' ? result.trashDir : cur.trashDir,
              settingsInput: typeof result.trashDir === 'string' ? result.trashDir : cur.settingsInput,
              settingsSaving: false, settingsError: null, settingsSaved: summary,
            })
          } else {
            setState({
              trashDir: typeof result.trashDir === 'string' ? result.trashDir : cur.trashDir,
              settingsOpen: false, settingsSaving: false, settingsError: null,
            })
            notify(summary, true)
          }
          return
        }
        setState({ settingsSaving: false, settingsError: result || { message: '保存暂存区位置失败' } })
      }).catch(function (err) {
        if (!getState().open) return
        setState({ settingsSaving: false, settingsError: { code: 'network', message: '请求宿主失败：' + (err && err.message ? err.message : String(err)) } })
      })
    }

    function navigateAwayIfNeeded(kind, targetId, info) {
      var current = currentSessionId()
      if (!current) return
      var needAway = false
      if (kind === 'session' && current === targetId) needAway = true
      if (kind === 'workspace' && info && Array.isArray(info.sessionIds) && info.sessionIds.indexOf(current) >= 0) needAway = true
      if (!needAway) return
      setTimeout(function () {
        try {
          var uiWorkspace = hostCtx && typeof hostCtx.get === 'function' ? hostCtx.get('uiWorkspace') : undefined
          if (uiWorkspace && typeof uiWorkspace.startSession === 'function') uiWorkspace.startSession()
        } catch (e) {
          console.warn('[dsh-purge-delete] 切换主视图失败', e)
        }
      }, 80)
    }

    function runDelete() {
      var s = getState()
      var mine = seq
      var caller = currentSessionId()
      setState({ phase: 'working', error: null })
      var sub = s.kind === 'session' ? '/delete-session' : '/delete-workspace'
      var body = s.kind === 'session'
        ? { sessionId: s.targetId, confirm: true, callerSessionId: caller }
        : { workspaceId: s.targetId, confirm: true, callerSessionId: caller, deleteFolder: s.deleteFolder === true }
      apiPost(sub, body).then(function (result) {
        if (mine !== seq) return
        if (result && result.ok === true) {
          var info = getState().info
          var targetId = getState().targetId
          setState(IDLE)
          var restoreAction = null
          if (result.trash && typeof result.trash.entryId === 'string' && result.trash.entryId !== '') {
            var trashEntryId = result.trash.entryId
            restoreAction = {
              label: '恢复',
              run: function () {
                return apiPost('/restore-trash', { entryId: trashEntryId, confirm: true }).then(function (res) {
                  if (!res || res.ok !== true) throw new Error((res && res.message) || '恢复失败')
                })
              },
              failureLabel: '恢复失败，可在暂存区手动取回或重启 DSH 后重试',
            }
          }
          notify(result.message || (s.kind === 'session' ? '已彻底删除会话' : '已彻底删除工作区'), true, restoreAction)
          navigateAwayIfNeeded(s.kind, targetId, info)
          return
        }
        setState({ phase: 'error', error: result || { message: '未知错误' } })
      }).catch(function (err) {
        if (mine !== seq) return
        setState({
          phase: 'error',
          error: { code: 'network', message: '请求宿主失败：' + (err && err.message ? err.message : String(err)) },
        })
      })
    }

    function confirmDelete() {
      var s = getState()
      if (!s.open || s.phase !== 'confirm' || s.checked !== true) return
      runDelete()
    }

    function retryDelete() {
      var s = getState()
      if (!s.open || s.phase !== 'error') return
      runDelete()
    }

    function errorLines(err) {
      if (!err) return []
      var lines = []
      if (typeof err.message === 'string' && err.message) lines.push(err.message)
      if (err.code && err.code !== 'network' && err.code !== 'helper') lines.push('错误码：' + err.code)
      if (err.details && Array.isArray(err.details.paths) && err.details.paths.length > 0) {
        lines.push('涉及路径：' + err.details.paths.join('；'))
      }
      if (Array.isArray(err.failures)) {
        err.failures.forEach(function (f) {
          var who = f.scope === 'folder' ? '工作区文件夹' : (f.sessionId ? '会话 ' + shortId(f.sessionId) : '（工作区目录）')
          lines.push(who + '：' + (f.message || f.code || '删除失败'))
        })
      }
      if (Array.isArray(err.registryProblems)) {
        err.registryProblems.forEach(function (p) {
          lines.push('注册记录清理失败：' + shortId(p.sessionId) + '（' + p.scope + '）：' + p.message)
        })
      }
      return lines
    }

    function summaryRows(kind, info, title, fallbackPath, options) {
      var opts = options || {}
      var rows = []
      if (!info) return rows
      if (info.exists === false) {
        rows.push({ text: '目标已不存在：它可能已经被删除。', dim: false })
        rows.push({ text: '继续确认将再次校验并返回「已不存在」，不会影响其它数据。', dim: true })
        return rows
      }
      if (kind === 'session') {
        rows.push({ text: '目标会话：' + (title || '（无标题）') })
        rows.push({ text: '会话 ID：' + shortId(info.sessionId || ''), dim: true })
        rows.push({ text: '会话日志：' + formatBytes(info.logBytes) + (info.logDirCount > 1 ? '（' + info.logDirCount + ' 个目录）' : '') })
        rows.push({ text: '关联子代理会话：' + (info.subagentCount || 0) + ' 个（独立会话，不随本次删除）', dim: true })
        rows.push({ text: '状态：' + (info.archived ? '已归档' : '未归档') + (info.pinned ? ' · 已置顶' : '') + ' · ' + (info.activityBusy ? '运行中（将先停止：' + info.activityText + '）' : '未在运行') })
        rows.push({ text: '删除范围：该会话的日志目录与投影缓存移入插件暂存区（保留 7 天，可恢复），并移除其在工作区注册表中的记录', dim: true })
        rows.push({ text: '不会删除：工作区本身、工作区文件夹中的文件、其他会话、共享附件', dim: true })
        return rows
      }
      var folderPath = (info.folder && info.folder.path) || info.path || fallbackPath || '工作区目录'
      var folderInfo = info.folder || {}
      var folderDesc = typeof folderInfo.sizeBytes === 'number'
        ? (folderInfo.fileCount || 0) + ' 个文件' + (folderInfo.truncated ? '（统计未覆盖全部）' : '') + '，约 ' + formatBytes(folderInfo.sizeBytes)
        : ''
      rows.push({ text: '目标工作区：' + (info.title || title || '（未命名）') })
      rows.push({ text: '工作区 ID：' + shortId(info.workspaceId || ''), dim: true })
      rows.push({ text: '工作区路径：' + (info.path || fallbackPath || '—'), dim: true })
      rows.push({ text: '将删除：该工作区及其 ' + info.sessionCount + ' 个会话的日志与投影缓存（约 ' + formatBytes(info.logBytes) + '，移入插件暂存区保留 7 天）' })
      var flags = []
      if (info.archivedCount > 0) flags.push('已归档 ' + info.archivedCount + ' 个')
      if (info.activeCount > 0) flags.push('运行中 ' + info.activeCount + ' 个（将先停止）')
      if (flags.length > 0) rows.push({ text: '会话构成：' + flags.join('、'), dim: true })
      rows.push({ text: '删除范围：经宿主注册表移除整个工作区注册项，并把其全部会话的日志目录与投影缓存移入插件暂存区（保留 7 天，可恢复）', dim: true })
      if (opts.deleteFolder === true) {
        rows.push({ text: '同时删除：工作区文件夹 ' + folderPath + ' 及其中的所有文件' + (folderDesc !== '' ? '（' + folderDesc + '）' : '') + ' → 移入系统回收站，可在回收站中还原', danger: true })
        if (typeof folderInfo.sizeBytes === 'number') {
          rows.push({ text: '释放空间：会话日志与缓存 ' + formatBytes(info.logBytes || 0) + ' 立即释放（在插件暂存区保留 7 天）；工作区文件夹 ' + formatBytes(folderInfo.sizeBytes) + ' 移入回收站，清空回收站后才真正释放' })
        }
        rows.push({ text: '不会删除：其他工作区、共享附件', dim: true })
      } else {
        rows.push({ text: '不会删除：工作区文件夹中的文件（' + folderPath + (folderDesc !== '' ? '，' + folderDesc : '') + '）、其他工作区、共享附件', dim: true })
        if (typeof folderInfo.sizeBytes === 'number' && folderInfo.sizeBytes > 0) {
          rows.push({ text: '勾选下方「同时删除工作区文件夹」可把该文件夹（' + formatBytes(folderInfo.sizeBytes) + '）移入系统回收站，并释放会话数据 ' + formatBytes(info.logBytes || 0), dim: true })
        }
      }
      return rows
    }

    /* ───────────────────────── 暂存区设置展示 ───────────────────────── */

    function trashSettingsChildren(current, inline) {
      var saving = current.settingsSaving === true
      var err = current.settingsError
      var children = [
        h('div', { key: 'label', className: 'pd-trashlabel' }, '插件暂存区位置（绝对路径，可放到其他磁盘避免占用 C 盘；保存后旧暂存条目自动迁移）'),
        h('input', {
          key: 'input', type: 'text', className: 'pd-input', value: current.settingsInput || '',
          placeholder: '例如 D:\\dsh-purge-delete-trash', disabled: saving, spellCheck: false,
          onChange: function (ev) { setTrashInput(ev.target.value) },
          onKeyDown: function (ev) { if (ev.key === 'Enter' && !saving) saveTrashSettings(false) },
        }),
      ]
      if (err) {
        var lines = errorLines(err)
        children.push(h('div', { key: 'err', className: 'pd-error', role: 'alert' }, (lines.length > 0 ? lines : ['保存失败']).map(function (line, i) {
          return h('div', { key: 'e' + i }, line)
        })))
      }
      if (!inline && current.settingsSaved) {
        children.push(h('div', { key: 'saved', className: 'pd-saved', role: 'status' }, current.settingsSaved))
      }
      children.push(h('div', { key: 'acts', className: 'pd-settings-actions' },
        h('button', { key: 'reset', type: 'button', className: 'pd-btn pd-btn-small', disabled: saving, onClick: function () { saveTrashSettings(true) } }, '恢复默认'),
        inline ? h('button', { key: 'cancel', type: 'button', className: 'pd-btn pd-btn-small', disabled: saving, onClick: function () { closeTrashSettings() } }, '取消') : null,
        h('button', { key: 'save', type: 'button', className: 'pd-btn pd-btn-small pd-btn-primary', disabled: saving, onClick: function () { saveTrashSettings(false) } }, saving ? '保存中…' : '保存')
      ))
      return children
    }

    function trashListChildren(current) {
      var out = []
      if (current.trashError) {
        var errLines = errorLines(current.trashError)
        out.push(h('div', { key: 'terr', className: 'pd-error', role: 'alert' }, (errLines.length > 0 ? errLines : ['读取或恢复暂存区失败']).map(function (line, i) {
          return h('div', { key: 'te' + i }, line)
        })))
      }
      if (current.restoreMessage) {
        out.push(h('div', { key: 'tmsg', className: 'pd-saved', role: 'status' }, current.restoreMessage))
      }
      if (current.trashLoading) {
        out.push(h('div', { key: 'tloading', className: 'pd-empty' }, '正在读取暂存区记录…'))
        return out
      }
      var entries = Array.isArray(current.trashEntries) ? current.trashEntries : []
      if (entries.length === 0) {
        out.push(h('div', { key: 'tempty', className: 'pd-empty' }, '暂存区为空。彻底删除的会话 / 工作区数据会在这里保留 7 天，可随时恢复。'))
        return out
      }
      out.push(h('div', { key: 'tlist', className: 'pd-trashlist' }, entries.map(function (entry, i) {
        var busy = current.restoreBusyId === entry.entryId
        var anyBusy = current.restoreBusyId !== ''
        var meta = []
        if (typeof entry.time === 'number') meta.push(new Date(entry.time).toLocaleString())
        meta.push((entry.itemCount || 0) + ' 项')
        meta.push(formatBytes(entry.sizeBytes || 0))
        var remain = formatRemaining(entry.expiresAt)
        if (remain) meta.push(remain)
        if (entry.kind === 'workspace' && entry.workspacePath) meta.push(entry.workspacePath)
        return h('div', { key: entry.entryId || ('te' + i), className: 'pd-trashitem' },
          h('div', { className: 'pd-trashmain' },
            h('div', { className: 'pd-trashtitle' }, trashEntryTitle(entry)),
            h('div', { className: 'pd-trashmeta' }, meta.join(' · '))),
          h('button', {
            type: 'button', className: 'pd-btn pd-btn-small pd-btn-primary',
            disabled: anyBusy || current.settingsSaving === true,
            onClick: function () { restoreTrashItem(entry) },
          }, busy ? '恢复中…' : '恢复'))
      })))
      return out
    }

    function renderSettingsDialog(current) {
      var children = []
      children.push(h('h2', { key: 'title', className: 'pd-title' }, '彻底删除 · 暂存区与清理中心'))
      if (current.phase === 'loading') {
        children.push(h('div', { key: 'rows', className: 'pd-rows' }, h('div', { className: 'pd-row pd-row-dim' }, '正在读取暂存区配置…')))
      } else if (current.phase === 'load-error') {
        var lines = errorLines(current.error)
        children.push(h('div', { key: 'err', className: 'pd-error', role: 'alert' }, (lines.length > 0 ? lines : ['读取暂存区配置失败']).map(function (line, i) {
          return h('div', { key: 'e' + i }, line)
        })))
      } else {
        children.push(h('div', { key: 'desc', className: 'pd-rows' },
          h('div', { className: 'pd-row' }, '当前暂存区：' + (current.trashDir || '（默认位置）')),
          h('div', { className: 'pd-row pd-row-dim' }, '彻底删除的会话日志与投影缓存会在这里保留 7 天，可恢复；放到其他磁盘可避免占用 C 盘空间。')))
        children.push(h('div', { key: 'trash-head', className: 'pd-trash-head' },
          h('h3', { className: 'pd-title' }, '暂存区记录（7 天内可恢复）'),
          h('button', {
            type: 'button', className: 'pd-btn pd-btn-small',
            disabled: current.trashLoading === true || current.restoreBusyId !== '' || current.settingsSaving === true,
            onClick: function () { loadTrashEntries() },
          }, '刷新')))
        children.push(h('div', { key: 'trash-list' }, trashListChildren(current)))
        children.push(h('div', { key: 'settings', className: 'pd-trashsettings' }, trashSettingsChildren(current, false)))
      }
      children.push(h('div', { key: 'actions', className: 'pd-actions' },
        h('button', {
          key: 'close', type: 'button', className: 'pd-btn', autoFocus: true, disabled: current.settingsSaving === true || current.restoreBusyId !== '',
          onClick: function () { if (getState().settingsSaving !== true && getState().restoreBusyId === '') closeDialog() },
        }, '关闭')))
      return h('div', {
        className: 'pd-mask',
        onMouseDown: function (ev) {
          if (ev.target === ev.currentTarget && getState().settingsSaving !== true && getState().restoreBusyId === '') closeDialog()
        },
      }, h('div', {
        className: 'pd-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': '彻底删除 · 暂存区与清理中心',
      }, children))
    }

    /* ───────────────────────── 确认框组件 ───────────────────────── */

    function Dialog() {
      var pair = React.useState(getState())
      var current = pair[0]
      var setCurrent = pair[1]
      React.useEffect(function () {
        var unsub = subscribe(function () { setCurrent(getState()) })
        setCurrent(getState())
        return unsub
      }, [])

      React.useEffect(function () {
        if (!current.open || typeof document === 'undefined') return undefined
        var onKey = function (ev) {
          if (ev.key === 'Escape' && getState().phase !== 'working' && getState().settingsSaving !== true && getState().restoreBusyId === '') {
            ev.stopPropagation()
            closeDialog()
          }
        }
        document.addEventListener('keydown', onKey, true)
        return function () { document.removeEventListener('keydown', onKey, true) }
      }, [current.open])

      if (!current.open) return null
      if (current.kind === 'settings') return renderSettingsDialog(current)

      var working = current.phase === 'working'
      var canConfirm = current.phase === 'confirm' && current.checked === true
      var deleteFolder = current.kind === 'workspace' && current.deleteFolder === true
      var title = current.kind === 'session' ? '彻底删除会话？' : '彻底删除工作区？'
      var info = current.info || {}
      var rows = summaryRows(current.kind, info, current.targetTitle, current.targetPath, { deleteFolder: deleteFolder })
      var confirmLabel = working ? '正在删除…' : (deleteFolder ? '彻底删除（含文件夹）' : '彻底删除')
      var statusText = ''
      if (current.phase === 'working') statusText = '正在删除，请稍候…'
      else if (current.phase === 'loading') statusText = '正在读取目标信息…'

      var children = []
      children.push(h('h2', { key: 'title', className: 'pd-title' }, title))

      if (rows.length > 0) {
        children.push(h('div', { key: 'rows', className: 'pd-rows' }, rows.map(function (row, i) {
          return h('div', {
            key: 'r' + i,
            className: 'pd-row' + (row.dim ? ' pd-row-dim' : '') + (row.danger ? ' pd-row-danger' : ''),
          }, row.text)
        })))
      } else if (current.phase === 'loading') {
        children.push(h('div', { key: 'rows', className: 'pd-rows' },
          h('div', { className: 'pd-row pd-row-dim' }, '正在读取目标信息…')))
      }

      children.push(h('p', { key: 'warn', className: 'pd-warn' },
        deleteFolder
          ? '会话数据移入插件暂存区保留 7 天；工作区文件夹移入系统回收站，清空回收站后无法恢复。'
          : '会话数据移入插件暂存区保留 7 天，到期自动清除，到期后无法恢复。'))

      if (current.error) {
        var lines = errorLines(current.error)
        children.push(h('div', { key: 'err', className: 'pd-error', role: 'alert' },
          (lines.length > 0 ? lines : ['操作失败']).map(function (line, i) {
            return h('div', { key: 'e' + i }, line)
          })))
      }

      if (current.phase !== 'error' && current.phase !== 'load-error') {
        children.push(h('label', { key: 'check', className: 'pd-check' },
          h('input', {
            type: 'checkbox',
            checked: current.checked === true,
            disabled: working || current.phase !== 'confirm',
            onChange: function (ev) {
              if (getState().phase !== 'confirm') return
              setState({ checked: ev.target.checked === true })
            },
          }),
          '我已知晓，暂存区 7 天后或清空回收站后不可恢复'))

        // 工作区可选：同时递归删除工作区实体文件夹（默认不勾选；受硬性守卫约束，不可删时置灰说明原因）
        if (current.kind === 'workspace' && info.exists !== false) {
          var folder = info.folder || {}
          var folderBlocked = false
          var blockedReason = ''
          if (folder.guardOk === false) {
            folderBlocked = true
            blockedReason = folder.guardReason || '位置不受支持'
          } else if (folder.exists !== false && (folder.recycleSupported === false || folder.recycleAvailable === false)) {
            folderBlocked = true
            blockedReason = folder.recycleReason || '系统回收站不可用'
          } else if (folder.exists !== false && folder.recycleTooLarge === true) {
            folderBlocked = true
            blockedReason = folder.recycleReason || '超过回收站容量上限'
          }
          var folderLabel = folderBlocked
            ? '不能同时删除工作区文件夹：' + blockedReason
            : '同时删除工作区文件夹及其中的所有文件（' + (folder.path || current.targetPath || info.path || '工作区目录') + '，移入系统回收站，可还原）'
          children.push(h('label', {
            key: 'check-folder',
            className: 'pd-check pd-check-danger' + (folderBlocked ? ' pd-check-blocked' : ''),
          },
          h('input', {
            type: 'checkbox',
            checked: deleteFolder === true && !folderBlocked,
            disabled: working || folderBlocked || current.phase !== 'confirm',
            onChange: function (ev) {
              if (getState().phase !== 'confirm') return
              setState({ deleteFolder: ev.target.checked === true })
            },
          }),
          folderLabel))
        }
      }

      // 插件暂存区位置：一行显示当前路径 +「更改位置…」按钮；点开后在框内直接修改（不需要先删除任何东西）
      if ((current.phase === 'confirm' || current.phase === 'error') && info.exists !== false) {
        if (current.settingsOpen === true) {
          children.push(h('div', { key: 'trash-settings', className: 'pd-trashsettings' }, trashSettingsChildren(current, true)))
        } else {
          children.push(h('div', { key: 'trashbar', className: 'pd-trashbar' },
            h('span', { key: 'path', className: 'pd-trashpath', title: current.trashDir || '' }, '插件暂存区：' + (current.trashDir || '（默认位置）')),
            h('button', { key: 'edit', type: 'button', className: 'pd-btn pd-btn-small', disabled: working, onClick: function () { openTrashSettings() } }, '更改位置…')
          ))
        }
      }

      var actions = []
      if (current.settingsOpen !== true) {
        if (statusText) actions.push(h('span', { key: 'status', className: 'pd-status', role: 'status' }, statusText))
        actions.push(h('button', {
          key: 'cancel', type: 'button', className: 'pd-btn', autoFocus: true, disabled: working,
          onClick: function () { if (!working) closeDialog() },
        }, current.phase === 'error' ? '关闭' : '取消'))
        if (current.phase === 'error') {
          actions.push(h('button', {
            key: 'retry', type: 'button', className: 'pd-btn pd-btn-danger', onClick: function () { retryDelete() },
          }, '重试'))
        } else if (current.phase !== 'load-error') {
          actions.push(h('button', {
            key: 'confirm', type: 'button', className: 'pd-btn pd-btn-danger', disabled: !canConfirm,
            onClick: function () { confirmDelete() },
          }, confirmLabel))
        }
        children.push(h('div', { key: 'actions', className: 'pd-actions' }, actions))
      }

      return h('div', {
        className: 'pd-mask',
        onMouseDown: function (ev) {
          if (ev.target === ev.currentTarget && getState().phase !== 'working') closeDialog()
        },
      }, h('div', {
        className: 'pd-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title,
      }, children))
    }

    /* ───────────────────────── 客户端插件入口 ───────────────────────── */

    var inject = ['slots', 'contextMenus']

    function apply(ctx) {
      hostCtx = ctx
      var styleTag = mountStyle()
      ctx.effect(function () {
        return function () {
          if (styleTag) styleTag.remove()
          hostCtx = null
        }
      }, 'dsh-purge-delete: styles')

      ctx.slots.inject('shell.overlay', function () {
        return ctx.slots.register({ name: 'shell.overlay', id: 'purge-delete-overlay', order: 60 }, function () {
          return h(Dialog, null)
        })
      })

      // 会话菜单：彻底删除会话（仅作用于当前会话；当前正在对话的会话置灰）
      ctx.effect(function () {
        return ctx.contextMenus.register({
          id: 'purge-delete.session',
          target: 'session',
          order: 700,
          resolve: function (target) {
            var sid = String(target && target.sessionId ? target.sessionId : '')
            var title = String(target && target.displayTitle ? target.displayTitle : '')
            var isCurrent = sid !== '' && currentSessionId() === sid
            return [{
              id: 'purgeDeleteSession',
              label: isCurrent ? '彻底删除会话（当前会话不可删除）' : '彻底删除会话',
              danger: true,
              separatorBefore: true,
              afterContent: true,
              disabled: isCurrent || sid === '',
              run: function () {
                if (isCurrent || sid === '') return
                openDialog('session', { id: sid, title: title })
              },
            }]
          },
        })
      }, 'dsh-purge-delete: session menu action')

      // 工作区菜单：彻底删除工作区（整个工作区及其全部会话）
      ctx.effect(function () {
        return ctx.contextMenus.register({
          id: 'purge-delete.workspace',
          target: 'workspace',
          order: 400,
          resolve: function (target) {
            var wid = String(target && target.workspaceId ? target.workspaceId : '')
            return [{
              id: 'purgeDeleteWorkspace',
              label: '彻底删除工作区',
              danger: true,
              separatorBefore: true,
              disabled: wid === '',
              run: function () {
                if (wid === '') return
                openDialog('workspace', {
                  id: wid,
                  title: String(target && target.displayTitle ? target.displayTitle : ''),
                  path: String(target && target.path ? target.path : ''),
                })
              },
            }]
          },
        })
      }, 'dsh-purge-delete: workspace menu action')

      // 菜单入口：会话菜单 / 工作区菜单均可打开「暂存区设置」面板（无需先触发删除）
      ctx.effect(function () {
        return ctx.contextMenus.register({
          id: 'purge-delete.settings.session',
          target: 'session',
          order: 710,
          resolve: function () {
            return [{
              id: 'purgeDeleteSettings',
              label: '彻底删除：暂存区与清理中心…',
              danger: false,
              separatorBefore: false,
              afterContent: true,
              run: function () { openSettingsDialog() },
            }]
          },
        })
      }, 'dsh-purge-delete: session menu settings')

      ctx.effect(function () {
        return ctx.contextMenus.register({
          id: 'purge-delete.settings.workspace',
          target: 'workspace',
          order: 410,
          resolve: function () {
            return [{
              id: 'purgeDeleteSettings',
              label: '彻底删除：暂存区与清理中心…',
              danger: false,
              separatorBefore: false,
              run: function () { openSettingsDialog() },
            }]
          },
        })
      }, 'dsh-purge-delete: workspace menu settings')
    }

    exports.name = PLUGIN_ID
    exports.inject = inject
    exports.apply = apply
    exports.__internals = {
      getState: getState,
      openDialog: openDialog,
      confirmDelete: confirmDelete,
      retryDelete: retryDelete,
      closeDialog: closeDialog,
      openSettingsDialog: openSettingsDialog,
      loadTrashEntries: loadTrashEntries,
      restoreTrashItem: restoreTrashItem,
      _setState: setState,
      _reset: function () { TOKEN = ''; state = IDLE; seq += 1 },
      errorLines: errorLines,
      summaryRows: summaryRows,
      formatBytes: formatBytes,
      formatRemaining: formatRemaining,
      shortId: shortId,
    }
    return module.exports
  },
})