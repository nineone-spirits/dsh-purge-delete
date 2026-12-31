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
      retentionDays: 7,
      trashDir: '', settingsOpen: false, settingsInput: '', settingsSaving: false, settingsError: null, settingsSaved: '',
      trashEntries: [], trashLoading: false, trashError: null, restoreBusyId: '', restoreMessage: '', restoreConflict: null,
      cleanupStats: null,
      cleanupScan: null, cleanupScanLoading: false, cleanupScanError: null, selectedCleanup: {},
      cleanupBusy: false, cleanupReport: null, cleanupError: null,
      retentionInput: '7', maxBytesMBInput: '0', autoCleanOnStartup: true,
      cleanupSettingsSaving: false, cleanupSettingsError: null, cleanupSettingsMessage: '',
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
      if (diff <= 0) return '已过期，可在清理中心清理'
      var totalMinutes = Math.max(1, Math.floor(diff / 60000))
      var days = Math.floor(totalMinutes / 1440)
      var hours = Math.floor((totalMinutes % 1440) / 60)
      var minutes = totalMinutes % 60
      if (days > 0) return '保留剩余 ' + days + ' 天' + (hours > 0 ? ' ' + hours + ' 小时' : '')
      if (hours > 0) return '保留剩余 ' + hours + ' 小时' + (minutes > 0 ? ' ' + minutes + ' 分钟' : '')
      return '保留剩余 ' + minutes + ' 分钟'
    }

    function bytesToMBInput(bytes) {
      if (typeof bytes !== 'number' || !isFinite(bytes) || bytes <= 0) return '0'
      var mb = bytes / 1048576
      return mb >= 10 ? String(Math.round(mb)) : String(Number(mb.toFixed(1)))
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
      setState(Object.assign({}, IDLE, {
        open: true, kind: kind, targetId: target.id, targetTitle: target.title || '', targetPath: target.path || '',
        phase: 'loading', settingsOpen: false,
      }))
      apiGet('/inspect', { kind: kind, id: target.id }).then(function (data) {
        if (mine !== seq || !getState().open) return
        if (!data || data.ok !== true) {
          setState({ phase: 'load-error', error: { message: (data && data.message) || '读取目标信息失败' } })
          return
        }
        setState({
          phase: 'confirm',
          info: data.info || null,
          retentionDays: data.info && typeof data.info.retentionDays === 'number' ? data.info.retentionDays : 7,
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
      setState(Object.assign({}, IDLE, {
        open: true, kind: 'settings', phase: 'loading', settingsOpen: true, trashLoading: true,
      }))
      apiGet('/trash').then(function (data) {
        if (mine !== seq || !getState().open) return
        if (!data || data.ok !== true) {
          setState({ phase: 'load-error', trashLoading: false, error: { message: (data && data.message) || '读取暂存区配置失败' } })
          return
        }
        var dir = typeof data.trashDir === 'string' ? data.trashDir : ''
        var entries = Array.isArray(data.entries) ? data.entries : []
        var cfg = data.config && typeof data.config === 'object' ? data.config : {}
        var days = typeof cfg.retentionDays === 'number' ? cfg.retentionDays : 7
        var maxMB = typeof cfg.maxBytes === 'number' && cfg.maxBytes > 0 ? bytesToMBInput(cfg.maxBytes) : '0'
        setState({
          phase: 'confirm', trashDir: dir, settingsInput: dir, trashEntries: entries, trashLoading: false,
          cleanupStats: data.stats && typeof data.stats === 'object' ? data.stats : null,
          retentionDays: days, retentionInput: String(days),
          maxBytesMBInput: maxMB, autoCleanOnStartup: cfg.autoCleanOnStartup !== false,
        })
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
        var patch = {
          trashLoading: false,
          trashError: null,
          trashEntries: Array.isArray(data.entries) ? data.entries : [],
          trashDir: typeof data.trashDir === 'string' ? data.trashDir : getState().trashDir,
        }
        if (data.stats && typeof data.stats === 'object') patch.cleanupStats = data.stats
        setState(patch)
      }).catch(function (err) {
        if (mine !== seq || !getState().open) return
        setState({ trashLoading: false, trashError: { code: 'network', message: '无法连接宿主插件接口：' + (err && err.message ? err.message : String(err)) } })
      })
    }

    function restoreTrashItem(entry, onConflict) {
      var s = getState()
      if (!s.open || s.restoreBusyId) return
      var entryId = entry && typeof entry.entryId === 'string' ? entry.entryId : ''
      if (entryId === '') return
      var reqBody = { entryId: entryId, confirm: true }
      if (typeof onConflict === 'string' && onConflict !== '') reqBody.onConflict = onConflict
      setState({ restoreBusyId: entryId, trashError: null, restoreMessage: '', restoreConflict: null })
      apiPost('/restore-trash', reqBody).then(function (result) {
        var cur = getState()
        if (!cur.open) return
        if (result && result.ok === true) {
          var remaining = (cur.trashEntries || []).filter(function (item) { return item.entryId !== entryId })
          setState({
            restoreBusyId: '', trashError: null, restoreConflict: null,
            restoreMessage: result.message || '已恢复',
            trashEntries: result.remaining && result.remaining > 0 ? cur.trashEntries : remaining,
          })
          notify(result.message || '已恢复', true)
          if (result.remaining && result.remaining > 0) loadTrashEntries()
          else if (result.backupDir) loadTrashEntries()
          return
        }
        if (result && result.code === 'restore-conflict' && Array.isArray(result.conflicts) && result.conflicts.length > 0) {
          setState({
            restoreBusyId: '', trashError: null, restoreMessage: '',
            restoreConflict: {
              entry: entry,
              conflicts: result.conflicts,
              message: result.message || '原路径已存在同名文件或目录',
            },
          })
          loadTrashEntries()
          return
        }
        setState({ restoreBusyId: '', trashError: result || { message: '恢复失败' }, restoreConflict: null })
      }).catch(function (err) {
        if (!getState().open) return
        setState({ restoreBusyId: '', trashError: { code: 'network', message: '请求宿主失败：' + (err && err.message ? err.message : String(err)) } })
      })
    }

    /* ───────────────────────── 清理中心：一键体检 / 清理 / 清理设置 / 打开文件夹 ───────────────────────── */

    function runCleanupScan(silent) {
      var s = getState()
      if (!s.open || s.cleanupScanLoading === true) return
      setState({ cleanupScanLoading: true, cleanupScanError: null })
      apiGet('/cleanup/scan').then(function (data) {
        var cur = getState()
        if (!cur.open) return
        if (!data || data.ok !== true) {
          setState({ cleanupScanLoading: false, cleanupScanError: data || { message: '扫描可清理项失败' } })
          return
        }
        var selected = {}
        var categories = Array.isArray(data.categories) ? data.categories : []
        categories.forEach(function (cat) {
          if (cat && cat.safe === true && (cat.count || 0) > 0) selected[cat.id] = true
        })
        setState({
          cleanupScanLoading: false, cleanupScanError: null,
          cleanupScan: data, selectedCleanup: selected,
          cleanupReport: silent === true ? cur.cleanupReport : null,
        })
      }).catch(function (err) {
        if (!getState().open) return
        setState({ cleanupScanLoading: false, cleanupScanError: { code: 'network', message: '扫描失败：' + (err && err.message ? err.message : String(err)) } })
      })
    }

    function toggleCleanupCategory(id, checked) {
      var cur = getState()
      var next = Object.assign({}, cur.selectedCleanup || {})
      if (checked === true) next[id] = true
      else delete next[id]
      setState({ selectedCleanup: next })
    }

    function cleanupSelection() {
      var cur = getState()
      var selectedMap = cur.selectedCleanup || {}
      var categories = cur.cleanupScan && Array.isArray(cur.cleanupScan.categories) ? cur.cleanupScan.categories : []
      var ids = []
      var bytes = 0
      categories.forEach(function (cat) {
        if (cat && selectedMap[cat.id] === true && (cat.count || 0) > 0) {
          ids.push(cat.id)
          bytes += typeof cat.bytes === 'number' ? cat.bytes : 0
        }
      })
      return { ids: ids, bytes: bytes }
    }

    function runCleanup() {
      var cur = getState()
      if (!cur.open || cur.cleanupBusy === true) return
      var selection = cleanupSelection()
      if (selection.ids.length === 0) {
        setState({ cleanupError: { code: 'bad-request', message: '请先勾选要清理的项目' } })
        return
      }
      setState({ cleanupBusy: true, cleanupError: null, cleanupReport: null })
      apiPost('/cleanup', { confirm: true, categories: selection.ids }).then(function (result) {
        var now = getState()
        if (!now.open) return
        if (result && typeof result.cleanedAt === 'number') {
          var failedCount = Array.isArray(result.failures) ? result.failures.length : 0
          var summary = '清理完成：释放 ' + formatBytes(result.freedBytes || 0)
            + '；清理过期暂存 ' + ((result.cleaned && result.cleaned.expiredTrash) || 0) + ' 条'
            + '、空目录 ' + ((result.cleaned && result.cleaned.emptyDirs) || 0) + ' 个'
            + '、无主缓存 ' + ((result.cleaned && result.cleaned.orphanCaches) || 0) + ' 个'
            + '、补删残留 ' + ((result.cleaned && result.cleaned.pendingWorkspaces) || 0) + ' 个'
          setState({
            cleanupBusy: false, cleanupReport: result,
            cleanupError: failedCount > 0 ? { code: 'cleanup-partial', message: summary + '；但有 ' + failedCount + ' 项失败：' + (result.failures || []).map(function (f) { return f.message || f.category || '' }).join('；') } : null,
            cleanupScan: null, selectedCleanup: {},
          })
          notify(summary, true)
          loadTrashEntries()
          return
        }
        setState({ cleanupBusy: false, cleanupError: result || { message: '清理失败' } })
      }).catch(function (err) {
        if (!getState().open) return
        setState({ cleanupBusy: false, cleanupError: { code: 'network', message: '清理请求失败：' + (err && err.message ? err.message : String(err)) } })
      })
    }

    function setCleanupInput(field, value) {
      var patch = { cleanupSettingsError: null, cleanupSettingsMessage: '' }
      if (field === 'retentionDays') patch.retentionInput = String(value)
      else if (field === 'maxBytesMB') patch.maxBytesMBInput = String(value)
      else if (field === 'autoCleanOnStartup') patch.autoCleanOnStartup = value === true
      setState(patch)
    }

    function saveCleanupSettings() {
      var cur = getState()
      if (!cur.open || cur.cleanupSettingsSaving === true) return
      var days = Number(String(cur.retentionInput || '').trim())
      if (!isFinite(days) || Math.floor(days) !== days || days < 1 || days > 30) {
        setState({ cleanupSettingsError: { code: 'bad-request', message: '保留天数必须是 1–30 的整数' }, cleanupSettingsMessage: '' })
        return
      }
      var mbRaw = String(cur.maxBytesMBInput || '').trim()
      var mb = mbRaw === '' ? 0 : Number(mbRaw)
      if (!isFinite(mb) || mb < 0) {
        setState({ cleanupSettingsError: { code: 'bad-request', message: '容量上限必须是非负数字（MB，0 表示不限）' }, cleanupSettingsMessage: '' })
        return
      }
      setState({ cleanupSettingsSaving: true, cleanupSettingsError: null, cleanupSettingsMessage: '' })
      apiPost('/settings', {
        confirm: true,
        retentionDays: days,
        maxBytes: Math.round(mb * 1048576),
        autoCleanOnStartup: cur.autoCleanOnStartup === true,
      }).then(function (result) {
        var now = getState()
        if (!now.open) return
        if (result && result.ok === true) {
          var cfg = result.config || {}
          var savedDays = typeof cfg.retentionDays === 'number' ? cfg.retentionDays : days
          var savedMax = typeof cfg.maxBytes === 'number' && cfg.maxBytes > 0 ? bytesToMBInput(cfg.maxBytes) : '0'
          var msg = '清理设置已保存：保留 ' + savedDays + ' 天，容量上限 ' + (cfg.maxBytes > 0 ? savedMax + ' MB' : '不限') + '，启动自动清理' + (cfg.autoCleanOnStartup !== false ? '已开启' : '已关闭')
          if (typeof result.updatedEntries === 'number' && result.updatedEntries > 0) msg += '（已更新 ' + result.updatedEntries + ' 个暂存条目的到期时间）'
          setState({
            cleanupSettingsSaving: false, cleanupSettingsError: null, cleanupSettingsMessage: msg,
            retentionDays: savedDays, retentionInput: String(savedDays), maxBytesMBInput: savedMax,
            autoCleanOnStartup: cfg.autoCleanOnStartup !== false,
          })
          notify(msg, true)
          loadTrashEntries()
          return
        }
        setState({ cleanupSettingsSaving: false, cleanupSettingsError: result || { message: '保存清理设置失败' } })
      }).catch(function (err) {
        if (!getState().open) return
        setState({ cleanupSettingsSaving: false, cleanupSettingsError: { code: 'network', message: '保存清理设置失败：' + (err && err.message ? err.message : String(err)) } })
      })
    }

    function openFolder(target) {
      apiPost('/open-folder', { target: target }).then(function (result) {
        if (result && result.ok === true) {
          notify(target === 'recycle' ? '已打开系统回收站' : '已打开插件暂存区文件夹', true)
        } else {
          notify((result && result.message) || '打开文件夹失败', false)
        }
      }).catch(function (err) {
        notify('打开文件夹失败：' + (err && err.message ? err.message : String(err)), false)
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
      var days = typeof opts.retentionDays === 'number' && opts.retentionDays > 0 ? opts.retentionDays : 7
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
        rows.push({ text: '删除范围：该会话的日志目录与投影缓存移入插件暂存区（保留 ' + days + ' 天，可恢复），并移除其在工作区注册表中的记录', dim: true })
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
      if (info.git && info.git.isRepo === true) {
        if (info.git.available === false) {
          rows.push({ text: 'Git 检查：无法读取仓库状态（' + (info.git.reason || '未知原因') + '），删除前请自行确认已提交', dim: true })
        } else if (info.git.dirty === true || (info.git.ahead || 0) > 0) {
          var gitBits = []
          if ((info.git.changedCount || 0) > 0) gitBits.push('未提交/未跟踪改动 ' + info.git.changedCount + ' 处（其中未跟踪 ' + (info.git.untrackedCount || 0) + ' 个）')
          if ((info.git.ahead || 0) > 0) gitBits.push('领先远端 ' + info.git.ahead + ' 个提交')
          rows.push({ text: 'Git 警告：该工作区是 Git 仓库，' + gitBits.join('，') + '；删除前请确认已提交或另行备份', danger: true })
        } else {
          rows.push({ text: 'Git 检查：工作区干净（无未提交改动，也无需推送的提交）', dim: true })
        }
      }
      rows.push({ text: '将删除：该工作区及其 ' + info.sessionCount + ' 个会话的日志与投影缓存（约 ' + formatBytes(info.logBytes) + '，移入插件暂存区保留 ' + days + ' 天）' })
      var flags = []
      if (info.archivedCount > 0) flags.push('已归档 ' + info.archivedCount + ' 个')
      if (info.activeCount > 0) flags.push('运行中 ' + info.activeCount + ' 个（将先停止）')
      if (flags.length > 0) rows.push({ text: '会话构成：' + flags.join('、'), dim: true })
      rows.push({ text: '删除范围：经宿主注册表移除整个工作区注册项，并把其全部会话的日志目录与投影缓存移入插件暂存区（保留 ' + days + ' 天，可恢复）', dim: true })
      if (opts.deleteFolder === true) {
        rows.push({ text: '同时删除：工作区文件夹 ' + folderPath + ' 及其中的所有文件' + (folderDesc !== '' ? '（' + folderDesc + '）' : '') + ' → 移入系统回收站，可在回收站中还原', danger: true })
        if (typeof folderInfo.sizeBytes === 'number') {
          rows.push({ text: '释放空间：会话日志与缓存 ' + formatBytes(info.logBytes || 0) + ' 立即释放（在插件暂存区保留 ' + days + ' 天）；工作区文件夹 ' + formatBytes(folderInfo.sizeBytes) + ' 移入回收站，清空回收站后才真正释放' })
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
      if (current.restoreConflict) {
        var conflict = current.restoreConflict
        var conflictBusy = current.restoreBusyId !== ''
        out.push(h('div', { key: 'tconflict', className: 'pd-trashsettings' },
          h('div', { className: 'pd-trashlabel', role: 'alert' }, '原路径已存在同名文件或目录（' + ((conflict.conflicts && conflict.conflicts.length) || 1) + ' 项），请选择恢复方式：'),
          h('div', { className: 'pd-settings-actions' },
            h('button', { type: 'button', className: 'pd-btn pd-btn-small', disabled: conflictBusy, onClick: function () { restoreTrashItem(conflict.entry, 'skip') } }, '跳过冲突项'),
            h('button', { type: 'button', className: 'pd-btn pd-btn-small', disabled: conflictBusy, onClick: function () { restoreTrashItem(conflict.entry, 'backup') } }, '恢复到备份目录'),
            h('button', { type: 'button', className: 'pd-btn pd-btn-small pd-btn-primary', disabled: conflictBusy, onClick: function () { restoreTrashItem(conflict.entry, 'rename') } }, '自动重命名恢复')
          )))
      }
      if (current.trashLoading) {
        out.push(h('div', { key: 'tloading', className: 'pd-empty' }, '正在读取暂存区记录…'))
        return out
      }
      var entries = Array.isArray(current.trashEntries) ? current.trashEntries : []
      if (entries.length === 0) {
        var keepDays = typeof current.retentionDays === 'number' ? current.retentionDays : 7
        out.push(h('div', { key: 'tempty', className: 'pd-empty' }, '暂存区为空。彻底删除的会话 / 工作区数据会在这里保留 ' + keepDays + ' 天，可随时恢复。'))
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
            disabled: anyBusy || current.settingsSaving === true || current.cleanupBusy === true,
            onClick: function () { restoreTrashItem(entry) },
          }, busy ? '恢复中…' : '恢复'))
      })))
      return out
    }

    function cleanupCenterChildren(current) {
      var out = []
      var scanBusy = current.cleanupScanLoading === true
      var cleanupBusy = current.cleanupBusy === true
      out.push(h('div', { key: 'cleanup-head', className: 'pd-trash-head' },
        h('h3', { className: 'pd-title' }, '清理中心 2.0 · 一键体检'),
        h('button', {
          type: 'button', className: 'pd-btn pd-btn-small',
          disabled: scanBusy || cleanupBusy || current.restoreBusyId !== '',
          onClick: function () { runCleanupScan(false) },
        }, scanBusy ? '扫描中…' : '扫描可清理项')))
      if (current.cleanupScanError) {
        var scanLines = errorLines(current.cleanupScanError)
        out.push(h('div', { key: 'scan-err', className: 'pd-error', role: 'alert' }, (scanLines.length > 0 ? scanLines : ['扫描失败']).map(function (line, i) {
          return h('div', { key: 'se' + i }, line)
        })))
      }
      if (current.cleanupReport) {
        var rep = current.cleanupReport
        var cl = rep.cleaned || {}
        out.push(h('div', { key: 'cleanup-report', className: 'pd-saved', role: 'status' },
          '上次清理已释放 ' + formatBytes(rep.freedBytes || 0) + '（过期暂存 ' + (cl.expiredTrash || 0) + ' 条、空目录 ' + (cl.emptyDirs || 0) + ' 个、无主缓存 ' + (cl.orphanCaches || 0) + ' 个、补删残留 ' + (cl.pendingWorkspaces || 0) + ' 个）'))
      }
      if (current.cleanupError) {
        var cleanupLines = errorLines(current.cleanupError)
        out.push(h('div', { key: 'cleanup-err', className: 'pd-error', role: 'alert' }, (cleanupLines.length > 0 ? cleanupLines : ['清理失败']).map(function (line, i) {
          return h('div', { key: 'ce' + i }, line)
        })))
      }
      var scan = current.cleanupScan
      if (scan && Array.isArray(scan.categories)) {
        var selected = current.selectedCleanup || {}
        var selection = cleanupSelection()
        var cats = scan.categories.filter(function (cat) { return cat && cat.count > 0 })
        out.push(h('div', { key: 'cleanup-scan', className: 'pd-trashsettings' },
          h('div', { className: 'pd-trashlabel' }, cats.length > 0
            ? '可清理项（安全项已默认勾选；空目录清理只删除 DSH 数据目录内的空目录，不会触碰工作区文件）'
            : '没有发现可清理项，暂存区和会话目录都很干净。'),
          cats.map(function (cat) {
            var isBusy = cleanupBusy || current.restoreBusyId !== '' || current.settingsSaving === true
            return h('label', { key: cat.id, className: 'pd-check' + (cat.safe === false ? ' pd-check-blocked' : '') },
              h('input', {
                type: 'checkbox',
                checked: selected[cat.id] === true,
                disabled: isBusy,
                onChange: function (ev) { toggleCleanupCategory(cat.id, ev.target.checked === true) },
              }),
              cat.title + ' · ' + cat.count + ' 项' + (cat.bytes > 0 ? ' · ' + formatBytes(cat.bytes) : '') + (cat.safe === false ? '（需显式确认，恢复中断的工作区删除）' : ''))
          }),
          cats.length > 0 ? h('div', { className: 'pd-settings-actions' },
            h('button', {
              type: 'button', className: 'pd-btn pd-btn-small pd-btn-primary',
              disabled: cleanupBusy || current.restoreBusyId !== '' || current.settingsSaving === true || selection.ids.length === 0,
              onClick: function () { runCleanup() },
            }, cleanupBusy ? '清理中…' : '一键清理' + (selection.ids.length > 0 ? '（' + selection.ids.length + ' 类' + (selection.bytes > 0 ? '，释放 ' + formatBytes(selection.bytes) : '') + '）' : ''))) : null
        ))
      }
      return out
    }

    function cleanupSettingsChildren(current) {
      var saving = current.cleanupSettingsSaving === true
      var busy = current.settingsSaving === true || current.restoreBusyId !== '' || current.cleanupBusy === true
      var children = [
        h('div', { key: 'label', className: 'pd-trashlabel' }, '清理设置（保留天数、容量上限、启动时自动清理）'),
        h('label', { key: 'days-row', className: 'pd-trashlabel' }, '保留天数（1–30 天，修改后同步更新已有条目的到期时间）'),
        h('input', {
          key: 'days', type: 'number', min: 1, max: 30, className: 'pd-input', value: current.retentionInput || '7',
          disabled: saving || busy, onChange: function (ev) { setCleanupInput('retentionDays', ev.target.value) },
        }),
        h('label', { key: 'max-row', className: 'pd-trashlabel' }, '暂存区容量上限（MB，0 表示不限；超出后从最旧条目开始清理）'),
        h('input', {
          key: 'max', type: 'number', min: 0, inputMode: 'decimal', className: 'pd-input', value: current.maxBytesMBInput || '0',
          placeholder: '0', disabled: saving || busy,
          onChange: function (ev) { setCleanupInput('maxBytesMB', ev.target.value) },
        }),
        h('label', { key: 'auto', className: 'pd-check' },
          h('input', {
            type: 'checkbox', checked: current.autoCleanOnStartup !== false,
            disabled: saving || busy,
            onChange: function (ev) { setCleanupInput('autoCleanOnStartup', ev.target.checked === true) },
          }),
          '启动 DSH 时自动清理已过期的暂存条目'),
      ]
      if (current.cleanupSettingsError) {
        var lines = errorLines(current.cleanupSettingsError)
        children.push(h('div', { key: 'err', className: 'pd-error', role: 'alert' }, (lines.length > 0 ? lines : ['保存清理设置失败']).map(function (line, i) {
          return h('div', { key: 'cse' + i }, line)
        })))
      }
      if (current.cleanupSettingsMessage) {
        children.push(h('div', { key: 'saved', className: 'pd-saved', role: 'status' }, current.cleanupSettingsMessage))
      }
      children.push(h('div', { key: 'acts', className: 'pd-settings-actions' },
        h('button', {
          type: 'button', className: 'pd-btn pd-btn-small pd-btn-primary',
          disabled: saving || busy,
          onClick: function () { saveCleanupSettings() },
        }, saving ? '保存中…' : '保存清理设置')))
      return children
    }

    function settingsBusy(current) {
      return current.settingsSaving === true || current.restoreBusyId !== ''
        || current.cleanupBusy === true || current.cleanupSettingsSaving === true
    }

    function renderSettingsDialog(current) {
      var children = []
      var busy = settingsBusy(current)
      children.push(h('h2', { key: 'title', className: 'pd-title' }, '彻底删除 · 暂存区与清理中心'))
      if (current.phase === 'loading') {
        children.push(h('div', { key: 'rows', className: 'pd-rows' }, h('div', { className: 'pd-row pd-row-dim' }, '正在读取暂存区配置…')))
      } else if (current.phase === 'load-error') {
        var lines = errorLines(current.error)
        children.push(h('div', { key: 'err', className: 'pd-error', role: 'alert' }, (lines.length > 0 ? lines : ['读取暂存区配置失败']).map(function (line, i) {
          return h('div', { key: 'e' + i }, line)
        })))
      } else {
        var stats = current.cleanupStats
        var keepDays = typeof current.retentionDays === 'number' ? current.retentionDays : 7
        var statText = ''
        if (stats) {
          statText = '当前占用 ' + formatBytes(stats.currentBytes || 0) + '（' + (stats.entryCount || 0) + ' 条）· 累计已释放 ' + formatBytes(stats.freedBytes || 0) + (stats.purgedEntries ? ' · 累计清理 ' + stats.purgedEntries + ' 项' : '')
        }
        children.push(h('div', { key: 'desc', className: 'pd-rows' },
          h('div', { className: 'pd-row' }, '当前暂存区：' + (current.trashDir || '（默认位置）')),
          statText ? h('div', { key: 'stats', className: 'pd-row pd-row-dim' }, statText) : null,
          h('div', { className: 'pd-row pd-row-dim' }, '彻底删除的会话日志与投影缓存会在这里保留 ' + keepDays + ' 天，可恢复；放到其他磁盘可避免占用 C 盘空间。')))
        children.push(h('div', { key: 'cleanup-center' }, cleanupCenterChildren(current)))
        children.push(h('div', { key: 'trash-head', className: 'pd-trash-head' },
          h('h3', { className: 'pd-title' }, '暂存区记录（' + keepDays + ' 天内可恢复）'),
          h('button', {
            type: 'button', className: 'pd-btn pd-btn-small',
            disabled: current.trashLoading === true || busy,
            onClick: function () { loadTrashEntries() },
          }, '刷新')))
        children.push(h('div', { key: 'trash-list' }, trashListChildren(current)))
        children.push(h('div', { key: 'cleanup-settings', className: 'pd-trashsettings' }, cleanupSettingsChildren(current)))
        children.push(h('div', { key: 'settings', className: 'pd-trashsettings' }, trashSettingsChildren(current, false)))
        children.push(h('div', { key: 'open-folders', className: 'pd-settings-actions' },
          h('button', { key: 'open-recycle', type: 'button', className: 'pd-btn pd-btn-small', disabled: busy, onClick: function () { openFolder('recycle') } }, '打开系统回收站'),
          h('button', { key: 'open-trash', type: 'button', className: 'pd-btn pd-btn-small', disabled: busy, onClick: function () { openFolder('trash') } }, '打开暂存区文件夹')))
      }
      children.push(h('div', { key: 'actions', className: 'pd-actions' },
        h('button', {
          key: 'close', type: 'button', className: 'pd-btn', autoFocus: true, disabled: busy,
          onClick: function () { if (!settingsBusy(getState())) closeDialog() },
        }, '关闭')))
      return h('div', {
        className: 'pd-mask',
        onMouseDown: function (ev) {
          if (ev.target === ev.currentTarget && !settingsBusy(getState())) closeDialog()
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
          if (ev.key === 'Escape' && getState().phase !== 'working' && !settingsBusy(getState())) {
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
      var keepDays = typeof current.retentionDays === 'number' && current.retentionDays > 0 ? current.retentionDays : 7
      var rows = summaryRows(current.kind, info, current.targetTitle, current.targetPath, { deleteFolder: deleteFolder, retentionDays: keepDays })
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
          ? '会话数据移入插件暂存区保留 ' + keepDays + ' 天；工作区文件夹移入系统回收站，清空回收站后无法恢复。'
          : '会话数据移入插件暂存区保留 ' + keepDays + ' 天，到期自动清除，到期后无法恢复。'))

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
          '我已知晓，暂存区 ' + keepDays + ' 天后或清空回收站后不可恢复'))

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
      runCleanupScan: runCleanupScan,
      runCleanup: runCleanup,
      toggleCleanupCategory: toggleCleanupCategory,
      saveCleanupSettings: saveCleanupSettings,
      openFolder: openFolder,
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