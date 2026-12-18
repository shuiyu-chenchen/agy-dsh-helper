/* agy-dsh-helper side panel — frontend (v3.5.2).
 *
 * Pure zero-dependency UI driving the sidecar's HTTP routes:
 *   - 看板 (Dashboard): KPIs, hourly/daily trend chart with click drill-down,
 *     model & workspace rankings, status donut, and action breakdown.
 *   - 记录 (Invocation Log): Every MCP tool call & panel action queryable by
 *     exact date/time range, presets, source, action, status, workspace, model,
 *     and keyword, with expandable inspector, 24h activity strip, and CSV/JSON export.
 *   - 任务 (Jobs): Cross-workspace search/filter + full-pane detail sub-view
 *     with reconstructed tool-call trace, prompt view, and session continuation.
 *   - 派活 (Dispatch): Structured templates, permission pills, session continuation,
 *     known-workspace autocomplete, and Ctrl+Enter fast submit.
 *   - 模型 (Models): Active hero card, provider filter chips, frequent models.
 */

const $ = id => document.getElementById(id)

const state = {
  version: '3.5.2',
  activeTab: 'dashboard',
  workspace: '',
  knownWorkspaces: [],

  // DSH online status + live refresh
  dsh: null,               // last /api/refresh or /api/dsh-status verdict
  dshChecking: false,
  dshAuto: true,           // every DSH_AUTO_MS while the page is visible
  dshAutoTimer: null,
  dshLastAttemptAt: 0,

  // Models
  catalog: null,
  modelSearch: '',
  modelProvider: 'all',
  returnToRunAfterPick: false,

  // Dashboard
  stats: null,
  dashScope: 'all',
  dashRange: 'all',
  dashFrom: '',
  dashTo: '',
  dashMetric: 'tokens',

  // Calls (Invocation Log)
  calls: null,           // last API response
  callItems: [],         // accumulated items for pagination
  callsPreset: 'all',
  callsFrom: '',
  callsTo: '',
  callsSource: 'all',
  callsAction: 'all',
  callsStatus: 'all',
  callsSort: 'newest',
  callsSearch: '',
  callsModel: '',
  callsWorkspace: '',
  callsOffset: 0,
  callsLimit: 40,
  expandedCallIds: new Set(),

  // Jobs
  jobs: [],
  jobsScope: 'workspace',
  jobsState: 'all',
  jobsSearch: '',
  openJobId: null,
  openJobData: null,
  confirmCancelId: null,
  confirmCancelTimer: null,

  // Run form
  runMode: 'workspace-write',
  continueSession: null, // { sessionId, label, cwd }

  pollTimer: null,
}

const DSH_AUTO_MS = 5000

// ---------------------------------------------------------------------------
// Transport, formatters & utilities
// ---------------------------------------------------------------------------

async function call(path, opts = {}) {
  const method = opts.method || 'GET'
  const init = { method }
  if (method !== 'GET') {
    init.headers = { 'content-type': 'application/json' }
    init.body = JSON.stringify(opts.body || {})
  }
  const res = await (method === 'GET' ? fetch(path, init) : window.sidecar.fetch(path, init))
  if (!res.ok) throw new Error(`${method} ${path} → HTTP ${res.status}`)
  return res.json()
}

let toastTimer = null
function toast(msg, bad = false) {
  const el = $('toast')
  el.textContent = msg
  el.className = 'toast' + (bad ? ' bad' : '')
  el.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.hidden = true }, bad ? 5500 : 2500)
}

async function guard(promise, okMsg) {
  try {
    const out = await promise
    if (out && out.ok === false) throw new Error(out.error || '操作失败')
    if (okMsg) toast(okMsg)
    return out
  } catch (e) {
    toast(e.message || String(e), true)
    return null
  }
}

function busy(el, on) {
  if (el) el.disabled = on
}

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
))

async function copyText(text, okMsg = '已复制到剪贴板') {
  const str = String(text ?? '')
  if (!str) return
  try {
    await navigator.clipboard.writeText(str)
    toast(okMsg)
    return
  } catch {}
  try {
    const ta = document.createElement('textarea')
    ta.value = str
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
    toast(okMsg)
  } catch {
    toast('复制失败，请手动选中复制', true)
  }
}

function downloadFile(filename, contentType, content) {
  try {
    const blob = new Blob([content], { type: contentType })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = filename
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 1500)
    toast(`已导出 ${filename}`)
  } catch {
    copyText(content, '浏览器限制下载，已复制导出内容到剪贴板')
  }
}

function pad2(n) { return String(n).padStart(2, '0') }

function toLocalDateStr(d = new Date()) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

function toLocalDateTimeInput(d = new Date()) {
  return `${toLocalDateStr(d)}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

function fmtTime(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function fmtDateTime(ts) {
  if (!ts) return '—'
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return '—'
  return `${toLocalDateStr(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function fmtCompact(n) {
  const num = Number(n || 0)
  if (!Number.isFinite(num)) return '0'
  if (num >= 1_000_000) return (num / 1_000_000).toFixed(num >= 10_000_000 ? 1 : 2).replace(/\.0+$/, '') + 'M'
  if (num >= 10_000) return (num / 1_000).toFixed(1).replace(/\.0$/, '') + 'K'
  if (num >= 1_000) return (num / 1_000).toFixed(2).replace(/0$/, '').replace(/\.$/, '') + 'K'
  return num.toLocaleString('zh-CN')
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const r = s % 60
  if (m < 60) return r ? `${m}m ${r}s` : `${m}m`
  const h = Math.floor(m / 60)
  const rm = m % 60
  return rm ? `${h}h ${rm}m` : `${h}h`
}

function fmtMs(ms) {
  const n = Math.max(0, Math.round(Number(ms || 0)))
  if (n < 1000) return `${n}ms`
  if (n < 60_000) return `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}s`
  return fmtDuration(n / 1000)
}

function fmtRelTime(ts) {
  if (!ts) return '—'
  const diff = Math.max(0, Math.round((Date.now() - ts) / 1000))
  if (diff < 60) return '刚刚'
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`
  return `${Math.floor(diff / 86400)}天前`
}

function friendlyDateHeading(dateStr) {
  const today = toLocalDateStr(new Date())
  const yest = toLocalDateStr(new Date(Date.now() - 86_400_000))
  if (dateStr === today) return `今天 · ${dateStr}`
  if (dateStr === yest) return `昨天 · ${dateStr}`
  return dateStr
}

function shortModelName(m) {
  if (!m) return '桌面默认'
  const parts = String(m).split('/')
  return parts.length > 1 ? parts[parts.length - 1] : m
}

function stateLabel(s) {
  return {
    running: '运行中',
    completed: '已完成',
    ok: '成功',
    failed: '失败',
    error: '异常',
    cancelled: '已中止',
    timeout: '超时',
  }[s] || s
}

function permLabel(p) {
  return {
    'read-only': '只读调研',
    'workspace-write': '可改文件',
    'danger-full-access': '无限制',
  }[p] || p
}

function debounce(fn, ms = 220) {
  let t = null
  return (...a) => {
    clearTimeout(t)
    t = setTimeout(() => fn(...a), ms)
  }
}

function setSegActive(groupId, attr, val) {
  const group = $(groupId)
  if (!group) return
  for (const b of group.querySelectorAll('.seg-btn')) {
    b.classList.toggle('is-on', b.dataset[attr] === val)
  }
}

// ---------------------------------------------------------------------------
// Header & shared workspace datalist
// ---------------------------------------------------------------------------

function updateKnownWsDatalist(list) {
  if (Array.isArray(list) && list.length) {
    state.knownWorkspaces = list
  }
  const dl = $('known-ws-list')
  if (!dl) return
  const uniq = [...new Set([state.workspace, ...state.knownWorkspaces].filter(Boolean))]
  dl.innerHTML = uniq.map(w => `<option value="${esc(w)}">`).join('')
}

// ---------------------------------------------------------------------------
// DSH online status (real HTTP probe via /api/refresh) + live refresh
// ---------------------------------------------------------------------------

function fmtClock(iso) {
  if (!iso) return ''
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

function dshReasonText(reason) {
  return {
    'not-running': '未发现 DeepSeek Harness 进程',
    timeout: '连接超时',
    unreachable: '端口无响应',
    'not-dsh': '端口不是 DSH 服务',
    'invalid-url': '地址无效',
    network: '无法连接本地服务',
  }[reason] || (reason ? `探测失败（${reason}）` : '未连接')
}

function renderDshStatus() {
  const s = state.dsh
  const online = Boolean(s && s.online)
  const checking = state.dshChecking

  const badge = $('badge-dsh')
  if (badge) {
    badge.querySelector('.txt').textContent = checking
      ? 'DSH 检测中'
      : (s ? (online ? 'DSH 在线' : 'DSH 离线') : 'DSH …')
    badge.className = 'badge is-btn ' + (checking ? 'busy' : (s ? (online ? 'dsh-on' : 'dsh-off') : ''))
    badge.title = s
      ? (online
        ? `DSH 在线 · ${s.url} · 响应 ${s.latencyMs ?? '?'} ms · 点击立即刷新`
        : `DSH 离线：${dshReasonText(s.reason)} · 点击立即刷新`)
      : '点击检测本机 DeepSeek Harness 是否在线'
  }

  const bar = $('dsh-bar')
  if (bar) {
    bar.className = 'dsh-bar ' + (checking ? 'is-checking' : (online ? 'is-online' : (s ? 'is-offline' : '')))
  }
  const st = $('dsh-state')
  if (st) {
    st.textContent = checking
      ? '正在检测 DSH…'
      : (online ? 'DSH 在线' : (s ? 'DSH 离线' : '等待检测'))
  }
  const meta = $('dsh-meta')
  if (meta) {
    if (checking) {
      meta.textContent = '正在探测本机 DSH 服务'
    } else if (online) {
      meta.textContent = `:${s.port} · ${s.latencyMs ?? '?'} ms · ${fmtClock(s.checkedAt)} 更新`
    } else if (s) {
      meta.textContent = `${dshReasonText(s.reason)} · ${fmtClock(s.checkedAt)} 更新`
    } else {
      meta.textContent = ''
    }
    meta.title = s && s.url ? `探测地址 ${s.url}` : (s ? dshReasonText(s.reason) : '')
  }
  const auto = $('dsh-auto')
  if (auto) {
    auto.classList.toggle('is-on', state.dshAuto)
    auto.setAttribute('aria-pressed', state.dshAuto ? 'true' : 'false')
    auto.title = state.dshAuto
      ? `实时刷新已开启：每 ${DSH_AUTO_MS / 1000} 秒自动检测一次（面板不可见时暂停）。点击暂停`
      : `实时刷新已暂停。点击开启（每 ${DSH_AUTO_MS / 1000} 秒自动检测）`
  }
  const btn = $('dsh-refresh')
  if (btn) {
    btn.disabled = checking
    btn.classList.toggle('spinning', checking)
  }
}

let dshRefreshSeq = 0
async function refreshDshStatus({ manual = false } = {}) {
  const seq = ++dshRefreshSeq
  state.dshChecking = true
  state.dshLastAttemptAt = Date.now()
  renderDshStatus()
  let out = null
  try {
    out = await call('/api/refresh', { method: 'POST', body: { forceNew: true } })
  } catch (e) {
    out = { ok: false, online: false, reason: 'network', error: e.message, checkedAt: new Date().toISOString() }
  }
  if (seq !== dshRefreshSeq) return state.dsh
  state.dshChecking = false
  state.dsh = out
  renderDshStatus()
  if (manual) {
    if (out.online) toast(`DSH 在线（:${out.port}，${out.latencyMs ?? '?'} ms）`)
    else toast(`DSH 离线：${dshReasonText(out.reason)}`, true)
  }
  return out
}

function stopDshAuto() {
  clearInterval(state.dshAutoTimer)
  state.dshAutoTimer = null
}

function startDshAuto() {
  stopDshAuto()
  if (!state.dshAuto) return
  state.dshAutoTimer = setInterval(() => {
    if (document.hidden) return
    if (state.dshChecking) return
    refreshDshStatus()
  }, DSH_AUTO_MS)
}

function setDshAuto(on) {
  state.dshAuto = Boolean(on)
  if (state.dshAuto) {
    startDshAuto()
    if (Date.now() - state.dshLastAttemptAt > DSH_AUTO_MS) refreshDshStatus()
  } else {
    stopDshAuto()
  }
  renderDshStatus()
}

function renderHeader() {
  renderDshStatus()

  const running = state.jobs.filter(j => j.state === 'running').length
  const runBadge = $('badge-running')
  if (running > 0) {
    runBadge.hidden = false
    runBadge.querySelector('.txt').textContent = `${running} 运行中`
  } else {
    runBadge.hidden = true
  }

  const jobsPill = $('tab-jobs-count')
  if (state.jobs.length > 0) {
    jobsPill.hidden = false
    jobsPill.textContent = running > 0 ? `${running}/${state.jobs.length}` : fmtCompact(state.jobs.length)
  } else {
    jobsPill.hidden = true
  }

  const callsPill = $('tab-calls-count')
  const callsCount = state.calls?.total ?? state.stats?.summary?.totalCalls ?? 0
  if (callsCount > 0) {
    callsPill.hidden = false
    callsPill.textContent = fmtCompact(callsCount)
  } else {
    callsPill.hidden = true
  }

  const ws = $('badge-ws')
  const w = state.workspace
  ws.textContent = w ? (w.split(/[\\/]/).filter(Boolean).pop() || w) : '未识别工作区'
  ws.title = w ? `${w}（点击复制）` : '还没有工作区记录'
}

// ---------------------------------------------------------------------------
// 1. Dashboard (看板)
// ---------------------------------------------------------------------------

async function loadStats() {
  const q = new URLSearchParams({ scope: state.dashScope, range: state.dashRange })
  if (state.workspace) q.set('cwd', state.workspace)
  if (state.dashRange === 'custom') {
    if (state.dashFrom) q.set('from', state.dashFrom)
    if (state.dashTo) q.set('to', state.dashTo)
  }
  const out = await guard(call('/api/stats?' + q.toString()))
  if (!out) return
  state.stats = out
  if (out.workspace && !state.workspace) state.workspace = out.workspace
  if (out.knownWorkspaces) updateKnownWsDatalist(out.knownWorkspaces)
  renderHeader()
  renderDashboard()
}

function renderDashboard() {
  const data = state.stats
  if (!data) {
    $('dash-meta').textContent = '正在加载统计数据…'
    $('dash-kpis').innerHTML = ''
    return
  }

  const s = data.summary || {}
  const scopeLabel = data.scope === 'workspace'
    ? (data.workspace ? `工作区 ${data.workspace.split(/[\\/]/).filter(Boolean).pop()}` : '当前工作区（未识别）')
    : '全部工作区'
  const rangeMap = { today: '今日', yesterday: '昨日', '7d': '近 7 天', '30d': '近 30 天', month: '本月', all: '全部时间' }
  const rangeLabel = data.range === 'custom'
    ? `${state.dashFrom || '起始'} ~ ${state.dashTo || '现在'}`
    : (rangeMap[data.range] || '全部时间')
  $('dash-meta').innerHTML = `<b>${esc(scopeLabel)}</b> · ${esc(rangeLabel)} · ${esc(fmtTime(data.updatedAt))} 更新`

  renderKpis(s)
  renderTrendChart(data.series || data.daily || [], data.granularity || 'day')
  renderModelUsage(data.byModel || [])
  renderStatusDonut(s)
  renderActionBreakdown(data.byAction || [], s)
  renderWorkspaces(data.byWorkspace || [], data.scope)
  renderRecentActivity(data.recentCalls || [], data.recentJobs || [])
}

function renderKpis(s) {
  const totalTok = Number(s.totalTokens || 0)
  const tokIn = Number(s.tokensIn || 0)
  const tokOut = Number(s.tokensOut || 0)
  const inPct = totalTok > 0 ? Math.round((tokIn / totalTok) * 100) : 50
  const rateText = s.successRate === null || s.successRate === undefined ? '—' : `${s.successRate}%`
  const cacheStr = s.tokensCacheRead > 0 ? ` · 缓存 ${fmtCompact(s.tokensCacheRead)}` : ''

  $('dash-kpis').innerHTML = `
    <div class="kpi clickable" id="kpi-calls-card" title="点击按当前时间范围查看调用明细">
      <div class="kpi-top">
        <span class="kpi-label">插件总调用 / 任务</span>
        <span class="kpi-ico">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M2 12l4-4 3 3 5-6"/></svg>
        </span>
      </div>
      <div class="kpi-val">${fmtCompact(s.totalCalls || 0)} <small>/ ${fmtCompact(s.totalJobs || 0)} 任务</small></div>
      <div class="kpi-sub">MCP ${s.mcpTotal || 0} · 面板 ${s.panelTotal || 0}${s.runningJobs ? ` · ${s.runningJobs} 运行中` : ''}</div>
    </div>

    <div class="kpi k-tokens">
      <div class="kpi-top">
        <span class="kpi-label">Token 总用量</span>
        <span class="kpi-ico">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v6M5.5 8h5"/></svg>
        </span>
      </div>
      <div class="kpi-val">${fmtCompact(totalTok)}</div>
      <div class="kpi-sub">入 ${fmtCompact(tokIn)} · 出 ${fmtCompact(tokOut)}${cacheStr}</div>
      <div class="split-bar" title="输入 ${inPct}% / 输出 ${100 - inPct}%">
        <span class="in" style="width:${inPct}%"></span>
        <span class="out" style="width:${100 - inPct}%"></span>
      </div>
    </div>

    <div class="kpi k-rate">
      <div class="kpi-top">
        <span class="kpi-label">任务成功率</span>
        <span class="kpi-ico">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-6.5"/></svg>
        </span>
      </div>
      <div class="kpi-val">${esc(rateText)}</div>
      <div class="kpi-sub">完成 ${s.completedJobs || 0} · 失败 ${(s.failedJobs || 0) + (s.timeoutJobs || 0)} · 中止 ${s.cancelledJobs || 0}</div>
    </div>

    <div class="kpi k-time">
      <div class="kpi-top">
        <span class="kpi-label">平均耗时 / 步数</span>
        <span class="kpi-ico">
          <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="8" cy="8" r="5.5"/><path d="M8 4.8v3.4l2.2 1.4"/></svg>
        </span>
      </div>
      <div class="kpi-val">${fmtDuration(s.avgDurationSec || 0)}</div>
      <div class="kpi-sub">共 ${fmtCompact(s.totalSteps || 0)} 步 · 工具调用 ${fmtCompact(s.totalToolCalls || 0)} 次</div>
    </div>
  `

  const kpiCalls = $('kpi-calls-card')
  if (kpiCalls) {
    kpiCalls.onclick = () => drillToCalls({ syncDashRange: true })
  }
}

function niceYMax(rawMax) {
  if (rawMax <= 3) return 3
  if (rawMax <= 6) return 6
  const roughStep = (rawMax * 1.12) / 3
  const mag = 10 ** Math.floor(Math.log10(roughStep))
  const norm = roughStep / mag
  const nice = norm <= 1 ? 1 : (norm <= 1.5 ? 1.5 : (norm <= 2 ? 2 : (norm <= 2.5 ? 2.5 : (norm <= 3 ? 3 : (norm <= 5 ? 5 : 10)))))
  return Math.round(nice * mag * 3)
}

function renderTrendChart(series, granularity) {
  const host = $('dash-trend-chart')
  const tip = $('dash-tooltip')
  const legend = $('dash-trend-legend')
  const sub = $('dash-trend-sub')
  const metric = state.dashMetric
  const unitText = granularity === 'hour' ? '24 小时分布（点击柱条钻取）' : `按日趋势 · ${series.length} 天（点击柱条钻取）`

  if (metric === 'tokens') {
    const sumTok = series.reduce((a, d) => a + (d.totalTokens || 0), 0)
    sub.textContent = `${unitText} · 合计 ${fmtCompact(sumTok)} tok`
    legend.innerHTML = `
      <span class="legend-item"><i class="legend-sw" style="background:var(--primary,#4d6bfe)"></i>输入 Token</span>
      <span class="legend-item"><i class="legend-sw" style="background:var(--accent2)"></i>输出 Token</span>
    `
  } else {
    const sumJobs = series.reduce((a, d) => a + (d.jobs || 0), 0)
    const sumCalls = series.reduce((a, d) => a + (d.calls || 0), 0)
    sub.textContent = `${unitText} · ${sumCalls} 次调用 / ${sumJobs} 次任务`
    legend.innerHTML = `
      <span class="legend-item"><i class="legend-sw" style="background:var(--ok)"></i>完成</span>
      <span class="legend-item"><i class="legend-sw" style="background:var(--bad)"></i>失败/超时</span>
      <span class="legend-item"><i class="legend-sw" style="background:var(--busy)"></i>其他</span>
      <span class="legend-item"><i class="legend-sw" style="background:var(--cyan);border-radius:50%"></i>插件调用</span>
    `
  }

  if (!series.length) {
    host.innerHTML = '<div class="empty">暂无趋势数据</div>'
    return
  }

  const W = Math.max(280, Math.round(host.clientWidth || host.parentElement?.clientWidth || 356))
  const H = 148
  const pad = { t: 10, r: 8, b: 22, l: 38 }
  const cw = W - pad.l - pad.r
  const ch = H - pad.t - pad.b

  const vals = series.map(d => metric === 'tokens'
    ? (d.totalTokens || 0)
    : Math.max(d.jobs || 0, d.calls || 0))
  const rawMax = Math.max(1, ...vals)
  const yMax = niceYMax(rawMax)
  const stepX = cw / series.length
  const barW = Math.max(3.5, Math.min(20, stepX * 0.56))

  let svg = `<svg class="chart-svg" viewBox="0 0 ${W} ${H}">`
  for (let i = 0; i <= 3; i++) {
    const y = pad.t + (ch * i) / 3
    const v = Math.round(yMax * (1 - i / 3))
    svg += `<line class="chart-grid" x1="${pad.l}" y1="${y.toFixed(1)}" x2="${W - pad.r}" y2="${y.toFixed(1)}"/>`
    svg += `<text class="chart-axis-text" x="${pad.l - 5}" y="${(y + 3).toFixed(1)}" text-anchor="end">${esc(fmtCompact(v))}</text>`
  }

  const labelEvery = granularity === 'hour' ? 4 : (series.length > 20 ? 5 : (series.length > 10 ? 2 : 1))
  const callPts = []

  series.forEach((d, idx) => {
    const cx = pad.l + stepX * (idx + 0.5)
    const x = cx - barW / 2
    svg += `<g class="chart-col" data-idx="${idx}">`
    svg += `<rect class="chart-bar-bg" x="${(pad.l + stepX * idx).toFixed(1)}" y="${pad.t}" width="${stepX.toFixed(1)}" height="${ch}" rx="3"/>`

    if (metric === 'tokens') {
      const hIn = ((d.tokensIn || 0) / yMax) * ch
      const hOut = ((d.tokensOut || 0) / yMax) * ch
      if (hIn > 0) {
        const yIn = pad.t + ch - hIn
        svg += `<rect x="${x.toFixed(1)}" y="${yIn.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, hIn).toFixed(1)}" rx="2" fill="var(--primary, #4d6bfe)"/>`
      }
      if (hOut > 0) {
        const yOut = pad.t + ch - hIn - hOut
        svg += `<rect x="${x.toFixed(1)}" y="${yOut.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1.5, hOut).toFixed(1)}" rx="2" fill="var(--accent2)"/>`
      }
    } else {
      const segs = [
        { v: d.completed || 0, c: 'var(--ok)' },
        { v: d.failed || 0, c: 'var(--bad)' },
        { v: d.other || 0, c: 'var(--busy)' },
      ]
      let accH = 0
      for (const seg of segs) {
        if (!seg.v) continue
        const h = (seg.v / yMax) * ch
        const y = pad.t + ch - accH - h
        svg += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(2, h).toFixed(1)}" rx="2" fill="${seg.c}"/>`
        accH += h
      }
      const callY = pad.t + ch - ((d.calls || 0) / yMax) * ch
      callPts.push(`${cx.toFixed(1)},${callY.toFixed(1)}`)
    }

    if (idx % labelEvery === 0 || idx === series.length - 1) {
      svg += `<text class="chart-axis-text" x="${cx.toFixed(1)}" y="${H - 5}" text-anchor="middle">${esc(d.label)}</text>`
    }
    svg += `<rect class="chart-bar-hit" x="${(pad.l + stepX * idx).toFixed(1)}" y="${pad.t}" width="${stepX.toFixed(1)}" height="${ch + 16}" data-idx="${idx}"/>`
    svg += `</g>`
  })

  if (metric === 'jobs' && callPts.length > 1) {
    svg += `<polyline fill="none" stroke="var(--cyan)" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" points="${callPts.join(' ')}"/>`
    for (const pt of callPts) {
      const [px, py] = pt.split(',')
      svg += `<circle cx="${px}" cy="${py}" r="2.1" fill="var(--cyan)"/>`
    }
  }

  svg += `</svg>`
  host.innerHTML = svg

  const wrap = host.parentElement
  for (const hit of host.querySelectorAll('.chart-bar-hit')) {
    const idx = Number(hit.dataset.idx)
    const d = series[idx]
    hit.onmouseenter = e => {
      if (!d) return
      const heading = granularity === 'hour' ? `${d.date} ${pad2(d.hour)}:00–${pad2(d.hour)}:59` : d.date
      tip.innerHTML =
        `<b>${esc(heading)}</b><br>` +
        `插件调用：${d.calls || 0}（MCP ${d.mcpCalls || 0}）<br>` +
        `派发任务：${d.jobs || 0}（完成 ${d.completed || 0} / 失败 ${d.failed || 0}）<br>` +
        `Token：${fmtCompact(d.totalTokens || 0)}（入 ${fmtCompact(d.tokensIn || 0)} / 出 ${fmtCompact(d.tokensOut || 0)}）` +
        `<div class="tip-hint">点击查看此时段调用明细 →</div>`
      tip.hidden = false
      positionTip(e, wrap, tip)
    }
    hit.onmousemove = e => positionTip(e, wrap, tip)
    hit.onmouseleave = () => { tip.hidden = true }
    hit.onclick = () => {
      if (!d) return
      tip.hidden = true
      if (granularity === 'hour') {
        const hh = pad2(d.hour)
        drillToCalls({
          from: `${d.date}T${hh}:00`,
          to: `${d.date}T${hh}:59`,
        })
      } else {
        drillToCalls({
          from: `${d.date}T00:00`,
          to: `${d.date}T23:59`,
        })
      }
    }
  }
}

function positionTip(e, wrap, tip) {
  const rect = wrap.getBoundingClientRect()
  const tw = tip.offsetWidth || 160
  const th = tip.offsetHeight || 68
  let left = e.clientX - rect.left + 10
  if (left + tw > rect.width) left = Math.max(4, e.clientX - rect.left - tw - 10)
  let top = e.clientY - rect.top - th - 8
  if (top < 0) top = e.clientY - rect.top + 12
  tip.style.left = `${left}px`
  tip.style.top = `${top}px`
}

function renderModelUsage(models) {
  const host = $('dash-models-list')
  $('dash-models-sub').textContent = models.length ? `共 ${models.length} 个模型 · 点击筛选` : '暂无数据'
  if (!models.length) {
    host.innerHTML = '<div class="empty">还没有模型用量记录</div>'
    return
  }
  const maxTok = Math.max(1, ...models.map(m => m.totalTokens || 0))
  const maxJobs = Math.max(1, ...models.map(m => m.jobs || 0))
  const useTok = models.some(m => m.totalTokens > 0)

  host.textContent = ''
  const wrap = document.createElement('div')
  wrap.className = 'rank-list'
  for (const m of models.slice(0, 8)) {
    const pct = useTok
      ? Math.max(3, Math.round((m.totalTokens / maxTok) * 100))
      : Math.max(3, Math.round((m.jobs / maxJobs) * 100))
    const rate = m.successRate === null ? '—' : `${m.successRate}%`
    const row = document.createElement('div')
    row.className = 'rank-item clickable'
    row.title = `点击查看 ${m.model} 的调用记录`
    row.innerHTML = `
      <div class="rank-top">
        <span class="rank-name">${esc(m.model)}</span>
        <span class="rank-val"><b>${fmtCompact(m.totalTokens)}</b> tok · ${m.jobs} 次</span>
      </div>
      <div class="rank-track"><div class="rank-fill" style="width:${pct}%"></div></div>
      <div class="rank-sub">
        <span>入 ${fmtCompact(m.tokensIn)} / 出 ${fmtCompact(m.tokensOut)}</span>
        <span>成功率 ${esc(rate)} · 均时 ${fmtDuration(m.avgSecs)}</span>
      </div>`
    row.onclick = () => drillToCalls({ model: m.model, syncDashRange: true })
    wrap.appendChild(row)
  }
  host.appendChild(wrap)
}

function renderStatusDonut(s) {
  const host = $('dash-status-body')
  const total = Number(s.totalJobs || 0)
  if (!total) {
    host.innerHTML = '<div class="empty">暂无任务</div>'
    return
  }
  const parts = [
    { key: 'completed', label: '完成', val: s.completedJobs || 0, color: 'var(--ok)' },
    { key: 'running', label: '运行中', val: s.runningJobs || 0, color: 'var(--busy)' },
    { key: 'failed', label: '失败/超时', val: (s.failedJobs || 0) + (s.timeoutJobs || 0), color: 'var(--bad)' },
    { key: 'cancelled', label: '已中止', val: s.cancelledJobs || 0, color: 'var(--warn)' },
  ]
  const r = 27
  const c = 2 * Math.PI * r
  let offset = 0
  let arcs = ''
  for (const p of parts) {
    if (!p.val) continue
    const len = (p.val / total) * c
    arcs += `<circle cx="37" cy="37" r="${r}" fill="none" stroke="${p.color}" stroke-width="8.5" stroke-dasharray="${len.toFixed(2)} ${c.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 37 37)"/>`
    offset += len
  }

  host.innerHTML = `
    <div class="donut-wrap">
      <svg class="donut-svg" viewBox="0 0 74 74">
        <circle cx="37" cy="37" r="${r}" fill="none" stroke="color-mix(in srgb, var(--foreground, #333) 8%, transparent)" stroke-width="8.5"/>
        ${arcs}
        <text x="37" y="36" text-anchor="middle" class="donut-center-num">${total}</text>
        <text x="37" y="47" text-anchor="middle" class="donut-center-lbl">总任务</text>
      </svg>
      <div class="donut-legend">
        ${parts.map(p => `
          <div class="donut-row">
            <span class="donut-row-l"><i class="legend-sw" style="background:${p.color};border-radius:50%"></i>${p.label}</span>
            <span class="donut-row-v">${p.val}</span>
          </div>`).join('')}
      </div>
    </div>`
}

function renderActionBreakdown(actions, s) {
  const host = $('dash-mcp-body')
  const total = Number(s.totalCalls || 0)
  $('dash-mcp-sub').textContent = `共 ${total} 次`
  if (!actions.length || total === 0) {
    host.innerHTML = '<div class="empty">暂无调用记录</div>'
    return
  }
  const max = Math.max(1, ...actions.map(e => e.count || 0))
  host.textContent = ''
  const wrap = document.createElement('div')
  wrap.className = 'rank-list'
  for (const e of actions.slice(0, 6)) {
    const pct = e.count > 0 ? Math.max(5, Math.round((e.count / max) * 100)) : 0
    const row = document.createElement('div')
    row.className = 'rank-item clickable'
    row.title = `点击筛选 ${e.action} 记录`
    row.innerHTML = `
      <div class="rank-top">
        <span class="rank-name"><code>${esc(e.action)}</code></span>
        <span class="rank-val"><b>${e.count}</b>${e.errors ? ` · ${e.errors}错` : ''}</span>
      </div>
      <div class="rank-track"><div class="rank-fill ${e.source === 'panel' ? 'violet' : 'cyan'}" style="width:${pct}%"></div></div>`
    row.onclick = () => drillToCalls({ action: e.action, syncDashRange: true })
    wrap.appendChild(row)
  }
  host.appendChild(wrap)
}

function renderWorkspaces(list, scope) {
  const card = $('dash-ws-card')
  if (scope !== 'all' || !list.length) {
    card.hidden = true
    return
  }
  card.hidden = false
  $('dash-ws-sub').textContent = `${list.length} 个工作区 · 点击筛选`
  const max = Math.max(1, ...list.map(w => w.jobs || w.calls || 0))
  const host = $('dash-ws-body')
  host.textContent = ''
  const wrap = document.createElement('div')
  wrap.className = 'rank-list'
  for (const w of list.slice(0, 6)) {
    const val = w.jobs || w.calls || 0
    const pct = Math.max(5, Math.round((val / max) * 100))
    const row = document.createElement('div')
    row.className = 'rank-item clickable'
    row.title = `${w.cwd}（点击查看该工作区调用记录）`
    row.innerHTML = `
      <div class="rank-top">
        <span class="rank-name">${esc(w.name)}</span>
        <span class="rank-val"><b>${w.jobs}</b> 任务 · ${fmtCompact(w.totalTokens)} tok</span>
      </div>
      <div class="rank-track"><div class="rank-fill ok" style="width:${pct}%"></div></div>`
    row.onclick = () => drillToCalls({ workspace: w.cwd, syncDashRange: true })
    wrap.appendChild(row)
  }
  host.appendChild(wrap)
}

function renderRecentActivity(calls, jobs) {
  const host = $('dash-recent-body')
  const items = calls.length ? calls : jobs.map(j => ({
    id: `hist-${j.id}`,
    ts: j.startedAt,
    source: j.source || 'mcp',
    action: j.source === 'panel' ? 'panel_run' : 'dsh_run',
    label: j.label,
    model: j.model,
    totalTokens: (j.tokens?.input || 0) + (j.tokens?.output || 0),
    durationMs: (j.secs || 0) * 1000,
    jobId: j.id,
    cwd: j.cwd,
    workspaceName: j.cwd ? (j.cwd.split(/[\\/]/).filter(Boolean).pop() || j.cwd) : '',
    effectiveStatus: j.state,
  }))

  if (!items.length) {
    host.innerHTML = '<div class="empty">还没有调用记录 — 去「派活」试试，或在「记录」页导入已有工作区</div>'
    return
  }
  host.textContent = ''
  const wrap = document.createElement('div')
  wrap.className = 'recent-list'
  for (const r of items.slice(0, 6)) {
    const btn = document.createElement('button')
    btn.className = 'recent-btn'
    btn.innerHTML = `
      <span class="recent-main">
        <span class="recent-title">${esc(r.label || r.action)}</span>
        <span class="recent-meta">
          <span class="src-tag ${esc(r.source)}">${r.source === 'panel' ? '面板' : 'MCP'}</span>
          <code>${esc(r.action)}</code>
          ${r.totalTokens > 0 ? `<span>${fmtCompact(r.totalTokens)} tok</span>` : ''}
          <span>${fmtMs(r.durationMs)}</span>
          ${r.workspaceName ? `<span>${esc(r.workspaceName)}</span>` : ''}
        </span>
      </span>
      <span class="recent-right">
        <span class="state ${esc(r.effectiveStatus)}">${esc(stateLabel(r.effectiveStatus))}</span>
        <span class="card-sub">${esc(fmtRelTime(r.ts))}</span>
      </span>`
    btn.onclick = () => {
      if (r.jobId) {
        jumpToJobDetail(r.jobId, r.cwd)
      } else {
        state.expandedCallIds.add(r.id)
        switchTab('calls')
      }
    }
    wrap.appendChild(btn)
  }
  host.appendChild(wrap)
}

// ---------------------------------------------------------------------------
// 2. Invocation Log (记录 — 按时间查询每一次调用)
// ---------------------------------------------------------------------------

function drillToCalls({ from, to, preset, model, action, workspace, syncDashRange } = {}) {
  if (from || to) {
    state.callsPreset = 'custom'
    state.callsFrom = from || ''
    state.callsTo = to || ''
    $('calls-from').value = state.callsFrom
    $('calls-to').value = state.callsTo
    $('calls-custom-box').hidden = false
  } else if (preset) {
    state.callsPreset = preset
    state.callsFrom = ''
    state.callsTo = ''
    $('calls-custom-box').hidden = preset !== 'custom'
  } else if (syncDashRange) {
    state.callsPreset = state.dashRange
    if (state.dashRange === 'custom') {
      state.callsFrom = state.dashFrom ? `${state.dashFrom}T00:00` : ''
      state.callsTo = state.dashTo ? `${state.dashTo}T23:59` : ''
      $('calls-from').value = state.callsFrom
      $('calls-to').value = state.callsTo
      $('calls-custom-box').hidden = false
    } else {
      state.callsFrom = ''
      state.callsTo = ''
      $('calls-custom-box').hidden = true
    }
  }

  state.callsModel = model || ''
  state.callsWorkspace = workspace || (syncDashRange && state.dashScope === 'workspace' ? state.workspace : '')
  state.callsAction = action || 'all'
  $('calls-action').value = state.callsAction
  setSegActive('calls-preset', 'preset', state.callsPreset)

  switchTab('calls', { forceReload: true })
}

function buildCallsQueryParams({ forExport = false, offset = 0 } = {}) {
  const q = new URLSearchParams()
  if (state.callsPreset === 'custom') {
    if (state.callsFrom) q.set('from', state.callsFrom)
    if (state.callsTo) q.set('to', state.callsTo)
    q.set('preset', 'custom')
  } else {
    q.set('preset', state.callsPreset)
  }
  if (state.callsSource !== 'all') q.set('source', state.callsSource)
  if (state.callsAction !== 'all') q.set('action', state.callsAction)
  if (state.callsStatus !== 'all') q.set('status', state.callsStatus)
  if (state.callsSort !== 'newest') q.set('sort', state.callsSort)
  if (state.callsSearch.trim()) q.set('q', state.callsSearch.trim())
  if (state.callsModel) q.set('model', state.callsModel)
  if (state.callsWorkspace) q.set('workspace', state.callsWorkspace)
  if (state.workspace) q.set('currentCwd', state.workspace)
  if (!forExport) {
    q.set('limit', String(state.callsLimit))
    q.set('offset', String(offset))
  }
  return q
}

async function loadCalls({ append = false } = {}) {
  const offset = append ? state.callItems.length : 0
  const q = buildCallsQueryParams({ offset })
  const out = await guard(call('/api/calls?' + q.toString()))
  if (!out) return
  state.calls = out
  state.callsOffset = offset
  if (append) {
    const seen = new Set(state.callItems.map(x => x.id))
    for (const item of (out.items || [])) {
      if (!seen.has(item.id)) state.callItems.push(item)
    }
  } else {
    state.callItems = out.items || []
  }
  if (out.workspace && !state.workspace) state.workspace = out.workspace
  renderHeader()
  renderCalls()
}

function renderActiveCallChips() {
  const box = $('calls-active-chips')
  const tags = []

  if (state.callsPreset === 'custom' && (state.callsFrom || state.callsTo)) {
    const f = (state.callsFrom || '不限').replace('T', ' ')
    const t = (state.callsTo || '现在').replace('T', ' ')
    tags.push({
      label: `时段: ${f} → ${t}`,
      clear: () => {
        state.callsPreset = 'all'
        state.callsFrom = ''
        state.callsTo = ''
        $('calls-from').value = ''
        $('calls-to').value = ''
        $('calls-custom-box').hidden = true
        setSegActive('calls-preset', 'preset', 'all')
        loadCalls()
      },
    })
  }
  if (state.callsModel) {
    tags.push({
      label: `模型: ${shortModelName(state.callsModel)}`,
      clear: () => { state.callsModel = ''; loadCalls() },
    })
  }
  if (state.callsWorkspace) {
    const name = state.callsWorkspace.split(/[\\/]/).filter(Boolean).pop() || state.callsWorkspace
    tags.push({
      label: `工作区: ${name}`,
      clear: () => { state.callsWorkspace = ''; loadCalls() },
    })
  }

  if (!tags.length) {
    box.hidden = true
    box.textContent = ''
    return
  }
  box.hidden = false
  box.textContent = ''
  for (const t of tags) {
    const el = document.createElement('span')
    el.className = 'filter-tag'
    el.innerHTML = `<span>${esc(t.label)}</span><button type="button" title="移除筛选">×</button>`
    el.querySelector('button').onclick = t.clear
    box.appendChild(el)
  }
  if (tags.length > 1) {
    const reset = document.createElement('button')
    reset.className = 'link-btn'
    reset.type = 'button'
    reset.textContent = '清空筛选'
    reset.onclick = () => {
      state.callsPreset = 'all'
      state.callsFrom = ''
      state.callsTo = ''
      state.callsModel = ''
      state.callsWorkspace = ''
      state.callsSource = 'all'
      state.callsAction = 'all'
      state.callsStatus = 'all'
      state.callsSearch = ''
      $('calls-from').value = ''
      $('calls-to').value = ''
      $('calls-custom-box').hidden = true
      $('calls-search').value = ''
      $('calls-action').value = 'all'
      $('calls-status').value = 'all'
      setSegActive('calls-preset', 'preset', 'all')
      setSegActive('calls-source', 'source', 'all')
      loadCalls()
    }
    box.appendChild(reset)
  }
}

function renderCallsHourStrip(byHour, totalCalls) {
  const strip = $('calls-hour-strip')
  if (!Array.isArray(byHour) || totalCalls === 0) {
    strip.hidden = true
    return
  }
  const max = Math.max(1, ...byHour)
  let peakH = 0
  for (let i = 1; i < 24; i++) if (byHour[i] > byHour[peakH]) peakH = i
  strip.hidden = false
  strip.innerHTML = `
    <div class="hour-strip-head">
      <span>24 小时调用分布</span>
      <span>高峰 ${pad2(peakH)}:00（${byHour[peakH]} 次）</span>
    </div>
    <div class="hour-bars">
      ${byHour.map((cnt, h) => {
        const pct = cnt > 0 ? Math.max(18, Math.round((cnt / max) * 100)) : 12
        return `<div class="hour-bar${cnt > 0 ? ' has' : ''}" style="height:${pct}%" title="${pad2(h)}:00–${pad2(h)}:59 · ${cnt} 次调用"></div>`
      }).join('')}
    </div>
    <div class="hour-axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div>
  `
}

function renderCalls() {
  renderActiveCallChips()
  const data = state.calls
  const summaryEl = $('calls-summary-text')
  const timeline = $('calls-timeline')
  const moreWrap = $('calls-more-wrap')

  if (!data) {
    summaryEl.textContent = '正在加载调用记录…'
    timeline.innerHTML = ''
    moreWrap.hidden = true
    return
  }

  const s = data.summary || {}
  const rate = s.successRate === null || s.successRate === undefined ? '—' : `${s.successRate}%`
  summaryEl.innerHTML =
    `命中 <b>${data.total}</b> 条 · 成功 <b>${rate}</b>` +
    (s.totalTokens > 0 ? ` · <b>${fmtCompact(s.totalTokens)}</b> tok` : '') +
    ` · 均耗 <b>${fmtMs(s.avgDurationMs)}</b>`

  renderCallsHourStrip(s.byHour, s.totalCalls)

  if (!state.callItems.length) {
    timeline.innerHTML = '<div class="empty">当前筛选条件下暂无调用记录<br><span style="font-size:11px;opacity:.8">可切换「全部」时间，或点击右上角导入按钮扫描已有工作区</span></div>'
    moreWrap.hidden = true
    return
  }

  // Group items by local date preserving current sort order
  const groups = []
  const groupMap = new Map()
  for (const r of state.callItems) {
    const key = r.date || '未知日期'
    let g = groupMap.get(key)
    if (!g) {
      g = { date: key, items: [], tokens: 0 }
      groupMap.set(key, g)
      groups.push(g)
    }
    g.items.push(r)
    g.tokens += Number(r.totalTokens || 0)
  }

  timeline.textContent = ''
  for (const g of groups) {
    const sec = document.createElement('div')
    sec.className = 'day-group'

    const head = document.createElement('div')
    head.className = 'day-head'
    head.innerHTML = `
      <span>${esc(friendlyDateHeading(g.date))}</span>
      <span class="day-head-right">${g.items.length} 次${g.tokens > 0 ? ` · ${fmtCompact(g.tokens)} tok` : ''}</span>`
    sec.appendChild(head)

    for (const r of g.items) {
      sec.appendChild(buildCallCard(r))
    }
    timeline.appendChild(sec)
  }

  if (data.hasMore) {
    moreWrap.hidden = false
    const left = Math.max(0, data.total - state.callItems.length)
    $('calls-load-more').textContent = `加载更多（剩余 ${left} 条）`
  } else {
    moreWrap.hidden = true
  }
}

function buildCallCard(r) {
  const expanded = state.expandedCallIds.has(r.id)
  const card = document.createElement('div')
  card.className = `call-card st-${r.effectiveStatus || 'ok'} cat-${r.category || 'query'}`

  const btn = document.createElement('button')
  btn.className = 'call-head-btn'
  btn.type = 'button'
  const hhmmss = (r.timeText || fmtDateTime(r.ts)).slice(11, 19)
  const durLabel = r.category === 'dispatch' && r.jobSecs > 0
    ? `任务 ${fmtDuration(r.jobSecs)}`
    : fmtMs(r.durationMs)

  btn.innerHTML = `
    <div class="call-top">
      <div class="call-top-left">
        <span class="call-time">${esc(hhmmss)}</span>
        <span class="src-tag ${esc(r.source)}">${r.source === 'panel' ? '面板' : 'MCP'}</span>
        <span class="act-tag">${esc(r.action)}</span>
      </div>
      <span class="state ${esc(r.effectiveStatus)}">${esc(stateLabel(r.effectiveStatus))}</span>
    </div>
    <div class="call-title">${esc(r.label || r.actionTitle || r.action)}</div>
    <div class="call-meta">
      ${r.model ? `<span>${esc(shortModelName(r.model))}</span>` : ''}
      ${r.totalTokens > 0 ? `<span>${fmtCompact(r.totalTokens)} tok</span>` : ''}
      <span>${esc(durLabel)}</span>
      ${r.workspaceName ? `<span>${esc(r.workspaceName)}</span>` : ''}
      ${r.backfilled ? `<span class="hist-tag">历史同步</span>` : ''}
    </div>`

  btn.onclick = () => {
    if (state.expandedCallIds.has(r.id)) state.expandedCallIds.delete(r.id)
    else state.expandedCallIds.add(r.id)
    renderCalls()
  }
  card.appendChild(btn)

  if (expanded) {
    const insp = document.createElement('div')
    insp.className = 'call-inspector'

    const rows = [
      ['精确时间', r.timeText || fmtDateTime(r.ts)],
      ['调用 ID', r.id, true],
      ['来源 / 动作', `${r.source === 'panel' ? '侧栏面板' : 'MCP 工具'} · ${r.actionTitle || r.action} (${r.action})`],
      ['接口耗时', fmtMs(r.durationMs) + (r.jobSecs ? `（后台任务总耗时 ${fmtDuration(r.jobSecs)}）` : '')],
    ]
    if (r.cwd) rows.push(['工作区', r.cwd, true])
    if (r.model) rows.push(['模型', r.model])
    if (r.permissionMode) rows.push(['权限', permLabel(r.permissionMode)])
    if (r.jobId) rows.push(['关联任务', r.jobId, true])
    if (r.sessionId) rows.push(['会话 ID', r.sessionId, true])
    if (r.totalTokens > 0) {
      const cache = r.tokens?.cacheRead ? ` · 缓存 ${fmtCompact(r.tokens.cacheRead)}` : ''
      rows.push(['Token', `总 ${fmtCompact(r.totalTokens)}（入 ${fmtCompact(r.tokens?.input)} / 出 ${fmtCompact(r.tokens?.output)}${cache}）`])
    }

    let html = `<div class="kv">${rows.map(([k, v, copyable]) => `
      <span class="k">${esc(k)}</span>
      <span class="v"><span>${esc(v)}</span>${copyable ? `<button class="copy-mini" type="button" data-copy="${esc(v)}">复制</button>` : ''}</span>
    `).join('')}</div>`

    if (r.error || r.jobError) {
      html += `<div class="err-box"><b>错误：</b>${esc(r.error || r.jobError)}</div>`
    }
    if (r.argsSummary) {
      const body = r.argsSummary.task
        ? r.argsSummary.task
        : JSON.stringify(r.argsSummary, null, 2)
      html += `<div><div class="card-sub" style="margin-bottom:3px">${r.argsSummary.task ? '任务说明摘要' : '调用参数'}</div><pre>${esc(body)}</pre></div>`
    }
    if (r.resultSummary) {
      html += `<div class="card-sub">结果：${esc(r.resultSummary)}</div>`
    }
    if (r.finalTextPreview) {
      html += `<div><div class="card-sub" style="margin-bottom:3px">回复预览</div><pre>${esc(r.finalTextPreview)}</pre></div>`
    }

    html += `<div class="call-inspector-actions">`
    if (r.jobId && (r.ok || r.jobState)) {
      html += `<button class="btn primary sm" type="button" data-act="open-job">查看完整任务 →</button>`
    }
    if (r.argsSummary?.task) {
      html += `<button class="btn sm" type="button" data-act="rerun">再次派发</button>`
    }
    html += `<button class="btn ghost sm" type="button" data-act="copy-json">复制 JSON</button>`
    html += `</div>`

    insp.innerHTML = html

    for (const cp of insp.querySelectorAll('[data-copy]')) {
      cp.onclick = e => { e.stopPropagation(); copyText(cp.dataset.copy) }
    }
    const openBtn = insp.querySelector('[data-act="open-job"]')
    if (openBtn) openBtn.onclick = e => { e.stopPropagation(); jumpToJobDetail(r.jobId, r.cwd) }
    const rerunBtn = insp.querySelector('[data-act="rerun"]')
    if (rerunBtn) rerunBtn.onclick = e => {
      e.stopPropagation()
      prefillRunForm({ task: r.argsSummary.task, label: r.label, cwd: r.cwd, permissionMode: r.permissionMode })
    }
    const copyJsonBtn = insp.querySelector('[data-act="copy-json"]')
    if (copyJsonBtn) copyJsonBtn.onclick = e => {
      e.stopPropagation()
      copyText(JSON.stringify(r, null, 2), '已复制该条调用记录 JSON')
    }

    card.appendChild(insp)
  }

  return card
}

async function doExportCalls(format) {
  const q = buildCallsQueryParams({ forExport: true })
  q.set('format', format)
  const out = await guard(call('/api/calls/export?' + q.toString()))
  if (!out) return
  downloadFile(out.filename, out.contentType, out.content)
}

async function doImportWorkspace() {
  const input = $('calls-import-path')
  const cwd = input.value.trim()
  if (!cwd) { toast('请先输入工作区绝对路径', true); return }
  const btn = $('calls-import-go')
  busy(btn, true)
  const out = await guard(call('/api/workspaces/import', { method: 'POST', body: { cwd } }))
  busy(btn, false)
  if (!out) return
  toast(`扫描完成：共 ${out.totalFound} 条任务，新收录 ${out.imported} 条`)
  input.value = ''
  $('calls-import-box').hidden = true
  loadCalls()
  loadStats()
  loadJobs()
}

// ---------------------------------------------------------------------------
// 3. Jobs (任务 — 列表 + 全屏详情子视图)
// ---------------------------------------------------------------------------

function jumpToJobDetail(jobId, cwd) {
  if (cwd && state.jobsScope === 'workspace' && cwd.toLowerCase() !== state.workspace.toLowerCase()) {
    state.jobsScope = 'all'
    setSegActive('jobs-scope', 'scope', 'all')
  }
  switchTab('jobs', { skipReload: true })
  openJob(jobId, cwd)
}

async function loadJobs() {
  const q = new URLSearchParams({ scope: state.jobsScope })
  if (state.workspace) q.set('cwd', state.workspace)
  if (state.jobsState !== 'all') q.set('state', state.jobsState)
  if (state.jobsSearch.trim()) q.set('q', state.jobsSearch.trim())

  const out = await guard(call('/api/jobs?' + q.toString()))
  if (!out) return
  if (out.workspace && !state.workspace) state.workspace = out.workspace
  const wasRunning = state.jobs.some(j => j.state === 'running')
  state.jobs = out.jobs || []
  const nowRunning = state.jobs.some(j => j.state === 'running')
  renderHeader()
  renderJobsList()
  if (wasRunning && !nowRunning) {
    if (state.activeTab === 'dashboard') loadStats()
    if (state.activeTab === 'calls') loadCalls()
  }
  startPoll()
}

function renderJobsList() {
  const list = $('jobs-list')
  const running = state.jobs.filter(j => j.state === 'running').length

  $('jobs-src').innerHTML = state.jobsScope === 'all'
    ? `全部工作区 · 共 <b>${state.jobs.length}</b> 个任务${running ? ` · <b>${running}</b> 个运行中` : ''}`
    : (state.workspace
      ? `当前工作区 · 共 <b>${state.jobs.length}</b> 个任务${running ? ` · <b>${running}</b> 个运行中` : ''}`
      : '<span class="warn">未识别工作区 — 可切到「全部工作区」或先在 Antigravity 发一条消息</span>')

  if (!state.jobs.length) {
    list.innerHTML = `<div class="empty">${state.jobsSearch || state.jobsState !== 'all' ? '没有符合筛选条件的任务' : '还没有任务 — 去「派活」页派一个'}</div>`
    return
  }

  list.textContent = ''
  for (const j of state.jobs) {
    const btn = document.createElement('button')
    btn.className = 'item job'
    btn.type = 'button'

    const head = document.createElement('span')
    head.className = 'head'
    const label = document.createElement('span')
    label.className = 'label'
    label.textContent = j.label || j.id
    const st = document.createElement('span')
    st.className = 'state ' + j.state
    st.textContent = stateLabel(j.state)
    head.append(label, st)

    const meta = document.createElement('span')
    meta.className = 'meta'
    const tok = (j.tokens?.input || 0) + (j.tokens?.output || 0)
    const parts = [
      fmtRelTime(j.startedAt),
      `${j.steps || 0} 步`,
      fmtDuration(j.secs || 0),
      `${fmtCompact(tok)} tok`,
    ]
    if (j.model) parts.push(shortModelName(j.model))
    if (state.jobsScope === 'all' && j.workspaceName) parts.push(j.workspaceName)
    for (const t of parts) {
      const s = document.createElement('span')
      s.textContent = t
      meta.appendChild(s)
    }

    btn.append(head, meta)
    if (j.state === 'running') {
      const bar = document.createElement('span')
      bar.className = 'bar'
      bar.appendChild(document.createElement('i'))
      btn.appendChild(bar)
    }
    btn.onclick = () => openJob(j.id, j.cwd)
    list.appendChild(btn)
  }
}

function showJobsListView() {
  state.openJobId = null
  state.openJobData = null
  state.confirmCancelId = null
  $('jobs-detail-view').hidden = true
  $('jobs-list-view').hidden = false
  loadJobs()
}

function openJob(jobId, cwd) {
  state.openJobId = jobId
  state.confirmCancelId = null
  const cached = state.jobs.find(x => x.id === jobId)
  if (cached) state.openJobData = cached
  $('jobs-list-view').hidden = true
  $('jobs-detail-view').hidden = false
  $('pane-jobs').scrollTop = 0
  renderJobDetail()
  loadJobDetail(jobId, cwd)
}

async function loadJobDetail(jobId, cwd) {
  const q = new URLSearchParams({ jobId })
  const targetWs = cwd || state.openJobData?.cwd || state.workspace
  if (targetWs) q.set('cwd', targetWs)
  const out = await guard(call('/api/job?' + q.toString()))
  if (!out) return
  state.openJobData = out.job
  const i = state.jobs.findIndex(j => j.id === out.job.id)
  if (i >= 0) state.jobs[i] = out.job
  renderHeader()
  if (state.openJobId === jobId) renderJobDetail()
}

function renderJobDetail() {
  const j = state.openJobData
  const box = $('job-detail')
  const badge = $('job-detail-state')
  if (!j) {
    badge.textContent = ''
    badge.className = 'state'
    box.innerHTML = '<div class="empty">正在读取任务详情…</div>'
    return
  }

  badge.textContent = stateLabel(j.state)
  badge.className = 'state ' + j.state

  const totalTok = (j.tokens?.input || 0) + (j.tokens?.output || 0)
  const cacheStr = j.tokens?.cacheRead ? `（含缓存 ${fmtCompact(j.tokens.cacheRead)}）` : ''
  const isConfirming = state.confirmCancelId === j.id

  let html = `
    <div class="card">
      <h4>${esc(j.label || j.id)}</h4>
      <div class="detail-actions">
        ${j.sessionId && j.state !== 'running' ? `<button class="btn primary sm" id="jd-continue" type="button">续接会话</button>` : ''}
        ${j.task ? `<button class="btn sm" id="jd-rerun" type="button">再次派发</button>` : ''}
        ${j.finalText ? `<button class="btn sm" id="jd-copy-reply" type="button">复制回复</button>` : ''}
        ${j.state === 'running' ? `<button class="btn danger sm" id="jd-cancel" type="button">${isConfirming ? '确认中止？' : '中止任务'}</button>` : ''}
      </div>
    </div>

    <div class="mini-metrics">
      <div class="mini-metric"><span>耗时</span><b>${fmtDuration(j.secs || 0)}</b></div>
      <div class="mini-metric"><span>步数</span><b>${j.steps || 0}</b></div>
      <div class="mini-metric"><span>总 Token</span><b>${fmtCompact(totalTok)}</b></div>
      <div class="mini-metric"><span>工具调用</span><b>${j.toolCallCount || j.toolCalls?.length || 0}</b></div>
    </div>

    <div class="detail-sec">
      <div class="detail-sec-head"><span>任务元数据</span><span class="card-sub">${esc(fmtDateTime(j.startedAt))}</span></div>
      <div class="kv">
        <span class="k">任务 ID</span>
        <span class="v"><span>${esc(j.id)}</span><button class="copy-mini" type="button" data-copy="${esc(j.id)}">复制</button></span>
        <span class="k">来源</span>
        <span class="v">${j.source === 'panel' ? '侧栏面板派活' : 'MCP (AI 派发)'}</span>
        <span class="k">模型</span>
        <span class="v">${esc(j.model || '桌面版默认')}</span>
        <span class="k">权限</span>
        <span class="v">${esc(permLabel(j.permissionMode))}</span>
        <span class="k">Token</span>
        <span class="v">入 ${fmtCompact(j.tokens?.input || 0)} · 出 ${fmtCompact(j.tokens?.output || 0)}${esc(cacheStr)}</span>
        <span class="k">工作区</span>
        <span class="v"><span>${esc(j.cwd || '—')}</span>${j.cwd ? `<button class="copy-mini" type="button" data-copy="${esc(j.cwd)}">复制</button>` : ''}</span>
        <span class="k">会话 ID</span>
        <span class="v"><span>${esc(j.sessionId || '—')}</span>${j.sessionId ? `<button class="copy-mini" type="button" data-copy="${esc(j.sessionId)}">复制</button>` : ''}</span>
        <span class="k">日志</span>
        <span class="v"><span>${esc(j.logPath || '—')}</span>${j.logPath ? `<button class="copy-mini" type="button" data-copy="${esc(j.logPath)}">复制</button>` : ''}</span>
      </div>
    </div>
  `

  if (j.task) {
    const openAttr = j.task.length <= 260 ? ' open' : ''
    html += `
      <details class="detail-sec"${openAttr}>
        <summary class="detail-sec-head" style="cursor:pointer">
          <span>原始任务说明</span>
          <span class="card-sub">${j.task.length} 字</span>
        </summary>
        <pre style="margin-top:6px">${esc(j.task)}</pre>
      </details>`
  }

  if (j.error) {
    const msg = typeof j.error === 'string' ? j.error : [j.error.code, j.error.message].filter(Boolean).join(' ')
    html += `
      <div class="detail-sec" style="border-color:color-mix(in srgb,var(--bad) 45%,transparent)">
        <div class="detail-sec-head" style="color:var(--bad)"><span>错误信息</span></div>
        <pre style="color:var(--bad)">${esc(msg)}</pre>
      </div>`
  }

  if (j.toolCalls?.length) {
    html += `
      <div class="detail-sec">
        <div class="detail-sec-head">
          <span>工具调用轨迹</span>
          <span class="card-sub">显示 ${j.toolCalls.length} 条</span>
        </div>
        <div class="trace-list">
          ${j.toolCalls.map(t => {
            const mark = t.status === 'error' ? '✗' : (t.status === 'running' ? '…' : '✓')
            return `
              <div class="trace-row${t.status === 'error' ? ' is-error' : ''}">
                <span class="trace-mark ${esc(t.status || 'ok')}">${mark}</span>
                <div class="trace-body">
                  <div><span class="trace-tool">${esc(t.tool)}</span><span class="trace-in">${esc(t.input || '')}</span></div>
                  ${t.error ? `<div class="trace-err">└ ${esc(t.error)}</div>` : ''}
                </div>
              </div>`
          }).join('')}
        </div>
      </div>`
  }

  if (j.finalText) {
    html += `
      <div class="detail-sec">
        <div class="detail-sec-head">
          <span>最终回复</span>
          <button class="copy-mini" type="button" id="jd-copy-reply2">复制全文</button>
        </div>
        <pre>${esc(j.finalText)}</pre>
      </div>`
  }

  box.innerHTML = html

  for (const cp of box.querySelectorAll('[data-copy]')) {
    cp.onclick = () => copyText(cp.dataset.copy)
  }

  const contBtn = $('jd-continue')
  if (contBtn) {
    contBtn.onclick = () => {
      state.continueSession = { sessionId: j.sessionId, label: j.label || j.id, cwd: j.cwd }
      prefillRunForm({
        task: '',
        label: `续接：${j.label || j.id}`.slice(0, 40),
        cwd: j.cwd,
        permissionMode: j.permissionMode,
        keepSession: true,
      })
    }
  }
  const rerunBtn = $('jd-rerun')
  if (rerunBtn) {
    rerunBtn.onclick = () => prefillRunForm({
      task: j.task,
      label: j.label,
      cwd: j.cwd,
      permissionMode: j.permissionMode,
    })
  }
  const copyReply = $('jd-copy-reply')
  const copyReply2 = $('jd-copy-reply2')
  if (copyReply) copyReply.onclick = () => copyText(j.finalText, '已复制最终回复')
  if (copyReply2) copyReply2.onclick = () => copyText(j.finalText, '已复制最终回复')

  const cancelBtn = $('jd-cancel')
  if (cancelBtn) {
    cancelBtn.onclick = async () => {
      if (state.confirmCancelId !== j.id) {
        state.confirmCancelId = j.id
        clearTimeout(state.confirmCancelTimer)
        state.confirmCancelTimer = setTimeout(() => {
          if (state.confirmCancelId === j.id) {
            state.confirmCancelId = null
            if (state.openJobId === j.id) renderJobDetail()
          }
        }, 4000)
        renderJobDetail()
        return
      }
      state.confirmCancelId = null
      busy(cancelBtn, true)
      const out = await guard(call('/api/cancel', { method: 'POST', body: { jobId: j.id, cwd: j.cwd } }), '已中止任务')
      busy(cancelBtn, false)
      if (out) {
        await loadJobDetail(j.id, j.cwd)
        loadJobs()
        loadStats()
        loadCalls()
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 4. Run / Dispatch (派活)
// ---------------------------------------------------------------------------

const MODE_DESC = {
  'read-only': '只读调研模式：只能读取与分析代码，不会改动任何文件。',
  'workspace-write': '可改文件模式：可读写当前工作区内的代码与文件（默认推荐）。',
  'danger-full-access': '无限制模式：允许安装依赖或修改工作区外系统配置，请谨慎使用。',
}

const TASK_TEMPLATES = {
  research: {
    mode: 'read-only',
    text: '目标：调研并梳理 <模块/问题> 的实现逻辑与关键依赖\n范围：仅只读检查 <目录或文件>，严禁修改任何文件\n约束：给出明确的文件路径、行号与结论，不泛泛而谈\n交付：结构化调研报告（含核心调用链与风险点）',
  },
  review: {
    mode: 'read-only',
    text: '目标：对 <目标文件/模块> 做独立代码审查，排查边界条件与回归隐患\n范围：只读检查 <文件列表>，不改动文件\n约束：按严重程度列出问题并给出最小修复建议\n交付：精炼审查结论（含文件路径与具体行号）',
  },
  test: {
    mode: 'workspace-write',
    text: '目标：为 <模块路径> 补充完整的单元测试，覆盖正常与异常边界\n范围：仅新增或修改 <测试文件路径>，不要改动业务实现代码\n约束：复用仓库现有测试框架与代码风格\n交付：新增测试文件并运行测试全部通过，汇报覆盖用例清单',
  },
  fix: {
    mode: 'workspace-write',
    text: '目标：定位并修复 <具体问题现象>\n范围：仅修改 <相关模块>，禁止改动无关文件\n约束：保持对外接口向后兼容，改动尽量小而清晰\n交付：说明根因、改动文件清单及验证命令结果',
  },
}

function setRunMode(mode) {
  state.runMode = MODE_DESC[mode] ? mode : 'workspace-write'
  setSegActive('run-mode-seg', 'mode', state.runMode)
  const desc = $('run-mode-desc')
  desc.textContent = MODE_DESC[state.runMode]
  desc.className = 'field-desc' + (state.runMode === 'danger-full-access' ? ' warn' : '')
}

function renderRunSessionBanner() {
  const banner = $('run-session-banner')
  const s = state.continueSession
  if (!s) {
    banner.hidden = true
    return
  }
  banner.hidden = false
  $('run-session-text').textContent = `${s.label || s.sessionId} (${s.sessionId.slice(0, 18)}…)`
}

function prefillRunForm({ task, label, cwd, permissionMode, keepSession = false } = {}) {
  if (!keepSession) state.continueSession = null
  if (task !== undefined) $('run-task').value = task
  if (label !== undefined) $('run-label').value = label || ''
  if (cwd) $('run-cwd').value = cwd
  if (permissionMode) setRunMode(permissionMode)
  updateCharCount()
  renderRunSessionBanner()
  switchTab('run')
  $('run-task').focus()
}

function updateCharCount() {
  const len = $('run-task').value.trim().length
  $('run-char-count').textContent = `${len} 字`
}

function renderRunModel() {
  const sel = state.catalog?.selection
  $('run-model').innerHTML = sel
    ? `<span class="k">当前模型</span><span class="v">${esc(sel.provider)} / ${esc(sel.model)}</span>`
    : `<span class="k">当前模型</span><span class="hint">未指定 — 将使用 DSH 桌面版默认模型</span>`
}

async function doRun() {
  const task = $('run-task').value.trim()
  if (!task) { toast('请先填写任务说明', true); $('run-task').focus(); return }

  const body = {
    task,
    label: $('run-label').value.trim() || undefined,
    permissionMode: state.runMode,
    cwd: $('run-cwd').value.trim() || state.continueSession?.cwd || undefined,
    sessionId: state.continueSession?.sessionId || undefined,
    timeoutSec: Math.max(1, Number($('run-timeout').value) || 30) * 60,
  }
  const btn = $('run-go')
  busy(btn, true)
  const out = await guard(call('/api/run', { method: 'POST', body }), '任务已派出，后台执行中')
  busy(btn, false)
  if (!out) return

  $('run-task').value = ''
  $('run-label').value = ''
  state.continueSession = null
  updateCharCount()
  renderRunSessionBanner()
  await loadJobs()
  loadStats()
  loadCalls()
  switchTab('jobs', { skipReload: true })
  openJob(out.job.id, out.job.cwd)
}

// ---------------------------------------------------------------------------
// 5. Models (模型)
// ---------------------------------------------------------------------------

async function loadModels(opts = {}) {
  const fresh = Boolean(opts && opts.fresh)
  const out = await guard(call('/api/models?'
    + (fresh ? 'fresh=1' : 'fresh=0')
    + (state.workspace ? '&cwd=' + encodeURIComponent(state.workspace) : '')))
  if (!out) return
  state.catalog = out
  if (out.workspace && !state.workspace) state.workspace = out.workspace
  renderHeader()
  renderModels()
  renderRunModel()
}

function renderModels() {
  const cat = state.catalog
  const src = $('models-src')
  if (!cat) {
    src.textContent = '正在读取模型清单…'
    $('models-list').innerHTML = '<div class="empty">读取中…</div>'
    return
  }

  src.innerHTML = cat.live
    ? `来源 <b>本机 DSH 实时</b> · 仅列 DSH 对话可选模型 · ${cat.models.length} 个模型 · ${esc(fmtTime(cat.cachedAt || cat.fetchedAt))}`
      + (cat.stale ? ' · <span class="warn">刷新失败，沿用缓存</span>' : '')
    : cat.probeDisabled
      ? '<span class="warn">实时探测已关闭</span> · 无法读取 DSH 对话当前可选的模型'
      : `<span class="warn">未读取到实时模型清单</span>`
        + (cat.probeError ? ` · ${esc(cat.probeError)}` : ' · 不显示离线快照里的未选模型')

  const sel = cat.selection
  $('models-current').innerHTML = sel
    ? `<span class="hero-model-k">当前选定模型（对后续所有派活生效）</span>
       <span class="hero-model-v">${esc(sel.model)} <span class="act-tag">${esc(sel.provider)}</span></span>`
    : `<span class="hero-model-k">当前模型策略</span>
       <span class="hero-model-v">跟随 DSH 桌面版默认</span>
       <span class="hero-model-sub">点击下方任意模型即可切换</span>`

  // Provider filter chips
  const providers = cat.providers || []
  const chipHost = $('models-provider-chips')
  chipHost.textContent = ''
  const mkChip = (id, label, count) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'chip sm' + (state.modelProvider === id ? ' is-on' : '')
    b.innerHTML = `${esc(label)}<span class="chip-n">${count}</span>`
    b.onclick = () => { state.modelProvider = id; renderModels() }
    return b
  }
  chipHost.appendChild(mkChip('all', '全部', cat.models.length))
  for (const p of providers) {
    chipHost.appendChild(mkChip(p.id, p.name, p.models.length))
  }

  const q = state.modelSearch.trim().toLowerCase()
  const usageCounts = cat.usageCounts || {}
  const list = $('models-list')
  list.textContent = ''

  // Frequent models section when unfiltered
  if (!q && state.modelProvider === 'all') {
    const used = cat.models
      .map(m => ({ ...m, used: usageCounts[`${m.provider}/${m.model}`] || 0 }))
      .filter(m => m.used > 0)
      .sort((a, b) => b.used - a.used)
      .slice(0, 3)

    if (used.length) {
      const title = document.createElement('div')
      title.className = 'group-title'
      title.innerHTML = `<span>最近常用</span><span class="n">${used.length}</span>`
      list.appendChild(title)
      for (const m of used) {
        list.appendChild(buildModelRow(m.provider, m.model, m.modelName, sel, m.used))
      }
    }
  }

  const groups = providers
    .filter(g => state.modelProvider === 'all' || g.id === state.modelProvider)
    .map(g => ({
      ...g,
      models: g.models.filter(m =>
        !q || m.id.toLowerCase().includes(q) || (m.name || '').toLowerCase().includes(q)
        || g.name.toLowerCase().includes(q) || g.id.toLowerCase().includes(q)),
    }))
    .filter(g => g.models.length)

  if (!groups.length) {
    list.innerHTML = `<div class="empty">${q ? '没有匹配的模型' : (cat.live ? 'DSH 对话当前没有可选模型' : '没有读取到 DSH 对话可选模型，点「刷新」重试')}</div>`
    return
  }

  for (const g of groups) {
    const title = document.createElement('div')
    title.className = 'group-title'
    title.innerHTML = `<span>${esc(g.name)}</span><span class="n">${g.models.length}</span>`
    list.appendChild(title)

    for (const m of g.models) {
      const used = usageCounts[`${g.id}/${m.id}`] || 0
      list.appendChild(buildModelRow(g.id, m.id, m.name, sel, used))
    }
  }
}

function buildModelRow(provider, modelId, modelName, sel, usedCount) {
  const isSel = sel && sel.provider === provider && sel.model === modelId
  const btn = document.createElement('button')
  btn.className = 'item' + (isSel ? ' is-sel' : '')
  btn.type = 'button'
  btn.title = `点击选为默认模型：${provider}/${modelId}`

  const mark = document.createElement('span')
  mark.className = 'mark'
  mark.textContent = isSel ? '✓' : ''

  const main = document.createElement('span')
  main.className = 'main'
  main.textContent = modelName && modelName !== modelId ? modelName : modelId

  const id = document.createElement('span')
  id.className = 'id'
  id.textContent = modelName && modelName !== modelId ? modelId : ''

  btn.append(mark, main)
  if (id.textContent) btn.appendChild(id)
  if (usedCount > 0) {
    const pill = document.createElement('span')
    pill.className = 'use-pill'
    pill.textContent = `${usedCount}次`
    btn.appendChild(pill)
  }
  btn.onclick = () => pickModel(provider, modelId, btn)
  return btn
}

async function pickModel(provider, model, btn) {
  busy(btn, true)
  const out = await guard(
    call('/api/select', { method: 'POST', body: { provider, model, cwd: state.workspace } }),
    state.returnToRunAfterPick ? `已切换为 ${model}，可继续派活` : `已选定 ${model}`,
  )
  busy(btn, false)
  if (out) {
    await loadModels()
    loadCalls()
    if (state.returnToRunAfterPick) {
      state.returnToRunAfterPick = false
      switchTab('run')
    }
  }
}

// ---------------------------------------------------------------------------
// Polling, Tabs & Wiring
// ---------------------------------------------------------------------------

function startPoll() {
  clearTimeout(state.pollTimer)
  if (!state.jobs.some(j => j.state === 'running')) return
  state.pollTimer = setTimeout(async () => {
    await loadJobs()
    if (state.openJobId) await loadJobDetail(state.openJobId)
    if (state.activeTab === 'dashboard') await loadStats()
    if (state.activeTab === 'calls') await loadCalls()
  }, 2500)
}

function switchTab(name, { skipReload = false, forceReload = false } = {}) {
  state.activeTab = name
  for (const t of document.querySelectorAll('.tab')) {
    const on = t.dataset.tab === name
    t.classList.toggle('is-on', on)
    t.setAttribute('aria-selected', on ? 'true' : 'false')
  }
  for (const p of document.querySelectorAll('.pane')) {
    p.classList.toggle('is-on', p.id === 'pane-' + name)
  }
  if (name !== 'models') state.returnToRunAfterPick = false

  if (skipReload) return
  if (name === 'dashboard') loadStats()
  if (name === 'calls' && (forceReload || !state.calls)) loadCalls()
  if (name === 'jobs') {
    if (state.openJobId) loadJobDetail(state.openJobId)
    else loadJobs()
  }
  if (name === 'run') {
    renderRunModel()
    renderRunSessionBanner()
  }
}

function wireSeg(groupId, attr, onPick) {
  const group = $(groupId)
  if (!group) return
  for (const btn of group.querySelectorAll('.seg-btn')) {
    btn.onclick = () => {
      for (const b of group.querySelectorAll('.seg-btn')) b.classList.toggle('is-on', b === btn)
      onPick(btn.dataset[attr])
    }
  }
}

function wire() {
  // Header shortcuts
  $('dsh-refresh').onclick = () => refreshDshStatus({ manual: true })
  $('badge-dsh').onclick = () => refreshDshStatus({ manual: true })
  $('dsh-auto').onclick = () => setDshAuto(!state.dshAuto)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && state.dshAuto && Date.now() - state.dshLastAttemptAt > DSH_AUTO_MS) {
      refreshDshStatus()
    }
  })
  $('badge-running').onclick = () => {
    state.jobsState = 'running'
    for (const c of $('jobs-state-chips').querySelectorAll('.chip')) {
      c.classList.toggle('is-on', c.dataset.state === 'running')
    }
    state.openJobId = null
    $('jobs-detail-view').hidden = true
    $('jobs-list-view').hidden = false
    switchTab('jobs')
  }
  $('badge-ws').onclick = () => {
    if (state.workspace) copyText(state.workspace, '已复制工作区路径')
  }

  // Tabs
  for (const t of document.querySelectorAll('.tab')) {
    t.onclick = () => {
      if (t.dataset.tab === 'jobs' && state.activeTab === 'jobs' && state.openJobId) {
        showJobsListView()
        return
      }
      switchTab(t.dataset.tab)
    }
  }

  // Dashboard controls
  wireSeg('dash-scope', 'scope', v => { state.dashScope = v; loadStats() })
  wireSeg('dash-range', 'range', v => {
    state.dashRange = v
    const box = $('dash-custom-box')
    if (v === 'custom') {
      box.hidden = false
      if (!$('dash-from').value) $('dash-from').value = toLocalDateStr(new Date(Date.now() - 6 * 86_400_000))
      if (!$('dash-to').value) $('dash-to').value = toLocalDateStr(new Date())
      state.dashFrom = $('dash-from').value
      state.dashTo = $('dash-to').value
    } else {
      box.hidden = true
    }
    loadStats()
  })
  $('dash-custom-apply').onclick = () => {
    state.dashFrom = $('dash-from').value
    state.dashTo = $('dash-to').value
    state.dashRange = 'custom'
    loadStats()
  }
  wireSeg('dash-metric', 'metric', v => { state.dashMetric = v; renderDashboard() })
  $('dash-refresh').onclick = loadStats
  $('dash-goto-calls').onclick = () => drillToCalls({ syncDashRange: true })
  $('dash-recent-all').onclick = () => drillToCalls({ syncDashRange: true })

  // Calls controls
  wireSeg('calls-preset', 'preset', v => {
    state.callsPreset = v
    const box = $('calls-custom-box')
    if (v === 'custom') {
      box.hidden = false
      if (!$('calls-from').value) {
        const start = new Date()
        start.setHours(0, 0, 0, 0)
        $('calls-from').value = toLocalDateTimeInput(start)
      }
      if (!$('calls-to').value) {
        $('calls-to').value = toLocalDateTimeInput(new Date())
      }
      state.callsFrom = $('calls-from').value
      state.callsTo = $('calls-to').value
    } else {
      box.hidden = true
      state.callsFrom = ''
      state.callsTo = ''
    }
    loadCalls()
  })

  $('calls-custom-apply').onclick = () => {
    state.callsFrom = $('calls-from').value
    state.callsTo = $('calls-to').value
    state.callsPreset = 'custom'
    setSegActive('calls-preset', 'preset', 'custom')
    loadCalls()
  }
  $('calls-custom-clear').onclick = () => {
    $('calls-from').value = ''
    $('calls-to').value = ''
    state.callsFrom = ''
    state.callsTo = ''
    state.callsPreset = 'all'
    $('calls-custom-box').hidden = true
    setSegActive('calls-preset', 'preset', 'all')
    loadCalls()
  }
  for (const qbtn of document.querySelectorAll('#calls-custom-box [data-quick]')) {
    qbtn.onclick = () => {
      const now = new Date()
      let fromD = new Date(now)
      let toD = new Date(now)
      const k = qbtn.dataset.quick
      if (k === 'last1h') fromD = new Date(now.getTime() - 3600_000)
      else if (k === 'last6h') fromD = new Date(now.getTime() - 6 * 3600_000)
      else if (k === 'today') { fromD.setHours(0, 0, 0, 0); toD.setHours(23, 59, 0, 0) }
      else if (k === 'yesterday') {
        fromD = new Date(now.getTime() - 86_400_000); fromD.setHours(0, 0, 0, 0)
        toD = new Date(now.getTime() - 86_400_000); toD.setHours(23, 59, 0, 0)
      }
      $('calls-from').value = toLocalDateTimeInput(fromD)
      $('calls-to').value = toLocalDateTimeInput(toD)
      state.callsFrom = $('calls-from').value
      state.callsTo = $('calls-to').value
      state.callsPreset = 'custom'
      loadCalls()
    }
  }

  $('calls-import-toggle').onclick = () => {
    const box = $('calls-import-box')
    box.hidden = !box.hidden
    if (!box.hidden) $('calls-import-path').focus()
  }
  $('calls-import-go').onclick = doImportWorkspace
  $('calls-import-path').onkeydown = e => { if (e.key === 'Enter') doImportWorkspace() }
  $('calls-refresh').onclick = () => loadCalls()

  wireSeg('calls-source', 'source', v => { state.callsSource = v; loadCalls() })
  $('calls-action').onchange = e => { state.callsAction = e.target.value; loadCalls() }
  $('calls-status').onchange = e => { state.callsStatus = e.target.value; loadCalls() }
  $('calls-sort').onchange = e => { state.callsSort = e.target.value; loadCalls() }
  $('calls-search').oninput = debounce(e => { state.callsSearch = e.target.value; loadCalls() }, 200)
  $('calls-export-csv').onclick = () => doExportCalls('csv')
  $('calls-export-json').onclick = () => doExportCalls('json')
  $('calls-load-more').onclick = () => loadCalls({ append: true })

  // Jobs controls
  wireSeg('jobs-scope', 'scope', v => { state.jobsScope = v; loadJobs() })
  $('jobs-refresh').onclick = loadJobs
  $('jobs-search').oninput = debounce(e => { state.jobsSearch = e.target.value; loadJobs() }, 200)
  for (const c of $('jobs-state-chips').querySelectorAll('.chip')) {
    c.onclick = () => {
      state.jobsState = c.dataset.state
      for (const x of $('jobs-state-chips').querySelectorAll('.chip')) x.classList.toggle('is-on', x === c)
      loadJobs()
    }
  }
  $('job-back').onclick = showJobsListView
  $('job-detail-refresh').onclick = () => { if (state.openJobId) loadJobDetail(state.openJobId) }

  // Run controls
  $('run-switch-model').onclick = () => {
    state.returnToRunAfterPick = true
    switchTab('models')
  }
  $('run-session-clear').onclick = () => {
    state.continueSession = null
    renderRunSessionBanner()
  }
  wireSeg('run-mode-seg', 'mode', setRunMode)
  $('run-task').oninput = updateCharCount
  $('run-task').onkeydown = e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault()
      doRun()
    }
  }
  for (const chip of document.querySelectorAll('.tpl-chips [data-tpl]')) {
    chip.onclick = () => {
      const tpl = TASK_TEMPLATES[chip.dataset.tpl]
      if (!tpl) return
      $('run-task').value = tpl.text
      setRunMode(tpl.mode)
      updateCharCount()
      $('run-task').focus()
    }
  }
  $('run-go').onclick = doRun

  // Models controls
  $('models-refresh').onclick = () => loadModels({ fresh: true })
  $('models-clear').onclick = async () => {
    const out = await guard(call('/api/select', { method: 'POST', body: { clear: true, cwd: state.workspace } }), '已恢复桌面版默认模型')
    if (out) {
      await loadModels()
      loadCalls()
    }
  }
  $('models-search').oninput = e => { state.modelSearch = e.target.value; renderModels() }

  // Global keyboard shortcuts
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      if (state.activeTab === 'jobs' && state.openJobId) {
        showJobsListView()
      } else if (state.activeTab === 'calls' && state.expandedCallIds.size) {
        state.expandedCallIds.clear()
        renderCalls()
      }
    } else if (e.key === '/' && !['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName)) {
      const map = { calls: 'calls-search', jobs: 'jobs-search', models: 'models-search' }
      const target = map[state.activeTab] ? $(map[state.activeTab]) : null
      if (target) {
        e.preventDefault()
        target.focus()
      }
    }
  })

  // Host workspace binding
  try {
    const fromUri = uris => {
      const first = (uris || [])[0]
      if (!first) return ''
      try {
        return decodeURIComponent(first.replace(/^file:\/\/\/?/, '')).replace(/\//g, '\\')
      } catch { return '' }
    }
    const adopt = w => {
      if (!w || w === state.workspace) return
      state.workspace = w
      if (!$('run-cwd').value) $('run-cwd').value = w
      renderHeader()
      loadModels()
      loadJobs()
      loadStats()
      if (state.activeTab === 'calls') loadCalls()
    }
    window.sidecar.getWorkspaceUris().then(uris => adopt(fromUri(uris))).catch(() => {})
    window.sidecar.onWorkspaceChange(uris => adopt(fromUri(uris)))
  } catch {}
}

wire()
setRunMode('workspace-write')
updateCharCount()
switchTab('dashboard')
loadModels()
loadJobs()
loadCalls()
refreshDshStatus()
startDshAuto()
