// agy-dsh-helper core (v1.2.0).
//
// Shared implementation behind both entry points:
//   - server/dsh-mcp.mjs          → MCP server the agent uses to dispatch & query work
//   - sidecars/dsh_panel/main.mjs → the clickable side panel the user drives
//
// v1.2.0 adaptation for DeepSeek Harness 0.4.0-rc.1:
//   - DSH 0.4.0-rc.1 keeps the ASAR runtime layout, the headless contract used
//     here (--profile/--patch/--json/--session-id/--permission-mode/
//     --approval-policy/--add-dir) and the session.v4.jsonl.zstd persistence.
//     The live `llm` catalog probe still reaches every configured provider;
//     pi-ai 1.11 changed the built-in catalog and WorkBuddy added models and
//     reasoning metadata, which the plugin reads live rather than hardcoding.
//     The 0.4.0 auxiliary-model settings and other profile changes do not
//     affect dispatch. A cache produced by another plugin version is still
//     invalidated and re-probed, including the version sign in the cache.
//
// v1.1.0 adaptation for DeepSeek Harness 0.3.0-rc.5:
//   - DSH 0.3.0-rc.5 keeps the ASAR runtime layout and the headless contract
//     used here (--profile/--patch/--json/--session-id/--permission-mode/
//     --approval-policy), and its llm service resolves reasoning efforts from
//     each adapter's advertised metadata. The catalog probe therefore keeps
//     reading the live directory; for every exact model that advertises
//     reasoning metadata the effort is reconciled against those ids before
//     dispatch (unsupported values fall back to defaultEffort, or are removed
//     when no default is advertised). Models whose metadata is absent still
//     lose an explicit effort, because rc.5 rejects it with
//     UNSUPPORTED_REASONING_EFFORT. A cache produced by another plugin
//     version is invalidated and re-probed, including the version sign in
//     the catalog cache.
//
// v3.5 adaptation for DeepSeek Harness 0.3.0-rc.3:
//   - The live model catalog no longer comes from dsh-pet's legacy HTTP bridge
//     (`GET /dsh-pet-7340/models` now answers 401 on the authenticated web host).
//     A short-lived probe plugin (server/catalog-probe.mjs) is run through the
//     installed DSH runtime and asks DSH's own `llm` service for the real
//     provider/model catalog plus each model's reasoning-effort metadata.
//     The result is cached in plugin_data/catalog-cache.json and refreshed.
//   - DSH 0.3.0-rc.3 validates `reasoningEffort` strictly against the exact
//     model's advertised efforts (dsh-llm resolveCallWithInfo →
//     UNSUPPORTED_REASONING_EFFORT). Before dispatch the plugin now checks the
//     selected (or desktop-default) model against that metadata and drops an
//     effort the model does not support, so a stale choice like
//     `workbuddy/deepseek-v4.1-flash + max` no longer fails the run.
//   - The model catalog can expose reasoning efforts per model; the panel
//     shows the live catalog even when the desktop agent host is offline.
//
// v3.4 upgrades over v3.3 (plugin renamed dsh-buddy → agy-dsh-helper):
//   - Real DSH online probe: the old dsh-pet log-port discovery broke when the
//     desktop helper stopped logging its port and DSH's own web host took over.
//     The probe now checks the local DSH web host (explicit env URL, cached
//     URL, or listening ports owned by DeepSeek Harness.exe) for DSH's own
//     response signature (`Connect to this Host` auth page or the web index).
//   - refreshDshStatus()/getDshStatus() exposed to the sidecar so the panel can
//     show live online/offline state and refresh it manually or on a timer.
//   - New plugin icon (assets/logo.png) and renamed managed profile suffix.
//
// v3.3 adaptation for DeepSeek Harness 0.3.0-rc.2:
//   - Resolves the installed DSH runtime automatically instead of hardcoding the
//     old unpacked `resources/app/.../lib/bin.js` path. Electron-packaged Desktop
//     builds ship their CLI inside `resources/app.asar`; plain Node cannot read
//     ASAR members, so the bundled Electron executable is launched in Node mode.
//   - Bundles the YAML parser in server/vendor so desktop-profile mirroring no
//     longer depends on where DSH keeps js-yaml inside its own installation.
//   - Mirrors the desktop profile's enabled model bundles the way DSH itself
//     resolves plugins: the generated profile manifest lists them in
//     `dsh.profile.bundles` and links their packages into the profile's own
//     node_modules, and the run overlay only patches their config by id.
//     Injecting file:// entries into the stock headless profile cannot resolve
//     the plugins' peer dependencies under DSH 0.3.0-rc.2's profile-scoped
//     module interception.
//
// v3.2 upgrades over v3.1:
//   - Append-only per-invocation ledger (plugin_data/<plugin>/invocations.jsonl)
//     capturing EVERY MCP tool call and panel action with millisecond timestamps,
//     resolved workspace, parameters summary, duration, status, error & linked job.
//   - Full time-range query engine (queryInvocations) supporting exact date /
//     datetime ranges, presets (today/yesterday/7d/30d/month/all/custom),
//     source/action/category/status/workspace/model/keyword filters, sorting,
//     pagination, hourly/daily histograms, and JSON/CSV export.
//   - Live job enrichment & historical backfill: invocations linked to a jobId
//     always reflect up-to-date state/tokens/steps; pre-v3.2 workspace jobs are
//     seamlessly indexed and queryable by time without duplication.
//   - Job detail trace reconstruction from <jobId>.jsonl logs, task prompt
//     retention, cross-workspace job browsing, and session continuation support.
//   - Atomic JSON persistence (temp file + rename) and known-workspaces registry.
//
// No npm install required (the vendored js-yaml is the only third-party file).

import { spawn, spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, createWriteStream, readFileSync, writeFileSync,
  appendFileSync, renameSync, readdirSync, unlinkSync, statSync, lstatSync, symlinkSync, readlinkSync,
} from 'node:fs'
import { dirname, join, resolve, isAbsolute, basename } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { load as yamlLoadRaw, Type as YamlType, DEFAULT_SCHEMA as YAML_DEFAULT_SCHEMA } from './vendor/js-yaml.mjs'

const SERVER_DIR = dirname(fileURLToPath(import.meta.url))
const PLUGIN_NAME = basename(dirname(SERVER_DIR))
const env = process.env
const expand = v => (v && !v.includes('${') ? v : '')

export const VERSION = '1.2.0'
const MANAGED_PROFILE_SUFFIX = '-agy-dsh-helper'

// New AGY_DSH_HELPER_* variables win over the legacy DSH_BUDDY_* names so an
// existing profile/mcp config keeps working after the rename.
const pickEnv = (...names) => {
  for (const n of names) {
    const v = expand(env[n])
    if (v) return v
  }
  return ''
}
const definedEnv = (...names) => {
  for (const n of names) {
    if (env[n] !== undefined) return env[n]
  }
  return undefined
}

// ---------------------------------------------------------------------------
// DSH runtime discovery (v3.3)
// ---------------------------------------------------------------------------

const DSH_EXE_NAME = 'DeepSeek Harness.exe'
const ASAR_REL = join('resources', 'app.asar')
const ASAR_DSH_CLI_REL = join(ASAR_REL, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const UNPACKED_DSH_CLI_REL = join('resources', 'app', 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const BUNDLED_NODE_REL = join('resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node.exe')

const isFile = p => {
  try { return Boolean(p) && existsSync(p) && statSync(p).isFile() } catch { return false }
}
const isDir = p => {
  try { return Boolean(p) && existsSync(p) && statSync(p).isDirectory() } catch { return false }
}

/** Extract the installation root from a path that lives under <root>/resources/. */
function installRootFromPath(p, roots) {
  if (!p || typeof p !== 'string') return
  const s = p.replace(/\//g, '\\')
  const lower = s.toLowerCase()
  for (const marker of ['\\resources\\app.asar\\', '\\resources\\app\\', '\\resources\\runtime\\', '\\resources\\app.asar', '\\resources\\app']) {
    const i = lower.indexOf(marker)
    if (i > 0) {
      roots.add(s.slice(0, i))
      return
    }
  }
}

function addRoot(roots, dir) {
  if (dir && isDir(dir)) roots.add(dir)
}

/** Ask Windows' uninstall registry for the installed Desktop executable. */
function registryInstallRoots() {
  const roots = []
  if (process.platform !== 'win32') return roots
  const hives = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ]
  for (const hive of hives) {
    let out = ''
    try {
      const r = spawnSync('reg.exe', ['query', hive, '/s', '/f', 'DeepSeek Harness', '/d'], {
        encoding: 'utf8', windowsHide: true, timeout: 4000,
      })
      if (r.status === 0 && r.stdout) out = r.stdout
    } catch {}
    for (const raw of String(out).split(/\r?\n/)) {
      const m = raw.match(/^\s*(DisplayIcon|InstallLocation)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/)
      if (!m) continue
      let val = m[2].trim().replace(/^"|"$/g, '')
      if (m[1] === 'DisplayIcon') {
        val = val.replace(/,\s*-?\d+\s*$/, '').trim()
        if (isFile(val)) {
          const dir = dirname(val)
          if (isDir(dir)) roots.push(dir)
          installRootFromPath(val, new Set(roots))
        }
      } else if (isDir(val)) {
        roots.push(val)
      }
    }
  }
  return roots
}

function collectInstallRoots(env) {
  const roots = new Set()
  const considerPath = p => {
    if (!p) return
    const s = p.replace(/\//g, '\\')
    if (basename(s).toLowerCase() === DSH_EXE_NAME.toLowerCase()) {
      addRoot(roots, dirname(s))
      return
    }
    installRootFromPath(s, roots)
  }
  // Running inside the Desktop carrier itself (Electron Node mode).
  considerPath(process.execPath)
  considerPath(env.DSH_NODE_EXECUTABLE)
  considerPath(env.DSH_INSTALL_DIR)
  considerPath(env.DSH_DESKTOP_EXE)
  considerPath(pickEnv('AGY_DSH_HELPER_BIN', 'DSH_BUDDY_BIN'))
  // Standard install locations.
  const local = env.LOCALAPPDATA || ''
  const pf = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files'
  for (const d of [
    local && join(local, 'Programs', 'DeepSeek Harness'),
    local && join(local, 'DeepSeek Harness'),
    join(pf, 'DeepSeek Harness'),
  ]) addRoot(roots, d)
  for (const r of registryInstallRoots()) addRoot(roots, r)
  return [...roots]
}

function desktopLauncherForRoot(root, env) {
  if (!root || !isDir(root)) return null
  const exe = join(root, DSH_EXE_NAME)
  const asar = join(root, ASAR_REL)
  // Electron's patched fs reports an ASAR archive as a directory, while plain
  // Node reports it as a regular file; only existence is common to both.
  if (isFile(exe) && existsSync(asar)) {
    // Inside an ASAR archive only Electron's patched fs can see members. Use the
    // same Electron Node carrier as the shipped resources/runtime/cli/bin/dsh.cmd.
    const cli = join(root, ASAR_DSH_CLI_REL)
    return {
      kind: 'electron-node',
      available: true,
      command: exe,
      cliPath: cli,
      argsPrefix: ['--expose-internals', cli],
      env: { ELECTRON_RUN_AS_NODE: '1' },
      display: `Electron Node (${basename(exe)}) → ${cli}`,
    }
  }
  const unpacked = join(root, UNPACKED_DSH_CLI_REL)
  if (isFile(unpacked)) {
    const bundledNode = join(root, BUNDLED_NODE_REL)
    const command = isFile(bundledNode) ? bundledNode : process.execPath
    const envExtra = process.versions.electron && command === process.execPath ? { ELECTRON_RUN_AS_NODE: '1' } : {}
    return {
      kind: 'node-script',
      available: true,
      command,
      cliPath: unpacked,
      argsPrefix: [unpacked],
      env: envExtra,
      display: `${basename(command)} → ${unpacked}`,
    }
  }
  return null
}

function unavailableLauncher(message) {
  return {
    kind: 'unavailable',
    available: false,
    command: '',
    cliPath: '',
    argsPrefix: [],
    env: {},
    display: 'unavailable',
    error: message,
  }
}

/**
 * Resolve how to launch DSH for this installation.
 * Priority: explicit DSH_BUDDY_BIN (plain JS, ASAR path, legacy unpacked path,
 * or official dsh.cmd) → auto-detected Desktop install → clear error.
 */
export function resolveDshLauncher(env = process.env) {
  const explicitBin = pickEnv('AGY_DSH_HELPER_BIN', 'DSH_BUDDY_BIN')
  const explicitNode = pickEnv('AGY_DSH_HELPER_NODE', 'DSH_BUDDY_NODE')
  const roots = collectInstallRoots(env)

  if (explicitBin) {
    const normalized = explicitBin.replace(/\//g, '\\')
    const lower = normalized.toLowerCase()
    const isDesktopLauncher = /\.(cmd|bat)$/i.test(normalized)
      || lower.includes('\\app.asar\\')
      || lower.includes('\\resources\\app\\')
      || basename(normalized).toLowerCase() === DSH_EXE_NAME.toLowerCase()
    if (!isDesktopLauncher && isFile(explicitBin)) {
      if (/\.(mjs|cjs|js)$/i.test(explicitBin)) {
        const command = explicitNode || process.execPath
        const isElectron = !explicitNode && Boolean(process.versions.electron)
        return {
          kind: isElectron ? 'electron-node' : 'node-script',
          available: true,
          command,
          cliPath: explicitBin,
          argsPrefix: [explicitBin],
          env: isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
          display: `${basename(command)} → ${explicitBin}`,
        }
      }
      return unavailableLauncher(`不支持的 AGY_DSH_HELPER_BIN：${explicitBin}（请指向 DSH 的 lib/bin.js，或留空让插件自动发现桌面版）`)
    }
    // Explicit path points into a packaged/legacy layout: derive its install root first.
    if (basename(normalized).toLowerCase() === DSH_EXE_NAME.toLowerCase() && isFile(normalized)) {
      const l = desktopLauncherForRoot(dirname(normalized), env)
      if (l) return l
    }
    const derived = new Set()
    installRootFromPath(normalized, derived)
    for (const root of derived) {
      const l = desktopLauncherForRoot(root, env)
      if (l) return l
    }
    if (!isDesktopLauncher) {
      return unavailableLauncher(`找不到 DSH CLI：${explicitBin}`)
    }
    // Explicit packaged path that did not resolve: fall through to auto-detection.
  }

  for (const root of roots) {
    const l = desktopLauncherForRoot(root, env)
    if (l) return l
  }
  return unavailableLauncher(
    explicitBin
      ? `找不到可用的 DSH 运行时：AGY_DSH_HELPER_BIN=${explicitBin} 无法解析，且未自动发现已安装的 DeepSeek Harness 桌面版`
      : '找不到可用的 DSH 运行时：未发现已安装的 DeepSeek Harness 桌面版，且未设置 AGY_DSH_HELPER_BIN',
  )
}

const LAUNCHER = resolveDshLauncher(env)

const overlayEnv = definedEnv('AGY_DSH_HELPER_OVERLAY', 'DSH_BUDDY_OVERLAY')

export const CFG = {
  bin: LAUNCHER.cliPath || LAUNCHER.command,
  node: LAUNCHER.command,
  runtime: LAUNCHER,
  profile: pickEnv('AGY_DSH_HELPER_PROFILE', 'DSH_BUDDY_PROFILE') || 'headless',
  dshHome: expand(env.DSH_HOME) || join(homedir(), '.dsh'),
  desktopProfile: pickEnv('AGY_DSH_HELPER_DESKTOP_PROFILE', 'DSH_BUDDY_DESKTOP_PROFILE') || 'desktop',
  overlay: overlayEnv === undefined
    ? join(SERVER_DIR, 'dsh-overlay.yml')
    : expand(overlayEnv),
  // Shared by the MCP server and the sidecar so panel actions and MCP calls
  // share one ledger & model selection. Derived from the plugin folder name,
  // which matches ${PLUGIN_DATA} in Antigravity.
  pluginData: pickEnv('AGY_DSH_HELPER_DATA', 'DSH_BUDDY_DATA')
    || join(homedir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME),
  defaultWaitSec: Number(pickEnv('AGY_DSH_HELPER_WAIT_SEC', 'DSH_BUDDY_WAIT_SEC') || 90),
  defaultTimeoutSec: Number(pickEnv('AGY_DSH_HELPER_TIMEOUT_SEC', 'DSH_BUDDY_TIMEOUT_SEC') || 1800),
  maxConcurrent: Number(pickEnv('AGY_DSH_HELPER_MAX_CONCURRENT', 'DSH_BUDDY_MAX_CONCURRENT') || 4),
  petEnabled: definedEnv('AGY_DSH_HELPER_PET', 'DSH_BUDDY_PET') !== '0',
  dataDirName: pickEnv('AGY_DSH_HELPER_DATA_DIR_NAME', 'DSH_BUDDY_DATA_DIR_NAME') || 'dsh-data',
  // Optional explicit DSH web host (e.g. http://127.0.0.1:57595). When empty
  // the probe auto-discovers listening ports owned by DeepSeek Harness.exe.
  webUrl: pickEnv('AGY_DSH_HELPER_WEB_URL', 'DSH_WEB_URL', 'DSH_BUDDY_WEB_URL'),
  // Set to "0" to probe only CFG.webUrl (no port scan / default port fallback).
  probeScan: definedEnv('AGY_DSH_HELPER_PROBE_SCAN', 'DSH_BUDDY_PROBE_SCAN') !== '0',
}

export const log = (...a) => process.stderr.write(`[agy-dsh-helper] ${a.join(' ')}\n`)
export const PERMISSION_MODES = ['read-only', 'workspace-write', 'danger-full-access']
const MODEL_PLUGIN_RE = /(?:^|[-/])(dsh-connect-|llm-|.*-free-model|.*-model-provider)/i
const clip = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + `…(+${s.length - n})` : s)
const sleep = ms => new Promise(r => setTimeout(r, ms))
const truthy = v => v === true || v === 'true' || v === '1'

if (LAUNCHER.available) log('DSH runtime:', LAUNCHER.display)
else log('DSH runtime unavailable:', LAUNCHER.error)

// ---------------------------------------------------------------------------
// Provider allow-list — the user asked for exactly these families
// ---------------------------------------------------------------------------

const ALLOWED_PROVIDER_IDS = new Set([
  'deepseek-official', 'deepseek-account',
  'xiaomi',
  'ali-bailian',
  'workbuddy', 'workbuddy-global',
  'trae',
  'loomy',
])
const ALLOWED_PROVIDER_NAME_RE = /^(deepseek|xiaomi|ali|workbuddy|trae|loomy)/i

export function isAllowedProvider(id, name) {
  if (ALLOWED_PROVIDER_IDS.has(String(id || ''))) return true
  return ALLOWED_PROVIDER_NAME_RE.test(String(name || ''))
}

// ---------------------------------------------------------------------------
// File, path & date helpers
// ---------------------------------------------------------------------------

/** Read a JSON file tolerating a UTF-8 BOM (Windows editors and PowerShell add one). */
function readJsonFile(file) {
  const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
  return JSON.parse(raw)
}

/** Atomic JSON write (temp + rename) to prevent truncated files under concurrent access. */
function writeJsonAtomic(file, obj) {
  mkdirSync(dirname(file), { recursive: true })
  const payload = JSON.stringify(obj, null, 2)
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, file)
  } catch {
    try { if (existsSync(tmp)) unlinkSync(tmp) } catch {}
    writeFileSync(file, payload, 'utf8')
  }
}

function appendJsonl(file, obj) {
  mkdirSync(dirname(file), { recursive: true })
  appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8')
}

export function normalizePath(p) {
  if (!p || typeof p !== 'string') return ''
  const trimmed = p.trim()
  if (!trimmed) return ''
  try {
    return resolve(trimmed).replace(/[\\/]+$/, s => (trimmed.length <= 3 ? s : ''))
  } catch {
    return trimmed
  }
}

function pathKey(p) {
  const n = normalizePath(p)
  return process.platform === 'win32' ? n.toLowerCase() : n
}

function wsDisplayName(p) {
  if (!p) return ''
  return String(p).split(/[\\/]/).filter(Boolean).pop() || String(p)
}

export function localDateKey(ts = Date.now()) {
  const d = new Date(ts)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function localDateTimeStr(ts) {
  if (!ts) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const p = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

/**
 * Parse a user/UI time boundary into epoch ms (in local timezone when no TZ offset is given).
 * Supports:
 *   - epoch ms number or digits string
 *   - YYYY-MM-DD (isEnd=false -> 00:00:00.000, isEnd=true -> 23:59:59.999)
 *   - YYYY-MM-DD[T ]HH:mm (isEnd=false -> :00.000, isEnd=true -> :59.999)
 *   - YYYY-MM-DD[T ]HH:mm:ss (isEnd=false -> .000, isEnd=true -> .999)
 *   - full ISO 8601 strings with Z / ±HH:MM
 */
export function parseTimeBound(val, { isEnd = false } = {}) {
  if (val === undefined || val === null || val === '') return null
  if (typeof val === 'number') return Number.isFinite(val) ? val : null
  const s = String(val).trim()
  if (!s) return null
  if (/^\d{10,15}$/.test(s)) {
    const n = Number(s)
    return s.length <= 10 ? n * 1000 : n
  }
  const mDate = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/)
  if (mDate) {
    const [, y, mo, da] = mDate.map(Number)
    return isEnd
      ? new Date(y, mo - 1, da, 23, 59, 59, 999).getTime()
      : new Date(y, mo - 1, da, 0, 0, 0, 0).getTime()
  }
  const mDt = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (mDt) {
    const y = Number(mDt[1])
    const mo = Number(mDt[2])
    const da = Number(mDt[3])
    const hh = Number(mDt[4])
    const mm = Number(mDt[5])
    const hasSec = mDt[6] !== undefined
    const ss = hasSec ? Number(mDt[6]) : (isEnd ? 59 : 0)
    const ms = isEnd ? 999 : 0
    return new Date(y, mo - 1, da, hh, mm, ss, ms).getTime()
  }
  const parsed = Date.parse(s)
  return Number.isNaN(parsed) ? null : parsed
}

const VALID_RANGES = new Set(['today', 'yesterday', '24h', '7d', '30d', 'month', 'all', 'custom'])

export function resolveTimeWindow({ range, preset, from, to } = {}) {
  const now = new Date()
  const nowMs = now.getTime()
  const dayMs = 86_400_000
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime()
  const todayEnd = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999).getTime()

  let fromMs = parseTimeBound(from, { isEnd: false })
  let toMs = parseTimeBound(to, { isEnd: true })
  const hasExplicit = fromMs !== null || toMs !== null

  const requested = preset || range
  const effectiveRange = hasExplicit
    ? 'custom'
    : (VALID_RANGES.has(requested) ? requested : 'all')

  if (!hasExplicit) {
    switch (effectiveRange) {
      case 'today':
        fromMs = todayStart
        toMs = todayEnd
        break
      case 'yesterday':
        fromMs = todayStart - dayMs
        toMs = todayStart - 1
        break
      case '24h':
        fromMs = nowMs - dayMs
        toMs = nowMs
        break
      case '7d':
        fromMs = todayStart - 6 * dayMs
        toMs = todayEnd
        break
      case '30d':
        fromMs = todayStart - 29 * dayMs
        toMs = todayEnd
        break
      case 'month':
        fromMs = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0).getTime()
        toMs = todayEnd
        break
      default:
        fromMs = 0
        toMs = 0
        break
    }
  } else {
    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      const tmp = fromMs
      fromMs = toMs
      toMs = tmp
    }
    if (fromMs === null) fromMs = 0
    if (toMs === null) toMs = 0
  }

  const singleDay = Boolean(
    fromMs > 0 && toMs > 0
    && (localDateKey(fromMs) === localDateKey(toMs) || (toMs - fromMs) <= dayMs + 1000)
  )

  return {
    range: effectiveRange,
    fromMs,
    toMs,
    fromIso: fromMs > 0 ? new Date(fromMs).toISOString() : null,
    toIso: toMs > 0 ? new Date(toMs).toISOString() : null,
    singleDay,
    todayStart,
    todayEnd,
  }
}

// ---------------------------------------------------------------------------
// Workspace registry + data layout
// ---------------------------------------------------------------------------

function knownWorkspacesFile() {
  return join(CFG.pluginData, 'known-workspaces.json')
}

export function loadKnownWorkspaces() {
  const file = knownWorkspacesFile()
  const list = []
  const seen = new Set()
  const add = p => {
    const n = normalizePath(p)
    if (!n) return
    const k = pathKey(n)
    if (seen.has(k)) return
    seen.add(k)
    list.push(n)
  }
  if (existsSync(file)) {
    try {
      const data = readJsonFile(file)
      for (const w of (data?.workspaces || [])) add(w)
    } catch (e) {
      log('known-workspaces.json unreadable:', e.message)
    }
  }
  const hint = readWorkspaceHint()
  if (hint?.workspace) add(hint.workspace)
  return list
}

export function rememberWorkspace(ws) {
  const n = normalizePath(ws)
  if (!n) return
  try {
    const list = loadKnownWorkspaces()
    const k = pathKey(n)
    if (list.some(w => pathKey(w) === k)) return
    list.unshift(n)
    writeJsonAtomic(knownWorkspacesFile(), {
      updatedAt: new Date().toISOString(),
      workspaces: list.slice(0, 60),
    })
  } catch (e) {
    log('known-workspaces write failed:', e.message)
  }
}

/** Read the workspace the Antigravity hook recorded for us. */
function readWorkspaceHint() {
  const file = join(CFG.pluginData, 'workspace.json')
  if (!existsSync(file)) return null
  try {
    const rec = readJsonFile(file)
    if (rec && typeof rec.workspace === 'string' && rec.workspace) return rec
  } catch (e) {
    log('workspace.json unreadable:', e.message)
  }
  return null
}

/**
 * Resolve the working root for a job.
 * Explicit cwd wins; otherwise fall back to the hook's record.
 */
export function resolveWorkspace(explicit) {
  if (explicit) {
    if (!isAbsolute(explicit)) throw new Error(`cwd 必须是绝对路径：${explicit}`)
    if (!existsSync(explicit)) throw new Error(`cwd 不存在：${explicit}`)
    if (!statSync(explicit).isDirectory()) throw new Error(`cwd 不是目录：${explicit}`)
    rememberWorkspace(explicit)
    return explicit
  }
  const hint = readWorkspaceHint()
  if (hint?.workspace && existsSync(hint.workspace)) {
    rememberWorkspace(hint.workspace)
    return hint.workspace
  }
  throw new Error(
    '拿不到当前工作区。请在 Antigravity 里随便发一条消息触发 SessionStart hook，' +
    '或者在面板里填工作区绝对路径。',
  )
}

/** Same as resolveWorkspace, but '' instead of throwing (for read-only views). */
export function safeWorkspace(explicit) {
  try { return resolveWorkspace(explicit) } catch { return '' }
}

/** All per-workspace state lives here. */
export function dataPaths(workspace) {
  const root = join(workspace, CFG.dataDirName)
  return {
    root,
    jobs: join(root, 'jobs'),
    sessions: join(root, 'sessions'),
    overlays: join(root, 'overlays'),
    artifacts: join(root, 'artifacts'),
    index: join(root, 'index.json'),
  }
}

function ensureDirs(paths) {
  for (const d of [paths.root, paths.jobs, paths.sessions, paths.overlays, paths.artifacts]) {
    try { mkdirSync(d, { recursive: true }) } catch (e) { log('mkdir failed:', d, e.message) }
  }
}

// ---------------------------------------------------------------------------
// Desktop profile mirroring
// ---------------------------------------------------------------------------

// DSH patch files can carry Cordis' `!!js` scalar tags. Treat them as opaque
// strings here: the plugin only mirrors plain config values and must not
// evaluate expressions from a profile file.
const DSH_YAML_SCHEMA = YAML_DEFAULT_SCHEMA.extend([
  new YamlType('tag:yaml.org,2002:js', { kind: 'scalar', construct: data => data }),
])
const yamlLoad = text => yamlLoadRaw(text, { schema: DSH_YAML_SCHEMA })

function readYamlSafe(file) {
  if (!existsSync(file)) return []
  try {
    const data = yamlLoad(readFileSync(file, 'utf8'))
    return Array.isArray(data) ? data : []
  } catch (e) {
    log(`yaml parse failed (${file}): ${e.message}`)
    return []
  }
}

function resolvePkgMain(pkgDir) {
  const pkgJsonPath = join(pkgDir, 'package.json')
  if (!existsSync(pkgJsonPath)) return null
  const pkg = readJsonFile(pkgJsonPath)
  let entry = pkg.main
  if (!entry && pkg.exports) {
    const root = pkg.exports['.'] ?? pkg.exports
    entry = typeof root === 'string' ? root : (root?.default || root?.import)
  }
  if (!entry) entry = 'index.js'
  const full = resolve(pkgDir, entry)
  return existsSync(full) ? pathToFileURL(full).href : null
}

/** Mirror the desktop profile's model plugins + llm providers into headless. */
export function syncFromDesktop() {
  const profDir = join(CFG.dshHome, 'profiles', CFG.desktopProfile)
  const patchEntries = readYamlSafe(join(profDir, 'cordis.patch.yml'))
  const byId = new Map()
  for (const e of patchEntries) if (e && typeof e === 'object' && e.id) byId.set(e.id, e)

  let pkgDeps = {}
  let bundleNames = []
  const pkgPath = join(profDir, 'package.json')
  if (existsSync(pkgPath)) {
    try {
      const pkg = readJsonFile(pkgPath)
      pkgDeps = pkg.dependencies || {}
      bundleNames = Array.isArray(pkg?.dsh?.profile?.bundles) ? pkg.dsh.profile.bundles : []
    } catch {}
  }

  const wanted = new Set()
  for (const name of Object.keys(pkgDeps)) if (MODEL_PLUGIN_RE.test(name)) wanted.add(name)
  for (const name of bundleNames) if (MODEL_PLUGIN_RE.test(name) && pkgDeps[name]) wanted.add(name)

  const inserts = []
  for (const pkgName of wanted) {
    const pkgDir = join(profDir, 'node_modules', ...pkgName.split('/'))
    const entryUrl = resolvePkgMain(pkgDir)
    if (!entryUrl) continue

    const pluginPatch = readYamlSafe(join(pkgDir, 'cordis.patch.yml'))
    let cordisId = pkgName.split('/').pop()
    let baseCfg = {}
    for (const item of pluginPatch) {
      for (const ins of item?.insert || []) {
        if (ins?.name === pkgName && ins?.id) {
          cordisId = ins.id
          if (ins.config && typeof ins.config === 'object') baseCfg = ins.config
        }
      }
    }
    const override = byId.get(cordisId)
    if (override?.disabled === true) continue
    inserts.push({
      id: cordisId,
      pkgName,
      pkgDir,
      entryUrl,
      name: entryUrl,
      isBundle: bundleNames.includes(pkgName),
      config: { ...baseCfg, ...(override?.config || {}) },
    })
  }

  return {
    piAiConfig: byId.get('llm-pi-ai')?.config || null,
    desktopDefaultModel: byId.get('agent-default-model')?.config || null,
    hasCredentials: byId.has('credentials'),
    disabledIds: [...byId.values()].filter(e => e?.disabled === true && e?.id).map(e => e.id),
    inserts,
  }
}

/** The managed profile directory used when the stock headless profile is selected. */
export function managedProfileDir() {
  return join(CFG.dshHome, 'profiles', `${CFG.profile}${MANAGED_PROFILE_SUFFIX}`)
}

/** Whether startJob should launch the generated managed profile instead of CFG.profile as-is. */
export function usesManagedProfile() {
  return CFG.profile === 'headless' || CFG.profile.endsWith(MANAGED_PROFILE_SUFFIX)
}

function isLinkEntry(p) {
  try { return Boolean(lstatSync(p).isSymbolicLink()) } catch { return false }
}

/**
 * Build/refresh the managed profile manifest and node_modules links so the
 * installed DSH loads the same enabled model bundles it loads for desktop.
 * The manifest is rewritten only when its content changes; the profile's own
 * cordis.patch.yml stays empty because all per-run config goes in --patch.
 */
export function syncManagedProfile(desk = syncFromDesktop()) {
  if (!usesManagedProfile()) return { dir: join(CFG.dshHome, 'profiles', CFG.profile), bundles: [], managed: false }
  const dir = managedProfileDir()
  const bundles = ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless']
  const deps = {}
  const links = []
  for (const ins of desk.inserts) {
    if (!ins.isBundle || bundles.includes(ins.pkgName)) continue
    bundles.push(ins.pkgName)
    deps[ins.pkgName] = '*'
    links.push({ from: ins.pkgDir, to: join(dir, 'node_modules', ...ins.pkgName.split('/')) })
  }
  const manifest = {
    name: `dsh-profile-${CFG.profile}${MANAGED_PROFILE_SUFFIX}`,
    private: true,
    dependencies: deps,
    dsh: { profile: { bundles } },
  }
  mkdirSync(dir, { recursive: true })
  const manifestPath = join(dir, 'package.json')
  const manifestText = JSON.stringify(manifest, null, 2) + '\n'
  try {
    const prev = existsSync(manifestPath) ? readFileSync(manifestPath, 'utf8') : null
    if (prev !== manifestText) writeFileSync(manifestPath, manifestText, 'utf8')
  } catch (e) {
    log('managed profile manifest write failed:', e.message)
  }
  for (const l of links) {
    try {
      mkdirSync(dirname(l.to), { recursive: true })
      if (existsSync(l.to) || isLinkEntry(l.to)) {
        if (isLinkEntry(l.to)) {
          let current = ''
          try { current = resolve(readlinkSync(l.to)) } catch {}
          if (current.toLowerCase() === resolve(l.from).toLowerCase()) continue
          // Stale link (e.g. desktop profile moved): refresh it to the current package dir.
          try { unlinkSync(l.to) } catch {}
        } else {
          // Never delete a real directory that might be user-owned; leave it alone.
          continue
        }
      }
      if (!existsSync(l.to)) {
        symlinkSync(l.from, l.to, 'junction')
      } else {
        continue
      }
    } catch (e) {
      log(`managed profile link failed (${l.from}):`, e.message)
    }
  }
  return { dir, bundles, managed: true }
}

// ---------------------------------------------------------------------------
// DSH online probe (v3.4) + legacy dsh-pet client
// ---------------------------------------------------------------------------

const DSH_DEFAULT_PORT = 57595
const DSH_PROBE_TIMEOUT_MS = 1500
const DSH_REPROBE_AFTER_MS = 25 * 1000
const DSH_PORT_CACHE_MS = 30 * 1000

/**
 * Does this HTTP response belong to the DSH web/desktop host?
 * DSH answers `/` with either its app index (200) or its token login page
 * (`Connect to this Host`, 401). Other local services that happen to sit on a
 * DSH-owned port (JSON 401 from an API key gate, a 404 text page, ...) are
 * rejected so they never flip the badge to "online".
 */
export function isDshResponse(status, body, contentType = '') {
  const text = typeof body === 'string' ? body : ''
  if (/connect to this host/i.test(text)) return 'auth-page'
  if (/deepseek\s*harness/i.test(text) && /text\/html/i.test(contentType || '')) return 'web-index'
  if (status === 200 && /text\/html/i.test(contentType || '') && /(<div[^>]+id=["']root["']|pairing\/client\.js|dsh-web)/i.test(text)) return 'web-index'
  return null
}

async function probeHttpRoot(baseUrl, timeoutMs = DSH_PROBE_TIMEOUT_MS) {
  let url
  try { url = new URL(baseUrl) } catch { return { online: false, reason: 'invalid-url' } }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return { online: false, reason: 'invalid-url' }
  const target = new URL('/', url).toString()
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  const t0 = Date.now()
  try {
    const res = await fetch(target, {
      method: 'GET',
      redirect: 'manual',
      headers: { accept: 'text/html,application/xhtml+xml' },
      signal: ctl.signal,
    })
    // Read a bounded slice of the body; the login page is ~13 KB.
    let body = ''
    if (res.body) {
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      let total = 0
      while (total < 200_000) {
        const { value, done } = await reader.read()
        if (done) break
        total += value.byteLength
        body += dec.decode(value, { stream: true })
        if (body.length > 60_000 || /Connect to this Host/i.test(body)) break
      }
      try { await reader.cancel() } catch {}
    }
    const latencyMs = Date.now() - t0
    const signature = isDshResponse(res.status, body, res.headers.get('content-type') || '')
    if (signature) return { online: true, status: res.status, signature, latencyMs, url: target }
    return { online: false, status: res.status, latencyMs, reason: 'not-dsh', url: target }
  } catch (e) {
    return { online: false, reason: e.name === 'AbortError' ? 'timeout' : 'unreachable', latencyMs: Date.now() - t0, url: target }
  } finally {
    clearTimeout(timer)
  }
}

function runQuick(cmd, args, timeoutMs = 2500) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: timeoutMs })
    return r.status === 0 && r.stdout ? String(r.stdout) : ''
  } catch { return '' }
}

/**
 * Listening loopback ports owned by a DSH desktop process. DSH binds its web
 * host with `--port 0`, so the port is dynamic; matching the process first
 * avoids probing unrelated local services.
 */
export function discoverDshListeningPorts() {
  if (process.platform !== 'win32') return []
  const tl = runQuick('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/FO', 'CSV', '/NH'])
  const pids = new Set()
  for (const line of tl.split(/\r?\n/)) {
    const m = line.match(/^"([^"]+)","(\d+)"/)
    if (m && /deepseek\s*harness/i.test(m[1])) pids.add(m[2])
  }
  if (!pids.size) return []
  const ns = runQuick('netstat', ['-ano', '-p', 'tcp'])
  const ports = new Set()
  for (const line of ns.split(/\r?\n/)) {
    // TCP    127.0.0.1:57595    0.0.0.0:0    LISTENING    36088
    const m = line.trim().match(/^TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i)
    if (!m) continue
    if (!pids.has(m[3])) continue
    const addr = m[1].replace(/^\[|\]$/g, '')
    if (addr !== '127.0.0.1' && addr !== '0.0.0.0' && addr !== '::1' && addr !== '::') continue
    ports.add(Number(m[2]))
  }
  return [...ports].sort((a, b) => a - b)
}

let dshCache = { status: null, url: null, urlAt: 0 }
let dshProbeInFlight = null

function normalizeBase(url) {
  try {
    const u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.origin
  } catch { return '' }
}

/**
 * Probe DSH right now (never returns a stale verdict).
 * Order: explicit env URL → previously working URL → fresh port scan →
 * default port. Concurrent callers share one in-flight probe.
 */
export async function refreshDshStatus(opts = {}) {
  if (dshProbeInFlight && !opts.forceNew) return dshProbeInFlight
  const run = (async () => {
    const checkedAt = new Date().toISOString()
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DSH_PROBE_TIMEOUT_MS
    const tried = []
    const tryBase = async (base, source) => {
      const norm = normalizeBase(base)
      if (!norm || tried.includes(norm)) return null
      tried.push(norm)
      const r = await probeHttpRoot(norm, timeoutMs)
      return { ...r, base: norm, source }
    }

    const explicit = normalizeBase(CFG.webUrl)
    if (explicit) {
      const r = await tryBase(explicit, 'env')
      if (r?.online) return finishStatus(r, checkedAt, tried)
    }
    let scanned = []
    if (explicit && !CFG.probeScan) {
      // Strict single-URL mode (explicit URL, scanning disabled): only the
      // configured host is trusted, never the dynamic port scan or default port.
      const only = await probeHttpRoot(explicit, timeoutMs)
      scanned = [{ ...only, base: explicit, source: 'env' }]
      dshCache.url = null
      dshCache.urlAt = 0
      return offlineStatus(scanned[0], checkedAt, tried)
    }
    if (CFG.probeScan) {
      if (dshCache.url && Date.now() - dshCache.urlAt < DSH_PORT_CACHE_MS) {
        const r = await tryBase(dshCache.url, 'cached')
        if (r?.online) return finishStatus(r, checkedAt, tried)
      }
      const ports = discoverDshListeningPorts()
      const results = await Promise.all(ports.map(p => tryBase(`http://127.0.0.1:${p}`, 'scan')))
      const hit = results.find(r => r?.online)
      if (hit) return finishStatus(hit, checkedAt, tried)
      if (!explicit) {
        const r = await tryBase(`http://127.0.0.1:${DSH_DEFAULT_PORT}`, 'default')
        if (r?.online) return finishStatus(r, checkedAt, tried)
      }
      scanned = results.filter(Boolean)
    }
    const last = scanned[0] || null
    return offlineStatus(last, checkedAt, tried, scanned.length || explicit)
  })()
  dshProbeInFlight = run
  try { return await run } finally { if (dshProbeInFlight === run) dshProbeInFlight = null }
}

function offlineStatus(last, checkedAt, tried, hadTargets = true) {
  dshCache.url = null
  dshCache.urlAt = 0
  const out = {
      ok: true,
      online: false,
      url: null,
      port: null,
      status: last?.status ?? null,
      latencyMs: last?.latencyMs ?? null,
      reason: hadTargets ? (last?.reason || 'unreachable') : 'not-running',
      checkedAt,
      tried,
      source: null,
      version: VERSION,
  }
  dshCache = { status: out, url: null, urlAt: Date.now() }
  return out
}

function finishStatus(r, checkedAt, tried) {
  dshCache.url = r.base
  dshCache.urlAt = Date.now()
  const u = new URL(r.base)
  const out = {
    ok: true,
    online: true,
    url: r.base,
    port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80),
    status: r.status,
    signature: r.signature,
    latencyMs: r.latencyMs,
    reason: 'ok',
    checkedAt,
    tried: [...tried],
    source: r.source,
    version: VERSION,
  }
  dshCache = { status: out, url: r.base, urlAt: Date.now() }
  return out
}

/** Last probe verdict, refreshing only when it is older than maxAgeMs. */
export async function getDshStatus({ maxAgeMs = DSH_REPROBE_AFTER_MS, timeoutMs } = {}) {
  if (dshCache.status && Date.now() - dshCache.urlAt < maxAgeMs) return dshCache.status
  return refreshDshStatus({ timeoutMs })
}

/** Synchronous snapshot for legacy `petOnline` fields. */
export function dshOnlineCached() {
  return Boolean(dshCache.status?.online)
}

// --- legacy dsh-pet client (unchanged contract; standalone pet HTTP may be absent) ---

let petPortCache = { port: null, at: 0 }

/** dsh-pet writes its port to its own log line; scanning ports gives false hits. */
export function findPetPort() {
  if (petPortCache.port && Date.now() - petPortCache.at < 10_000) return petPortCache.port
  const logFile = join(CFG.dshHome, 'dsh-pet', 'logs.txt')
  if (!existsSync(logFile)) return null
  try {
    const size = statSync(logFile).size
    const start = Math.max(0, size - 64 * 1024)
    const fd = readFileSync(logFile)
    const tail = fd.subarray(start).toString('utf8')
    const re = /dsh-pet desktop helper started \(config: http:\/\/127\.0\.0\.1:(\d+)\/dsh-pet-7340\/config\)/g
    let m, last = null
    while ((m = re.exec(tail))) last = m[1]
    if (!last) return null
    petPortCache = { port: Number(last), at: Date.now() }
    return petPortCache.port
  } catch (e) {
    log('pet log read failed:', e.message)
    return null
  }
}

export function petOnline() {
  return dshOnlineCached()
}

export async function petFetch(path, init) {
  if (!CFG.petEnabled) return null
  const port = findPetPort()
  if (!port) return null
  try {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), 3000)
    const res = await fetch(`http://127.0.0.1:${port}/dsh-pet-7340${path}`, { ...init, signal: ctl.signal })
    clearTimeout(timer)
    if (!res.ok) {
      log(`pet ${path} -> ${res.status}`)
      return null
    }
    return res
  } catch (e) {
    log(`pet ${path} failed: ${e.message}`)
    return null
  }
}

function clipCodepoints(s, n) {
  const arr = [...String(s ?? '')]
  return arr.length > n ? arr.slice(0, n - 1).join('') + '…' : arr.join('')
}

const PET_STATES = ['thinking', 'working', 'result', 'waiting', 'success', 'error']

function petWorkStatus(state, task) {
  if (!PET_STATES.includes(state)) return
  const body = JSON.stringify({ state, task: clipCodepoints(task, 40) })
  petFetch('/work-status', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  }).catch(() => {})
}

function petClearStatus() {
  petFetch('/work-status', { method: 'DELETE' }).catch(() => {})
}

function petBroadcast(text, durationMs = 8000) {
  petFetch('/broadcast?pet=main&surface=desktop', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: String(text), duration: durationMs, anim: false }),
  }).catch(() => {})
}

// ---------------------------------------------------------------------------
// Model catalog — live only
// ---------------------------------------------------------------------------

function selectionFile() {
  return join(CFG.pluginData, 'selection.json')
}

export function loadSelection() {
  const file = selectionFile()
  if (!existsSync(file)) return null
  try {
    const rec = readJsonFile(file)
    if (rec && typeof rec.provider === 'string' && typeof rec.model === 'string'
      && rec.provider && rec.model) {
      return {
        provider: rec.provider,
        model: rec.model,
        ...(rec.reasoningEffort ? { reasoningEffort: rec.reasoningEffort } : {}),
      }
    }
  } catch (e) {
    log('selection.json unreadable:', e.message)
  }
  return null
}

export function saveSelection(sel) {
  try {
    mkdirSync(CFG.pluginData, { recursive: true })
    if (sel) {
      writeJsonAtomic(selectionFile(), { ...sel, updatedAt: new Date().toISOString() })
    } else if (existsSync(selectionFile())) {
      unlinkSync(selectionFile())
    }
  } catch (e) {
    log('selection.json write failed:', e.message)
    throw new Error(`保存模型选择失败：${e.message}`)
  }
}

export function resolveModel() {
  const saved = loadSelection()
  if (saved) return { sel: saved, source: 'saved' }
  return { sel: null, source: 'desktop' }
}

let bundledCatalog = null
function loadBundledCatalog() {
  if (bundledCatalog) return bundledCatalog
  const file = join(SERVER_DIR, 'models.json')
  if (!existsSync(file)) return (bundledCatalog = { summary: null, models: [] })
  try {
    bundledCatalog = readJsonFile(file)
  } catch (e) {
    log('models.json parse failed:', e.message)
    bundledCatalog = { summary: null, models: [] }
  }
  return bundledCatalog
}

const CATALOG_CACHE_NAME = 'catalog-cache.json'
// v2: the catalog is the user's DSH dialog-selectable set, probed with the
// desktop profile's own LLM plugin configuration. Older caches (full live
// roster without the user's selection) must never be served after upgrade.
const CATALOG_CACHE_SCHEMA = 2
const CATALOG_TTL_MS = Math.max(10, Number(pickEnv('AGY_DSH_HELPER_CATALOG_TTL_SEC', 'DSH_BUDDY_CATALOG_TTL_SEC') || 300)) * 1000
const CATALOG_PROBE_TIMEOUT_MS = Math.max(2000, Number(pickEnv('AGY_DSH_HELPER_CATALOG_TIMEOUT_MS', 'DSH_BUDDY_CATALOG_TIMEOUT_MS') || 20000))
const catalogProbeEnabled = definedEnv('AGY_DSH_HELPER_CATALOG_PROBE', 'DSH_BUDDY_CATALOG_PROBE') !== '0'
let catalogProbeInFlight = null

function catalogCacheFile() {
  return join(CFG.pluginData, CATALOG_CACHE_NAME)
}

function normalizeReasoning(reasoning) {
  if (!reasoning || typeof reasoning !== 'object') return null
  const efforts = Array.isArray(reasoning.efforts)
    ? reasoning.efforts
        .map(e => (typeof e === 'string' ? e : e && typeof e.id === 'string' ? e.id : ''))
        .filter(Boolean)
    : Array.isArray(reasoning.supportedEfforts)
      ? reasoning.supportedEfforts.filter(e => typeof e === 'string' && e)
      : []
  if (!efforts.length && !reasoning.defaultEffort) return null
  return {
    efforts: [...new Set(efforts)],
    ...(reasoning.defaultEffort ? { defaultEffort: String(reasoning.defaultEffort) } : {}),
  }
}

/** Signature of the desktop profile files; changing them invalidates the cached catalog. */
function desktopProfileSignature() {
  const profDir = join(CFG.dshHome, 'profiles', CFG.desktopProfile)
  const parts = []
  for (const f of ['package.json', 'cordis.patch.yml']) {
    try {
      const st = statSync(join(profDir, f))
      parts.push(`${f}:${st.size}:${Math.round(st.mtimeMs)}`)
    } catch {
      parts.push(`${f}:missing`)
    }
  }
  return parts.join('|')
}

function readCatalogCache() {
  const file = catalogCacheFile()
  if (!existsSync(file)) return null
  try {
    const data = readJsonFile(file)
    if (!data || typeof data !== 'object' || !Array.isArray(data.providers)) return null
    if (data.schema !== CATALOG_CACHE_SCHEMA) return null
    return data
  } catch {
    return null
  }
}

function flattenProbeProviders(providers) {
  const flat = []
  for (const p of providers || []) {
    if (!p || typeof p.id !== 'string') continue
    for (const m of p.models || []) {
      if (!m || typeof m.id !== 'string') continue
      const reasoning = normalizeReasoning(m.reasoning)
      flat.push({
        provider: p.id,
        providerName: p.name || p.id,
        model: m.id,
        modelName: m.name || m.id,
        ...(reasoning ? { reasoning } : {}),
      })
    }
  }
  return flat
}

/**
 * Run the short-lived probe plugin inside the installed DSH runtime (managed
 * profile + real desktop model bundles). The probe enumerates providers and
 * models through DSH's own `llm` service, then exits by itself.
 */
function runCatalogProbe() {
  return new Promise((resolve, reject) => {
    if (!CFG.runtime.available) {
      reject(new Error(CFG.runtime.error || '找不到可用的 DSH 运行时'))
      return
    }
    const nonce = randomBytes(8).toString('hex')
    const workDir = join(CFG.pluginData, 'catalog')
    mkdirSync(workDir, { recursive: true })
    const outFile = join(workDir, `catalog-${nonce}.json`)
    const patchFile = join(workDir, `catalog-${nonce}-patch.json`)
    const cleanup = () => {
      for (const f of [outFile, patchFile]) {
        try { if (existsSync(f)) unlinkSync(f) } catch {}
      }
    }
    let child
    let stderrTail = ''
    let finished = false
    let timer = null
    const done = (err, value) => {
      if (finished) return
      finished = true
      if (timer) clearTimeout(timer)
      try { if (child && !child.killed && child.exitCode === null) child.kill() } catch {}
      cleanup()
      if (err) reject(err)
      else resolve(value)
    }
    try {
      const desk = syncFromDesktop()
      const managed = syncManagedProfile(desk)
      const profile = managed.managed ? `${CFG.profile}${MANAGED_PROFILE_SUFFIX}` : CFG.profile
      const probeEntry = pathToFileURL(join(SERVER_DIR, 'catalog-probe.mjs')).href
      const patch = [
        { id: 'headless-runner', disabled: true },
        { id: 'credentials', disabled: false },
        // v3.5.2: the headless bundle disables the interactive sign-in stack
        // (credentials, authorization, deepseek-account). Without these three
        // re-enabled, llm.listModels('deepseek-account') always returns [] even
        // when the desktop is signed in, hiding DSH's built-in DeepSeek models.
        { id: 'authorization', disabled: false },
        { id: 'deepseek-account', disabled: false },
      ]
      // Apply the SAME desktop LLM plugin configuration the live DSH host
      // uses. Without it the managed profile loads desktop bundles with their
      // defaults: WorkBuddy then ignores enabledModelIds entirely (empty
      // selection = all models) and llm-pi-ai stays dormant. The dialog picker
      // filters WorkBuddy by the user's selection, so only the configured,
      // selectable models must be reported here.
      if (desk.piAiConfig) patch.push({ id: 'llm-pi-ai', config: desk.piAiConfig })
      if (managed.managed) {
        for (const ins of desk.inserts) {
          if (!ins.isBundle) patch.push({ insert: [{ id: ins.id, name: ins.entryUrl, config: ins.config }] })
          else patch.push({ id: ins.id, config: ins.config })
        }
      } else if (desk.inserts.length) {
        patch.push({ insert: desk.inserts.map(({ id, name, config }) => ({ id, name, config })) })
      }
      patch.push({ insert: [{ id: 'agy-dsh-helper-catalog-probe', name: probeEntry }] })
      writeFileSync(patchFile, JSON.stringify(patch), 'utf8')
      const args = [...CFG.runtime.argsPrefix, '--profile', profile, '--patch', patchFile]
      child = spawn(CFG.runtime.command, args, {
        cwd: workDir,
        env: {
          ...env,
          ...CFG.runtime.env,
          AGY_DSH_HELPER_CATALOG_OUT: outFile,
          AGY_DSH_HELPER_CATALOG_TIMEOUT_MS: String(CATALOG_PROBE_TIMEOUT_MS - 2000),
          AGY_DSH_HELPER_CATALOG_NONCE: nonce,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      })
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', chunk => { stderrTail = (stderrTail + chunk).slice(-4000) })
      child.on('error', e => done(new Error(`catalog probe spawn failed: ${e.message}`)))
      child.on('close', code => {
        if (!existsSync(outFile)) {
          const tail = stderrTail.split(/\r?\n/).filter(l => l.trim()).slice(-4).join(' | ')
          done(new Error(`catalog probe produced no output (exit ${code})${tail ? `: ${tail}` : ''}`))
          return
        }
        try {
          const data = readJsonFile(outFile)
          if (!data || data.ok !== true || !Array.isArray(data.providers)) {
            done(new Error(`catalog probe failed: ${data?.error || data?.why || 'invalid output'}`))
            return
          }
          if (data.nonce && data.nonce !== nonce) {
            done(new Error('catalog probe output nonce mismatch'))
            return
          }
          done(null, { at: Date.now(), sig: desktopProfileSignature(), providers: data.providers })
        } catch (e) {
          done(new Error(`catalog probe output unreadable: ${e.message}`))
        }
      })
      timer = setTimeout(() => done(new Error(`catalog probe timed out after ${CATALOG_PROBE_TIMEOUT_MS}ms`)), CATALOG_PROBE_TIMEOUT_MS)
    } catch (e) {
      done(e)
    }
  })
}

/**
 * Return the freshest catalog cache, running the DSH llm probe when the cache
 * is missing, older than TTL, or the desktop profile changed. Concurrent
 * callers share one probe process. Returns { cache, error }.
 */
async function ensureCatalog({ fresh = false } = {}) {
  const cached = readCatalogCache()
  const sig = desktopProfileSignature()
  const usable = cached && cached.sig === sig && cached.version === VERSION && Number.isFinite(cached.at)
    && (Date.now() - cached.at) < CATALOG_TTL_MS && Array.isArray(cached.providers)
  if (!fresh && usable) return { cache: cached, error: null }
  if (!catalogProbeEnabled) {
    return { cache: null, error: null, disabled: true }
  }
  if (!CFG.runtime.available) {
    return { cache: usable ? cached : null, error: CFG.runtime.error || '找不到可用的 DSH 运行时' }
  }
  if (!catalogProbeInFlight) {
    catalogProbeInFlight = runCatalogProbe().finally(() => { catalogProbeInFlight = null })
  }
  try {
    const result = await catalogProbeInFlight
    const record = { ...result, schema: CATALOG_CACHE_SCHEMA, scope: 'dialog-selected', cachedAt: new Date(result.at).toISOString(), version: VERSION }
    try {
      mkdirSync(CFG.pluginData, { recursive: true })
      writeJsonAtomic(catalogCacheFile(), record)
    } catch (e) {
      log('catalog cache write failed:', e.message)
    }
    return { cache: record, error: null }
  } catch (e) {
    log('catalog probe failed:', e.message)
    return { cache: usable ? cached : null, error: e.message }
  }
}

function groupProviders(models) {
  const groups = new Map()
  for (const m of models) {
    if (!groups.has(m.provider)) groups.set(m.provider, { id: m.provider, name: m.providerName, models: [] })
    groups.get(m.provider).models.push({
      id: m.model,
      name: m.modelName,
      ...(m.reasoning ? { reasoning: m.reasoning } : {}),
    })
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * Synchronous lookup of one model's advertised reasoning metadata from the cache.
 * Returns { found, reasoning } where found tells whether the exact provider/model
 * was present in the live catalog; reasoning is null for models without any
 * reasoning metadata (DSH 0.3.0-rc.3 then rejects any explicit reasoningEffort).
 */
export function modelReasoningMetadata(provider, model) {
  const cache = readCatalogCache()
  for (const p of cache?.providers || []) {
    if (!p || p.id !== provider) continue
    const hit = (p.models || []).find(m => m && m.id === model)
    if (!hit) continue
    return { found: true, reasoning: normalizeReasoning(hit.reasoning) }
  }
  return { found: false, reasoning: null }
}

/** Current cached live catalog (no probe), for synchronous callers. */
export function readCachedCatalog() {
  return readCatalogCache()
}

export async function getCatalog(opts = {}) {
  const fetchedAt = new Date().toISOString()
  const fresh = opts === true || opts?.fresh === true || opts?.fresh === '1' || opts?.fresh === 'true'
  const { cache, error, disabled } = await ensureCatalog({ fresh })
  const liveModels = flattenProbeProviders(cache?.providers || [])
    .filter(m => isAllowedProvider(m.provider, m.providerName))
  if (liveModels.length) {
    return {
      live: true,
      source: 'dsh llm',
      fetchedAt,
      cachedAt: cache.at ? new Date(cache.at).toISOString() : null,
      snapshotAt: null,
      stale: Boolean(error),
      ...(error ? { probeError: error } : {}),
      models: liveModels,
      providers: groupProviders(liveModels),
    }
  }
  // Do NOT fall back to the bundled 2026-12-05 snapshot. It is a stale probe
  // of providers/models that the user has not selected (or may not even have
  // accounts for); showing it would put unselectable models back in front of
  // them. Without a live DSH answer the honest list is empty + the reason.
  return {
    live: false,
    source: 'unavailable',
    fetchedAt,
    cachedAt: null,
    snapshotAt: null,
    stale: Boolean(error),
    ...(error ? { probeError: error } : {}),
    ...(disabled ? { probeDisabled: true } : {}),
    models: [],
    providers: [],
  }
}

/** Force a fresh probe from DSH's llm service (panel refresh button / tests). */
export async function refreshCatalog() {
  return getCatalog({ fresh: true })
}

// ---------------------------------------------------------------------------
// Panel-facing state
// ---------------------------------------------------------------------------

export function getState(cwd) {
  const workspace = safeWorkspace(cwd)
  return {
    ok: true,
    version: VERSION,
    workspace,
    knownWorkspaces: loadKnownWorkspaces(),
    petOnline: petOnline(),
    dshStatus: dshCache.status,
    selection: loadSelection(),
    maxConcurrent: CFG.maxConcurrent,
    running: runningCount(),
  }
}

export async function getCatalogState(cwd, opts = {}) {
  const cat = await getCatalog({ fresh: opts?.fresh })
  const workspace = safeWorkspace(cwd)
  // Attach usage counts per provider/model so the panel can surface frequently used models
  const usageCounts = {}
  try {
    for (const j of loadAllJobsMap(workspace).values()) {
      if (j.model) usageCounts[j.model] = (usageCounts[j.model] || 0) + 1
    }
  } catch {}
  return {
    ok: true,
    ...cat,
    usageCounts,
    workspace,
    selection: loadSelection(),
    petOnline: cat.live,
    dshStatus: dshCache.status,
    ...(cat.live ? { reasoningCoverage: countReasoningCoverage(cat) } : {}),
  }
}

function countReasoningCoverage(cat) {
  const models = cat.models || []
  const withMeta = models.filter(m => m.reasoning && Array.isArray(m.reasoning.efforts) && m.reasoning.efforts.length)
  return { models: models.length, withMetadata: withMeta.length }
}

/** Panel click → persistent choice. */
export async function selectModel(d = {}) {
  const t0 = Date.now()
  if (d.clear) {
    saveSelection(null)
    recordPanelCall('panel_clear_model', {
      ok: true,
      cwd: d.cwd,
      ms: Date.now() - t0,
      label: '恢复桌面版默认模型',
      resultSummary: '已清除自定义模型，任务将使用 DSH 桌面版默认模型',
    })
    return { ok: true, selection: null }
  }
  const provider = String(d.provider || '').trim()
  const model = String(d.model || '').trim()
  if (!provider || !model) throw new Error('provider 和 model 必须一起给（或者传 clear=true 清除）。')

  const cat = await getCatalog()
  const hit = cat.models.find(m => m.provider === provider && m.model === model)
  if (!hit) {
    const errMsg = `DSH 对话可选模型里没有 ${provider}/${model}（${cat.live ? '实时目录' : '当前未读取到实时模型清单'}）。点「刷新」重新拉一次。`
    recordPanelCall('panel_select', {
      ok: false,
      cwd: d.cwd,
      ms: Date.now() - t0,
      model: `${provider}/${model}`,
      label: `切换模型 ${provider}/${model}`,
      argsSummary: { provider, model },
      error: errMsg,
    })
    throw new Error(errMsg)
  }
  const sel = { provider, model }
  if (d.reasoningEffort) sel.reasoningEffort = String(d.reasoningEffort)
  saveSelection(sel)
  recordPanelCall('panel_select', {
    ok: true,
    cwd: d.cwd,
    ms: Date.now() - t0,
    model: `${provider}/${model}`,
    label: `选定模型 ${hit.modelName || model}`,
    argsSummary: sel,
    resultSummary: `已切换为 ${provider}/${model}${cat.live ? '（DSH 对话可选）' : ''}`,
  })
  return { ok: true, selection: loadSelection(), live: cat.live }
}

// ---------------------------------------------------------------------------
// Job store (persisted per workspace + global history)
// ---------------------------------------------------------------------------

/** @type {Map<string, any>} live processes, keyed by job id */
const running = new Map()

function loadIndex(paths) {
  if (!existsSync(paths.index)) return []
  try {
    const data = readJsonFile(paths.index)
    return Array.isArray(data.jobs) ? data.jobs : []
  } catch (e) {
    log('index.json unreadable:', e.message)
    return []
  }
}

function pidAlive(pid) {
  if (!pid) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function saveIndex(paths, jobs) {
  try {
    writeJsonAtomic(paths.index, { updatedAt: new Date().toISOString(), jobs })
  } catch (e) {
    log('index.json write failed:', e.message)
  }
}

function reconcileIndex(paths) {
  const jobs = loadIndex(paths)
  let dirty = false
  for (const rec of jobs) {
    if (rec.state !== 'running') continue
    if (running.has(rec.id)) continue
    if (pidAlive(rec.pid)) continue
    rec.state = 'failed'
    rec.endedAt = rec.endedAt || Date.now()
    rec.error = { code: 'STALE', message: '进程已不在（宿主或面板重启过），这次任务没有跑完。' }
    dirty = true
    try { upsertUsageHistory(rec) } catch {}
  }
  if (dirty) saveIndex(paths, jobs)
  return jobs
}

// ---------------------------------------------------------------------------
// Global usage history & append-only Invocation Ledger
// ---------------------------------------------------------------------------

function usageHistoryFile() {
  return join(CFG.pluginData, 'usage-history.json')
}

function mcpCallsFile() {
  return join(CFG.pluginData, 'mcp-calls.json')
}

export function invocationsFile() {
  return join(CFG.pluginData, 'invocations.jsonl')
}

export const ACTION_META = {
  dsh_run: { source: 'mcp', category: 'dispatch', title: 'AI 派活' },
  dsh_job: { source: 'mcp', category: 'query', title: '查任务进度' },
  dsh_jobs: { source: 'mcp', category: 'query', title: '列任务列表' },
  dsh_cancel: { source: 'mcp', category: 'control', title: 'AI 中止任务' },
  dsh_history: { source: 'mcp', category: 'query', title: '查调用记录' },
  panel_run: { source: 'panel', category: 'dispatch', title: '面板派活' },
  panel_cancel: { source: 'panel', category: 'control', title: '面板中止' },
  panel_select: { source: 'panel', category: 'config', title: '切换模型' },
  panel_clear_model: { source: 'panel', category: 'config', title: '恢复默认模型' },
  panel_import: { source: 'panel', category: 'config', title: '导入工作区历史' },
}

const MCP_TOOL_NAMES = ['dsh_run', 'dsh_job', 'dsh_jobs', 'dsh_cancel', 'dsh_history']

function loadUsageHistory() {
  const file = usageHistoryFile()
  if (!existsSync(file)) return []
  try {
    const data = readJsonFile(file)
    return Array.isArray(data?.jobs) ? data.jobs : []
  } catch (e) {
    log('usage-history.json unreadable:', e.message)
    return []
  }
}

function saveUsageHistory(jobs) {
  try {
    writeJsonAtomic(usageHistoryFile(), { updatedAt: new Date().toISOString(), jobs })
  } catch (e) {
    log('usage-history.json write failed:', e.message)
  }
}

function upsertUsageHistory(rec) {
  try {
    const jobs = loadUsageHistory()
    const i = jobs.findIndex(j => j.id === rec.id)
    if (i >= 0) jobs[i] = rec
    else jobs.unshift(rec)
    saveUsageHistory(jobs.slice(0, 10000))
    if (rec.cwd) rememberWorkspace(rec.cwd)
  } catch (e) {
    log('usage-history upsert failed:', e.message)
  }
}

function loadMcpCalls() {
  const file = mcpCallsFile()
  const empty = { total: 0, errors: 0, byTool: {}, byDay: {} }
  if (!existsSync(file)) return empty
  try {
    const data = readJsonFile(file)
    return {
      total: Number(data?.total || 0),
      errors: Number(data?.errors || 0),
      byTool: data?.byTool && typeof data.byTool === 'object' ? data.byTool : {},
      byDay: data?.byDay && typeof data.byDay === 'object' ? data.byDay : {},
    }
  } catch (e) {
    log('mcp-calls.json unreadable:', e.message)
    return empty
  }
}

function sanitizeArgs(args) {
  if (!args || typeof args !== 'object') return null
  const out = {}
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined || v === null || v === '') continue
    if (typeof v === 'string') out[k] = clip(v, 300)
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else if (Array.isArray(v)) out[k] = v.slice(0, 10).map(x => clip(String(x), 120))
    else out[k] = clip(JSON.stringify(v), 200)
  }
  return Object.keys(out).length ? out : null
}

/**
 * Append one immutable invocation record to invocations.jsonl.
 * Concurrency-safe across the MCP server and Sidecar processes.
 */
export function recordInvocation(entry = {}) {
  try {
    const ts = Number(entry.ts) || Date.now()
    const action = String(entry.action || 'unknown')
    const meta = ACTION_META[action] || {
      source: entry.source || 'mcp',
      category: entry.category || 'query',
      title: action,
    }
    const resolvedCwd = normalizePath(entry.cwd || safeWorkspace(''))
    if (resolvedCwd && existsSync(resolvedCwd)) rememberWorkspace(resolvedCwd)

    const tok = entry.tokens || {}
    const record = {
      id: entry.id || ('call-' + ts.toString(36) + '-' + randomBytes(2).toString('hex')),
      ts,
      iso: new Date(ts).toISOString(),
      date: localDateKey(ts),
      hour: new Date(ts).getHours(),
      source: entry.source || meta.source,
      action,
      category: entry.category || meta.category,
      ok: entry.ok !== false,
      durationMs: Math.max(0, Math.round(Number(entry.durationMs ?? entry.ms) || 0)),
      cwd: resolvedCwd,
      workspaceName: wsDisplayName(resolvedCwd),
      jobId: entry.jobId || null,
      label: clip(String(entry.label || meta.title), 120),
      model: entry.model || null,
      permissionMode: entry.permissionMode || null,
      sessionId: entry.sessionId || null,
      argsSummary: sanitizeArgs(entry.argsSummary),
      resultSummary: entry.resultSummary ? clip(String(entry.resultSummary), 320) : '',
      error: entry.error ? clip(String(entry.error), 320) : null,
      tokens: {
        input: Number(tok.input || 0),
        output: Number(tok.output || 0),
        cacheRead: Number(tok.cacheRead || 0),
        cacheWrite: Number(tok.cacheWrite || 0),
      },
      steps: Number(entry.steps || 0),
      jobState: entry.jobState || null,
      backfilled: Boolean(entry.backfilled),
    }

    appendJsonl(invocationsFile(), record)
    return record
  } catch (e) {
    log('invocations.jsonl append failed:', e.message)
    return null
  }
}

export function recordPanelCall(action, opts = {}) {
  return recordInvocation({
    source: 'panel',
    action,
    ...opts,
  })
}

/**
 * Record an MCP tool invocation into BOTH the append-only invocation ledger
 * and the backwards-compatible mcp-calls.json aggregate counter.
 */
export function recordToolCall(toolName, opts = {}) {
  const { ok = true, cwd = '', ms = 0 } = opts
  const name = String(toolName || 'unknown')
  const rec = recordInvocation({
    source: 'mcp',
    action: name,
    ok,
    cwd,
    durationMs: ms,
    jobId: opts.jobId,
    label: opts.label,
    model: opts.model,
    permissionMode: opts.permissionMode,
    sessionId: opts.sessionId,
    argsSummary: opts.argsSummary,
    resultSummary: opts.resultSummary,
    error: opts.error,
    tokens: opts.tokens,
    steps: opts.steps,
    jobState: opts.jobState,
  })

  try {
    const data = loadMcpCalls()
    data.total += 1
    if (!ok) data.errors += 1

    const t = data.byTool[name] || { count: 0, errors: 0, totalMs: 0 }
    t.count = (t.count || 0) + 1
    if (!ok) t.errors = (t.errors || 0) + 1
    t.totalMs = (t.totalMs || 0) + Math.max(0, Math.round(Number(ms) || 0))
    data.byTool[name] = t

    const day = localDateKey()
    const d = data.byDay[day] || { total: 0, errors: 0, byTool: {} }
    d.total = (d.total || 0) + 1
    if (!ok) d.errors = (d.errors || 0) + 1
    if (!d.byTool || typeof d.byTool !== 'object') d.byTool = {}
    d.byTool[name] = (d.byTool[name] || 0) + 1
    data.byDay[day] = d

    const dayKeys = Object.keys(data.byDay).sort()
    if (dayKeys.length > 365) {
      for (const k of dayKeys.slice(0, dayKeys.length - 365)) delete data.byDay[k]
    }

    writeJsonAtomic(mcpCallsFile(), { updatedAt: new Date().toISOString(), ...data })
  } catch (e) {
    log('mcp-calls write failed:', e.message)
  }

  return rec
}

/** Merge a live job into its index entry and global usage history. */
function upsertIndex(paths, job) {
  const jobs = loadIndex(paths)
  const rec = {
    id: job.id,
    label: job.label,
    task: clip(job.task, 2000),
    state: job.state,
    source: job.source || 'mcp',
    sessionId: job.sessionId || null,
    cwd: job.cwd,
    permissionMode: job.permissionMode,
    model: job.model || null,
    reasoningEffort: job.reasoningEffort || null,
    effortNote: job.effortNote || null,
    pid: job.child?.pid || null,
    steps: job.steps,
    tokens: {
      input: job.tokensIn,
      output: job.tokensOut,
      cacheRead: job.tokensCacheRead || 0,
      cacheWrite: job.tokensCacheWrite || 0,
    },
    toolCallCount: (job.toolCalls || []).length,
    toolCallErrors: (job.toolCalls || []).filter(t => t.status === 'error').length,
    toolCalls: (job.toolCalls || []).slice(-30),
    startedAt: job.startedAt,
    endedAt: job.endedAt || null,
    finalText: clip(job.finalText || '', 4000),
    error: job.error || null,
    logPath: job.logPath,
  }
  const i = jobs.findIndex(j => j.id === job.id)
  if (i >= 0) jobs[i] = rec
  else jobs.unshift(rec)
  saveIndex(paths, jobs.slice(0, 500))
  upsertUsageHistory(rec)
}

function newJobId() {
  return 'job-' + Date.now().toString(36) + '-' + randomBytes(2).toString('hex')
}

export function runningCount() {
  let n = 0
  for (const j of running.values()) if (j.state === 'running') n++
  return n
}

function killPid(pid) {
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
    } else {
      process.kill(-pid, 'SIGTERM')
    }
  } catch (e) {
    log('kill failed:', e.message)
  }
}

function killTree(job) {
  killPid(job.child?.pid)
}

function finish(job, code, err) {
  if (job.state !== 'running') return
  if (job.timer) clearTimeout(job.timer)
  if (job.cancelled) job.state = 'cancelled'
  else if (job.timedOut) job.state = 'timeout'
  else if (code === 0 && job.finalReason === 'completed') job.state = 'completed'
  else job.state = 'failed'
  job.endedAt = Date.now()
  job.exitCode = code
  if (err) job.error = err
  if (job.stderrTail && job.state === 'failed' && !job.error) {
    const lines = job.stderrTail.split('\n').filter(l => l.trim() && !/^dsh: reasoning/.test(l))
    if (lines.length) job.error = { code: 'STDERR', message: lines.slice(-8).join('\n') }
  }
  job.logClosed = true
  job.logStream?.end()
  running.delete(job.id)
  upsertIndex(job.paths, job)

  if (job.state === 'completed') {
    const secs = Math.round((job.endedAt - job.startedAt) / 1000)
    petWorkStatus('success', job.label || 'DSH 任务完成')
    petBroadcast(`✅ ${job.label || 'DSH 任务'} 完成（${secs}s）`, 8000)
  } else if (job.state === 'failed') {
    petWorkStatus('error', job.label || 'DSH 任务失败')
    petBroadcast(`❌ ${job.label || 'DSH 任务'} 失败${errorCode(job) ? ` · ${errorCode(job)}` : ''}`, 10000)
  } else if (job.state === 'timeout') {
    petWorkStatus('error', job.label || 'DSH 任务超时')
    petBroadcast(`⏱ ${job.label || 'DSH 任务'} 超时`, 8000)
  } else if (job.state === 'cancelled') {
    petClearStatus()
  }
}

function errorCode(job) {
  const e = job?.error
  if (!e) return ''
  if (typeof e === 'string') return e.match(/[A-Z_]{4,}/)?.[0] || ''
  return e.code || String(e.message || '').match(/[A-Z_]{4,}/)?.[0] || ''
}

function errorText(job) {
  const e = job?.error
  if (!e) return ''
  if (typeof e === 'string') return e
  return [e.code, e.message].filter(Boolean).join(' ')
}

function onEvent(job, ev) {
  switch (ev.type) {
    case 'session':
      job.sessionId = ev.sessionId || job.sessionId
      break
    case 'text':
      if (typeof ev.text === 'string') job.finalText = ev.text
      break
    case 'tool_call':
    case 'tool/call':
      job.toolCalls.push({
        tool: ev.tool || ev.name || '?',
        status: 'running',
        input: clip(JSON.stringify(ev.input ?? ''), 160),
      })
      break
    case 'tool_result':
    case 'tool/result': {
      const last = [...job.toolCalls].reverse().find(t => t.status === 'running')
      if (last) {
        last.status = ev.error ? 'error' : 'ok'
        if (ev.error) {
          last.error = clip(String(ev.error.reason || ev.error.code || ev.result || ''), 160)
        }
      }
      break
    }
    case 'status':
      if (ev.phase === 'step_end') {
        job.steps++
        const u = ev.usage || {}
        job.tokensIn += u.inputTokens || 0
        job.tokensOut += u.outputTokens || 0
        job.tokensCacheRead += u.cacheReadTokens || u.cachedInputTokens || 0
        job.tokensCacheWrite += u.cacheWriteTokens || 0
        const now = Date.now()
        if (now - job.lastStatusAt > 2000) {
          job.lastStatusAt = now
          const pct = job.timeoutSec > 0
            ? Math.min(99, Math.round(((now - job.startedAt) / 1000 / job.timeoutSec) * 100))
            : null
          petWorkStatus('working', `${job.label || 'DSH'} · ${job.steps}步${pct !== null ? ` ${pct}%` : ''}`)
          try { upsertIndex(job.paths, job) } catch {}
        }
      }
      break
    case 'final':
      job.sessionId = ev.sessionId || job.sessionId
      job.finalReason = ev.reason?.kind || 'unknown'
      if (ev.reason?.error) {
        job.error = {
          code: ev.reason.error.code || 'UNKNOWN',
          message: clip(String(ev.reason.error.message || ''), 500),
        }
      }
      if (typeof ev.text === 'string') job.finalText = ev.text
      if (ev.reason?.kind === 'error') finish(job, 1)
      break
    default:
      break
  }
}

/** Reconstruct toolCalls from a job's raw .jsonl event log (handles pre-v3.2 & MCP-launched jobs). */
function readJobTrace(logPath) {
  if (!logPath || !existsSync(logPath)) return null
  try {
    const st = statSync(logPath)
    if (st.size > 8 * 1024 * 1024) return null // guard against huge logs
    const raw = readFileSync(logPath, 'utf8')
    const toolCalls = []
    let cacheRead = 0
    let cacheWrite = 0
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      let ev
      try { ev = JSON.parse(line) } catch { continue }
      if (ev.type === 'tool_call' || ev.type === 'tool/call') {
        toolCalls.push({
          tool: ev.tool || ev.name || '?',
          status: 'ok',
          input: clip(JSON.stringify(ev.input ?? ''), 180),
        })
      } else if (ev.type === 'tool_result' || ev.type === 'tool/result') {
        const last = [...toolCalls].reverse().find(t => !t._done)
        if (last) {
          last._done = true
          last.status = ev.error ? 'error' : 'ok'
          if (ev.error) {
            last.error = clip(String(ev.error.reason || ev.error.code || ev.result || ''), 180)
          }
        }
      } else if (ev.type === 'status' && ev.phase === 'step_end') {
        const u = ev.usage || {}
        cacheRead += u.cacheReadTokens || u.cachedInputTokens || 0
        cacheWrite += u.cacheWriteTokens || 0
      }
    }
    return {
      toolCalls: toolCalls.slice(-60).map(({ _done, ...rest }) => rest),
      toolCallCount: toolCalls.length,
      cacheRead,
      cacheWrite,
    }
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Job execution
// ---------------------------------------------------------------------------

function buildOverlay(workspace, paths) {
  const desk = syncFromDesktop()
  const managed = syncManagedProfile(desk)
  const patch = [
    { id: 'credentials', disabled: false },
    // v3.5.2: reuse the desktop's DeepSeek Account sign-in for dispatched jobs
    // (headless bundle disables these by default).
    { id: 'authorization', disabled: false },
    { id: 'deepseek-account', disabled: false },
  ]
  if (desk.piAiConfig) patch.push({ id: 'llm-pi-ai', config: desk.piAiConfig })
  if (managed.managed) {
    // Bundles are declared in the generated profile manifest and resolved by
    // DSH itself; only their config is overridden by id.
    for (const ins of desk.inserts) {
      if (!ins.isBundle) patch.push({ insert: [{ id: ins.id, name: ins.entryUrl, config: ins.config }] })
      else patch.push({ id: ins.id, config: ins.config })
    }
  } else if (desk.inserts.length) {
    patch.push({ insert: desk.inserts.map(({ id, name, config }) => ({ id, name, config })) })
  }

  patch.push({ id: 'session-persistence-jsonl', config: { root: paths.sessions } })

  const { sel: picked, source } = resolveModel()
  const src = picked || desk.desktopDefaultModel || {}
  const sel = {}
  for (const k of ['provider', 'model', 'reasoningEffort']) {
    if (src?.[k]) sel[k] = src[k]
  }
  // DSH 0.3.0-rc.3 validates reasoningEffort strictly against the exact model's
  // advertised efforts (UNSUPPORTED_REASONING_EFFORT before any provider I/O).
  // A desktop default or a previously saved selection can carry a tier the
  // current model does not support; drop it so the adapter's own default applies.
  const effortNote = reconcileReasoningEffort(sel)
  if (sel.provider || sel.model) patch.push({ id: 'agent-default-model', config: sel })

  const overlayPath = join(paths.overlays, `run-${randomBytes(4).toString('hex')}.yml`)
  writeFileSync(overlayPath, JSON.stringify(patch), 'utf8')
  return {
    overlayPath,
    selectedModel: sel,
    modelSource: source,
    effortNote,
    profile: managed.managed ? `${CFG.profile}${MANAGED_PROFILE_SUFFIX}` : CFG.profile,
  }
}

/**
 * Drop a reasoningEffort that the selected model does not advertise according to
 * the live catalog metadata (read from the cached DSH llm probe). Only acts when
 * metadata for that exact model is known; when unknown, leaves the value as-is.
 */
export function reconcileReasoningEffort(sel) {
  if (!sel || !sel.reasoningEffort || !sel.provider || !sel.model) return null
  const meta = modelReasoningMetadata(sel.provider, sel.model)
  if (!meta.found) return null
  const supported = meta.reasoning?.efforts || []
  if (supported.includes(sel.reasoningEffort)) return null
  const requested = sel.reasoningEffort
  const fallback = meta.reasoning?.defaultEffort && supported.includes(meta.reasoning.defaultEffort) ? meta.reasoning.defaultEffort : undefined
  if (fallback) sel.reasoningEffort = fallback
  else delete sel.reasoningEffort
  return supported.length
    ? `reasoningEffort「${requested}」不受 ${sel.provider}/${sel.model} 支持（可选：${supported.join('/')}），已改用${fallback ? `「${fallback}」` : '模型默认'}`
    : `${sel.provider}/${sel.model} 未声明推理档位，已移除不受支持的 reasoningEffort「${requested}」`
}

export function startJob({ task, cwd, sessionId, permissionMode, addDirs, timeoutSec, label, source }) {
  if (!task || !String(task).trim()) throw new Error('task 不能为空')
  const mode = permissionMode || 'workspace-write'
  if (!PERMISSION_MODES.includes(mode)) {
    throw new Error(`permissionMode 必须是 ${PERMISSION_MODES.join(' / ')} 之一`)
  }
  if (runningCount() >= CFG.maxConcurrent) {
    throw new Error(`并发上限 ${CFG.maxConcurrent} 已达，先等一个跑完或中止一个`)
  }
  if (!CFG.runtime.available) throw new Error(CFG.runtime.error || '找不到可用的 DSH 运行时')

  const workspace = resolveWorkspace(cwd)
  const paths = dataPaths(workspace)
  ensureDirs(paths)

  const id = newJobId()
  const logPath = join(paths.jobs, `${id}.jsonl`)
  const { overlayPath, selectedModel, modelSource, effortNote, profile } = buildOverlay(workspace, paths)

  const args = [...CFG.runtime.argsPrefix, '--profile', profile]
  if (CFG.overlay) args.push('--patch', CFG.overlay)
  args.push('--patch', overlayPath, '--json', '--permission-mode', mode, '--approval-policy', 'never')
  for (const d of addDirs || []) if (d) args.push('--add-dir', d)
  if (sessionId) args.push('--session-id', sessionId)
  args.push('-')

  const job = {
    id,
    label: label || clip(String(task).replace(/\s+/g, ' ').trim(), 40),
    task: String(task),
    cwd: workspace,
    permissionMode: mode,
    model: selectedModel.provider ? `${selectedModel.provider}/${selectedModel.model}` : null,
    modelSource,
    reasoningEffort: selectedModel.reasoningEffort || null,
    effortNote: effortNote || null,
    sessionId: sessionId || null,
    state: 'running',
    source: source || 'mcp',
    steps: 0,
    tokensIn: 0,
    tokensOut: 0,
    tokensCacheRead: 0,
    tokensCacheWrite: 0,
    toolCalls: [],
    finalText: '',
    finalReason: null,
    error: null,
    startedAt: Date.now(),
    endedAt: null,
    timeoutSec: Math.max(10, timeoutSec || CFG.defaultTimeoutSec),
    lastStatusAt: 0,
    stderrTail: '',
    paths,
    overlayPath,
    logPath,
    child: null,
    logStream: createWriteStream(logPath, { flags: 'a' }),
    logClosed: false,
    cancelled: false,
    timedOut: false,
  }

  const child = spawn(CFG.runtime.command, args, {
    cwd: workspace,
    env: { ...env, ...CFG.runtime.env, DSH_PERMISSION_MODE: mode },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  job.child = child
  running.set(id, job)
  job.logStream.on('error', () => {})

  petWorkStatus('working', job.label)

  child.stdin.on('error', () => {})
  child.stdin.end(String(task), 'utf8')

  let buf = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', chunk => {
    if (!job.logClosed) job.logStream.write(chunk)
    buf += chunk
    let i
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i)
      buf = buf.slice(i + 1)
      if (!line.trim()) continue
      try { onEvent(job, JSON.parse(line)) } catch {}
    }
  })

  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => {
    job.stderrTail = (job.stderrTail + chunk).slice(-6000)
  })

  child.on('error', e => finish(job, -1, { code: 'SPAWN_FAILED', message: String(e) }))
  child.on('close', code => {
    if (buf.trim()) {
      try { onEvent(job, JSON.parse(buf)) } catch {}
      buf = ''
    }
    finish(job, code, null)
    cleanupOverlay(job)
  })

  job.timer = setTimeout(() => {
    job.timedOut = true
    killTree(job)
  }, job.timeoutSec * 1000)

  upsertIndex(paths, job)
  return job
}

function cleanupOverlay(job) {
  try {
    if (job.overlayPath && existsSync(job.overlayPath)) unlinkSync(job.overlayPath)
  } catch {}
  try {
    const cutoff = Date.now() - 86_400_000
    for (const f of readdirSync(job.paths.overlays)) {
      const full = join(job.paths.overlays, f)
      if (statSync(full).mtimeMs < cutoff) unlinkSync(full)
    }
  } catch {}
}

export function findLiveJob(jobId) {
  return running.get(jobId) || null
}

export async function waitFor(job, waitSec) {
  const deadline = Date.now() + Math.max(0, waitSec) * 1000
  while (job.state === 'running' && Date.now() < deadline) {
    await sleep(250)
  }
  return job
}

/** Stop a job, whether this process started it or another agy-dsh-helper process did. */
export async function cancelJob(jobId, cwd) {
  if (!jobId) throw new Error('jobId 不能为空')
  const live = running.get(jobId)
  if (live) {
    live.cancelled = true
    killTree(live)
    const deadline = Date.now() + 10_000
    while (live.state === 'running' && Date.now() < deadline) await sleep(200)
    if (live.state === 'running') {
      finish(live, -1, { code: 'CANCEL_TIMEOUT', message: '已发送终止信号但进程未退出' })
    }
    return live
  }

  const candidates = []
  const explicitWs = safeWorkspace(cwd)
  if (explicitWs) candidates.push(explicitWs)
  for (const w of loadKnownWorkspaces()) {
    if (!candidates.some(c => pathKey(c) === pathKey(w))) candidates.push(w)
  }

  for (const ws of candidates) {
    const paths = dataPaths(ws)
    if (!existsSync(paths.index)) continue
    const jobs = loadIndex(paths)
    const rec = jobs.find(j => j.id === jobId)
    if (rec && rec.state === 'running' && rec.pid) {
      killPid(rec.pid)
      rec.state = 'cancelled'
      rec.endedAt = Date.now()
      rec.error = { code: 'CANCELLED', message: '已从面板中止' }
      saveIndex(paths, jobs)
      upsertUsageHistory(rec)
      petClearStatus()
      return rec
    }
  }
  throw new Error(`任务 ${jobId} 不在运行中`)
}

// ---------------------------------------------------------------------------
// Unified Job Loading & Workspace History Import
// ---------------------------------------------------------------------------

export function jobView(job) {
  const secs = Math.max(0, Math.round(((job.endedAt || Date.now()) - (job.startedAt || Date.now())) / 1000))
  return {
    id: job.id,
    label: job.label,
    task: job.task || '',
    state: job.state,
    source: job.source || 'mcp',
    secs,
    steps: job.steps || 0,
    tokens: {
      input: job.tokensIn ?? job.tokens?.input ?? 0,
      output: job.tokensOut ?? job.tokens?.output ?? 0,
      cacheRead: job.tokensCacheRead ?? job.tokens?.cacheRead ?? 0,
      cacheWrite: job.tokensCacheWrite ?? job.tokens?.cacheWrite ?? 0,
    },
    toolCallCount: job.toolCallCount ?? (job.toolCalls?.length || 0),
    startedAt: job.startedAt || null,
    endedAt: job.endedAt || null,
    sessionId: job.sessionId || null,
    cwd: job.cwd || '',
    workspaceName: wsDisplayName(job.cwd),
    permissionMode: job.permissionMode || 'workspace-write',
    model: job.model || null,
    reasoningEffort: job.reasoningEffort || null,
    effortNote: job.effortNote || null,
    logPath: job.logPath || '',
    finalText: job.finalText || '',
    error: job.error || null,
    toolCalls: (job.toolCalls || []).slice(-30),
  }
}

function jobsForWorkspace(workspace) {
  if (!workspace) return []
  const paths = dataPaths(workspace)
  const jobs = reconcileIndex(paths).map(rec => {
    const live = running.get(rec.id)
    return live ? jobView(live) : jobView(rec)
  })
  for (const live of running.values()) {
    if (pathKey(live.cwd) === pathKey(workspace) && !jobs.some(j => j.id === live.id)) {
      jobs.unshift(jobView(live))
    }
  }
  return jobs
}

/**
 * Load a unified Map<jobId, jobView> across global usage-history,
 * current workspace, known workspaces (read-only), and live running processes.
 */
function loadAllJobsMap(currentWorkspace) {
  const byId = new Map()
  const history = loadUsageHistory()
  let historyDirty = false

  for (const rec of history) {
    if (!rec?.id) continue
    if (rec.state === 'running' && !running.has(rec.id) && !pidAlive(rec.pid)) {
      rec.state = 'failed'
      rec.endedAt = rec.endedAt || Date.now()
      rec.error = rec.error || { code: 'STALE', message: '进程已不在（宿主或面板重启过），这次任务没有跑完。' }
      historyDirty = true
    }
    byId.set(rec.id, jobView(rec))
  }

  // Merge jobs from current workspace and known workspaces (read-only for others)
  const workspaces = loadKnownWorkspaces()
  if (currentWorkspace && !workspaces.some(w => pathKey(w) === pathKey(currentWorkspace))) {
    workspaces.unshift(currentWorkspace)
  }

  const newForHistory = []
  for (const ws of workspaces) {
    if (!ws || !existsSync(ws)) continue
    const paths = dataPaths(ws)
    if (!existsSync(paths.index)) continue
    const list = pathKey(ws) === pathKey(currentWorkspace) ? reconcileIndex(paths) : loadIndex(paths)
    for (const rec of list) {
      if (!rec?.id) continue
      const existing = byId.get(rec.id)
      const view = jobView(rec)
      if (!existing || (view.endedAt && !existing.endedAt) || (view.steps > existing.steps)) {
        byId.set(rec.id, view)
        if (!existing) newForHistory.push(rec)
      }
    }
  }

  if (newForHistory.length) {
    const merged = [...history]
    const seen = new Set(merged.map(j => j.id))
    for (const rec of newForHistory) {
      if (!seen.has(rec.id)) {
        merged.push(rec)
        seen.add(rec.id)
      }
    }
    merged.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
    saveUsageHistory(merged.slice(0, 10000))
  } else if (historyDirty) {
    saveUsageHistory(history)
  }

  // Live running processes always take precedence
  for (const live of running.values()) {
    byId.set(live.id, jobView(live))
  }

  return byId
}

/** Import historical jobs from a user-specified workspace directory (read-only scan). */
export function importWorkspaceHistory(cwd) {
  const t0 = Date.now()
  const ws = normalizePath(cwd)
  if (!ws || !isAbsolute(ws)) throw new Error('请输入工作区的绝对路径')
  if (!existsSync(ws) || !statSync(ws).isDirectory()) throw new Error(`目录不存在：${ws}`)
  const paths = dataPaths(ws)
  if (!existsSync(paths.index)) {
    throw new Error(`该目录下没有 ${CFG.dataDirName}/index.json 历史记录`)
  }
  const found = loadIndex(paths)
  rememberWorkspace(ws)

  const history = loadUsageHistory()
  const existingIds = new Set(history.map(j => j.id))
  let added = 0
  for (const rec of found) {
    if (!rec?.id) continue
    if (!existingIds.has(rec.id)) {
      history.push(rec)
      existingIds.add(rec.id)
      added++
    }
  }
  if (added > 0) {
    history.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
    saveUsageHistory(history.slice(0, 10000))
  }
  recordPanelCall('panel_import', {
    ok: true,
    cwd: ws,
    ms: Date.now() - t0,
    label: `导入工作区 ${wsDisplayName(ws)}`,
    argsSummary: { cwd: ws },
    resultSummary: `发现 ${found.length} 条任务，新收录 ${added} 条历史记录`,
  })
  return { ok: true, workspace: ws, totalFound: found.length, imported: added }
}

// ---------------------------------------------------------------------------
// Invocation Ledger Reader & Time-Queryable Engine
// ---------------------------------------------------------------------------

function loadRawInvocations() {
  const file = invocationsFile()
  if (!existsSync(file)) return []
  try {
    const raw = readFileSync(file, 'utf8')
    const byId = new Map()
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue
      try {
        const rec = JSON.parse(line)
        if (rec && rec.id) byId.set(rec.id, rec)
      } catch {}
    }
    return [...byId.values()]
  } catch (e) {
    log('invocations.jsonl read failed:', e.message)
    return []
  }
}

/**
 * Load all plugin invocations (persisted JSONL + synthesized backfill for
 * pre-v3.2 workspace jobs), enriched with live/latest job metrics.
 */
export function loadEnrichedInvocations(currentWorkspace = '') {
  const jobsMap = loadAllJobsMap(currentWorkspace)
  const raw = loadRawInvocations()

  const dispatchedJobIds = new Set()
  const items = raw.map(rec => {
    const out = { ...rec }
    if (out.jobId && (out.action === 'dsh_run' || out.action === 'panel_run')) {
      dispatchedJobIds.add(out.jobId)
    }
    const job = out.jobId ? jobsMap.get(out.jobId) : null
    if (job) {
      out.jobState = job.state
      out.jobSecs = job.secs
      if (out.category === 'dispatch') {
        out.steps = Math.max(Number(out.steps || 0), Number(job.steps || 0))
        out.toolCallCount = job.toolCallCount || 0
        out.tokens = {
          input: Number(job.tokens?.input ?? out.tokens?.input ?? 0),
          output: Number(job.tokens?.output ?? out.tokens?.output ?? 0),
          cacheRead: Number(job.tokens?.cacheRead ?? out.tokens?.cacheRead ?? 0),
          cacheWrite: Number(job.tokens?.cacheWrite ?? out.tokens?.cacheWrite ?? 0),
        }
      } else {
        out.linkedJobTokens = Number(job.tokens?.input || 0) + Number(job.tokens?.output || 0)
        out.linkedJobSteps = Number(job.steps || 0)
      }
      if (!out.model && job.model) out.model = job.model
      if (!out.sessionId && job.sessionId) out.sessionId = job.sessionId
      if (!out.cwd && job.cwd) {
        out.cwd = job.cwd
        out.workspaceName = wsDisplayName(job.cwd)
      }
      if (!out.permissionMode && job.permissionMode) out.permissionMode = job.permissionMode
      if ((!out.label || out.label === ACTION_META[out.action]?.title) && job.label) out.label = job.label
      if (job.error && !out.jobError) out.jobError = errorText(job)
      if (job.finalText) out.finalTextPreview = clip(job.finalText, 240)
    }
    const meta = ACTION_META[out.action]
    out.actionTitle = meta?.title || out.action
    out.totalTokens = Number(out.tokens?.input || 0) + Number(out.tokens?.output || 0)
    out.effectiveStatus = !out.ok
      ? 'error'
      : (out.category === 'dispatch' && out.jobState ? out.jobState : 'ok')
    out.date = out.date || localDateKey(out.ts)
    out.hour = typeof out.hour === 'number' ? out.hour : new Date(out.ts).getHours()
    out.timeText = localDateTimeStr(out.ts)
    return out
  })

  // Backfill pre-v3.2 historical jobs that were never recorded in invocations.jsonl
  for (const job of jobsMap.values()) {
    if (dispatchedJobIds.has(job.id)) continue
    const ts = Number(job.startedAt) || Date.now()
    const isPanel = job.source === 'panel'
    const action = isPanel ? 'panel_run' : 'dsh_run'
    const durationMs = job.endedAt && job.startedAt
      ? Math.max(0, job.endedAt - job.startedAt)
      : (job.secs || 0) * 1000
    const totalTokens = Number(job.tokens?.input || 0) + Number(job.tokens?.output || 0)
    items.push({
      id: `hist-${job.id}`,
      ts,
      iso: new Date(ts).toISOString(),
      date: localDateKey(ts),
      hour: new Date(ts).getHours(),
      timeText: localDateTimeStr(ts),
      source: isPanel ? 'panel' : 'mcp',
      action,
      actionTitle: ACTION_META[action].title,
      category: 'dispatch',
      ok: true,
      durationMs,
      jobSecs: job.secs || Math.round(durationMs / 1000),
      cwd: job.cwd || '',
      workspaceName: wsDisplayName(job.cwd),
      jobId: job.id,
      label: job.label || job.id,
      model: job.model || null,
      permissionMode: job.permissionMode || 'workspace-write',
      sessionId: job.sessionId || null,
      argsSummary: job.task ? { task: clip(job.task, 300), permissionMode: job.permissionMode } : null,
      resultSummary: `${job.state} · ${job.steps || 0} 步 · ${totalTokens} tok`,
      error: null,
      jobError: job.error ? errorText(job) : null,
      finalTextPreview: job.finalText ? clip(job.finalText, 240) : '',
      tokens: {
        input: Number(job.tokens?.input || 0),
        output: Number(job.tokens?.output || 0),
        cacheRead: Number(job.tokens?.cacheRead || 0),
        cacheWrite: Number(job.tokens?.cacheWrite || 0),
      },
      totalTokens,
      steps: Number(job.steps || 0),
      toolCallCount: Number(job.toolCallCount || 0),
      jobState: job.state,
      effectiveStatus: job.state || 'completed',
      backfilled: true,
    })
  }

  return { items, jobsMap }
}

/**
 * Query invocations with rich time-range, source, action, status, workspace,
 * model, keyword filtering, sorting, pagination & summary aggregations.
 */
export function queryInvocations(d = {}) {
  const currentWs = safeWorkspace(d.currentCwd)
  const { items: all } = loadEnrichedInvocations(currentWs)
  const win = resolveTimeWindow({ range: d.range, preset: d.preset, from: d.from, to: d.to })

  // Facets are built from the time-windowed corpus (so filter dropdowns show relevant values)
  let inWindow = all
  if (win.fromMs > 0) inWindow = inWindow.filter(r => r.ts >= win.fromMs)
  if (win.toMs > 0) inWindow = inWindow.filter(r => r.ts <= win.toMs)

  const wsFacetMap = new Map()
  const modelFacetMap = new Map()
  const actionFacetMap = new Map()
  for (const r of inWindow) {
    if (r.cwd) {
      const k = pathKey(r.cwd)
      const prev = wsFacetMap.get(k) || { cwd: r.cwd, name: wsDisplayName(r.cwd), count: 0 }
      prev.count++
      wsFacetMap.set(k, prev)
    }
    if (r.model) {
      modelFacetMap.set(r.model, (modelFacetMap.get(r.model) || 0) + 1)
    }
    actionFacetMap.set(r.action, (actionFacetMap.get(r.action) || 0) + 1)
  }

  let filtered = inWindow

  const source = String(d.source || 'all').toLowerCase()
  if (source === 'mcp' || source === 'panel') {
    filtered = filtered.filter(r => r.source === source)
  }

  const category = String(d.category || 'all').toLowerCase()
  if (category && category !== 'all') {
    const cats = new Set(category.split(',').map(s => s.trim()).filter(Boolean))
    filtered = filtered.filter(r => cats.has(r.category))
  }

  const action = String(d.action || 'all').trim()
  if (action && action !== 'all') {
    const acts = new Set(action.split(',').map(s => s.trim()).filter(Boolean))
    filtered = filtered.filter(r => acts.has(r.action))
  }

  const status = String(d.status || 'all').toLowerCase()
  if (status && status !== 'all') {
    if (status === 'ok') {
      filtered = filtered.filter(r => r.ok && r.effectiveStatus !== 'failed' && r.effectiveStatus !== 'timeout' && r.effectiveStatus !== 'error')
    } else if (status === 'error') {
      filtered = filtered.filter(r => !r.ok || r.effectiveStatus === 'failed' || r.effectiveStatus === 'timeout' || r.effectiveStatus === 'error')
    } else {
      filtered = filtered.filter(r => r.effectiveStatus === status || r.jobState === status)
    }
  }

  const filterWs = d.scope === 'workspace'
    ? (normalizePath(d.cwd) || currentWs)
    : normalizePath(d.cwd || d.workspace || '')
  if (filterWs) {
    const targetKey = pathKey(filterWs)
    filtered = filtered.filter(r => r.cwd && pathKey(r.cwd) === targetKey)
  }

  const modelFilter = String(d.model || '').trim().toLowerCase()
  if (modelFilter && modelFilter !== 'all') {
    if (modelFilter === '桌面版默认' || modelFilter === 'default') {
      filtered = filtered.filter(r => !r.model)
    } else {
      filtered = filtered.filter(r => (r.model || '').toLowerCase().includes(modelFilter))
    }
  }

  const q = String(d.q || '').trim().toLowerCase()
  if (q) {
    filtered = filtered.filter(r => {
      const hay = [
        r.id, r.action, r.actionTitle, r.label, r.jobId, r.model,
        r.cwd, r.workspaceName, r.resultSummary, r.error, r.jobError,
        r.argsSummary?.task, r.argsSummary?.label, r.argsSummary?.jobId,
        r.sessionId,
      ].filter(Boolean).join(' ').toLowerCase()
      return hay.includes(q)
    })
  }

  const sort = String(d.sort || 'newest')
  filtered.sort((a, b) => {
    if (sort === 'oldest') return a.ts - b.ts
    if (sort === 'duration') return (b.durationMs || 0) - (a.durationMs || 0) || (b.ts - a.ts)
    if (sort === 'tokens') return (b.totalTokens || 0) - (a.totalTokens || 0) || (b.ts - a.ts)
    return b.ts - a.ts
  })

  // Aggregate summary over the full matched set (before pagination)
  let okCalls = 0
  let errorCalls = 0
  let mcpCalls = 0
  let panelCalls = 0
  let dispatchCalls = 0
  let tokensIn = 0
  let tokensOut = 0
  let totalDurationMs = 0
  const byAction = {}
  const byDayMap = new Map()
  const byHour = Array(24).fill(0)

  for (const r of filtered) {
    const isErr = !r.ok || r.effectiveStatus === 'failed' || r.effectiveStatus === 'timeout' || r.effectiveStatus === 'error'
    if (isErr) errorCalls++
    else okCalls++
    if (r.source === 'panel') panelCalls++
    else mcpCalls++
    if (r.category === 'dispatch') dispatchCalls++
    tokensIn += Number(r.tokens?.input || 0)
    tokensOut += Number(r.tokens?.output || 0)
    totalDurationMs += Number(r.durationMs || 0)

    const aRec = byAction[r.action] || { count: 0, errors: 0, title: r.actionTitle }
    aRec.count++
    if (isErr) aRec.errors++
    byAction[r.action] = aRec

    const dRec = byDayMap.get(r.date) || { date: r.date, total: 0, ok: 0, errors: 0, dispatch: 0, tokens: 0 }
    dRec.total++
    if (isErr) dRec.errors++
    else dRec.ok++
    if (r.category === 'dispatch') dRec.dispatch++
    dRec.tokens += Number(r.totalTokens || 0)
    byDayMap.set(r.date, dRec)

    if (r.hour >= 0 && r.hour < 24) byHour[r.hour]++
  }

  const total = filtered.length
  const totalTokens = tokensIn + tokensOut
  const offset = Math.max(0, Number(d.offset) || 0)
  const rawLimit = d.limit === undefined ? 50 : Number(d.limit)
  const limit = rawLimit <= 0 ? 5000 : Math.min(500, Math.max(1, rawLimit))
  const page = filtered.slice(offset, offset + limit)

  return {
    ok: true,
    workspace: currentWs,
    query: {
      range: win.range,
      from: win.fromIso,
      to: win.toIso,
      singleDay: win.singleDay,
      source,
      category,
      action,
      status,
      cwd: filterWs,
      model: modelFilter,
      q,
      sort,
    },
    total,
    offset,
    limit,
    hasMore: offset + page.length < total,
    summary: {
      totalCalls: total,
      okCalls,
      errorCalls,
      successRate: total > 0 ? Math.round((okCalls / total) * 1000) / 10 : null,
      mcpCalls,
      panelCalls,
      dispatchCalls,
      tokensIn,
      tokensOut,
      totalTokens,
      avgDurationMs: total > 0 ? Math.round(totalDurationMs / total) : 0,
      byAction,
      byDay: [...byDayMap.values()].sort((a, b) => a.date.localeCompare(b.date)),
      byHour,
    },
    facets: {
      workspaces: [...wsFacetMap.values()].sort((a, b) => b.count - a.count),
      models: [...modelFacetMap.entries()].map(([model, count]) => ({ model, count })).sort((a, b) => b.count - a.count),
      actions: [...actionFacetMap.entries()].map(([act, count]) => ({ action: act, title: ACTION_META[act]?.title || act, count })).sort((a, b) => b.count - a.count),
    },
    items: page,
  }
}

function csvCell(v) {
  const s = String(v ?? '')
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export function exportInvocations(d = {}) {
  const format = String(d.format || 'json').toLowerCase() === 'csv' ? 'csv' : 'json'
  const res = queryInvocations({ ...d, offset: 0, limit: 0 })
  if (format === 'csv') {
    const header = [
      '时间', '调用ID', '来源', '操作', '操作名', '分类', '状态', '耗时(ms)',
      '工作区', '任务ID', '标题', '模型', '权限', '输入Token', '输出Token',
      '总Token', '步数', '结果摘要', '错误',
    ]
    const lines = [header.map(csvCell).join(',')]
    for (const r of res.items) {
      lines.push([
        r.timeText,
        r.id,
        r.source,
        r.action,
        r.actionTitle,
        r.category,
        r.effectiveStatus,
        r.durationMs,
        r.cwd,
        r.jobId || '',
        r.label || '',
        r.model || '',
        r.permissionMode || '',
        r.tokens?.input || 0,
        r.tokens?.output || 0,
        r.totalTokens || 0,
        r.steps || 0,
        r.resultSummary || '',
        r.error || r.jobError || '',
      ].map(csvCell).join(','))
    }
    return {
      contentType: 'text/csv; charset=utf-8',
      filename: `agy-dsh-helper-calls-${localDateKey()}.csv`,
      body: '\uFEFF' + lines.join('\r\n'),
    }
  }
  return {
    contentType: 'application/json; charset=utf-8',
    filename: `agy-dsh-helper-calls-${localDateKey()}.json`,
    body: JSON.stringify({
      exportedAt: new Date().toISOString(),
      version: VERSION,
      query: res.query,
      summary: res.summary,
      total: res.total,
      items: res.items,
    }, null, 2),
  }
}

// ---------------------------------------------------------------------------
// Views (Jobs)
// ---------------------------------------------------------------------------

export function listJobsState(d = {}) {
  const workspace = safeWorkspace(d.cwd)
  const scope = d.scope === 'all' || truthy(d.allWorkspaces) ? 'all' : 'workspace'
  let jobs = scope === 'all'
    ? [...loadAllJobsMap(workspace).values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
    : jobsForWorkspace(workspace)

  if (truthy(d.onlyRunning)) jobs = jobs.filter(j => j.state === 'running')
  const st = String(d.state || '').trim().toLowerCase()
  if (st && st !== 'all') {
    if (st === 'failed') jobs = jobs.filter(j => j.state === 'failed' || j.state === 'timeout')
    else jobs = jobs.filter(j => j.state === st)
  }

  if (d.from || d.to || (d.range && d.range !== 'all')) {
    const win = resolveTimeWindow({ range: d.range, from: d.from, to: d.to })
    if (win.fromMs > 0) jobs = jobs.filter(j => (j.startedAt || 0) >= win.fromMs)
    if (win.toMs > 0) jobs = jobs.filter(j => (j.startedAt || 0) <= win.toMs)
  }

  const q = String(d.q || '').trim().toLowerCase()
  if (q) {
    jobs = jobs.filter(j => {
      const hay = [j.id, j.label, j.task, j.model, j.cwd, j.sessionId, j.state].filter(Boolean).join(' ').toLowerCase()
      return hay.includes(q)
    })
  }

  const total = jobs.length
  const limit = Number(d.limit) > 0 ? Math.min(500, Number(d.limit)) : 200
  return {
    ok: true,
    workspace,
    scope,
    total,
    jobs: jobs.slice(0, limit),
    petOnline: petOnline(),
  }
}

export function getJobState(d = {}) {
  const jobId = d.jobId
  if (!jobId) throw new Error('jobId 不能为空')
  const live = running.get(jobId)
  if (live) return { ok: true, job: jobView(live) }

  const workspace = safeWorkspace(d.cwd)
  let rec = null
  if (workspace) {
    rec = loadIndex(dataPaths(workspace)).find(j => j.id === jobId)
  }
  if (!rec) {
    const map = loadAllJobsMap(workspace)
    rec = map.get(jobId) || null
  }
  if (!rec) throw new Error(`找不到任务 ${jobId}。`)

  const view = jobView(rec)
  // Enrich toolCalls & cache tokens from raw jsonl log if missing
  if ((!view.toolCalls || !view.toolCalls.length) && view.logPath) {
    const trace = readJobTrace(view.logPath)
    if (trace) {
      view.toolCalls = trace.toolCalls
      view.toolCallCount = Math.max(view.toolCallCount, trace.toolCallCount)
      if (!view.tokens.cacheRead && trace.cacheRead) view.tokens.cacheRead = trace.cacheRead
      if (!view.tokens.cacheWrite && trace.cacheWrite) view.tokens.cacheWrite = trace.cacheWrite
    }
  }
  return { ok: true, job: view }
}

export async function cancelJobState(d = {}) {
  const t0 = Date.now()
  try {
    const job = await cancelJob(d.jobId, d.cwd)
    const view = jobView(job)
    recordPanelCall('panel_cancel', {
      ok: true,
      cwd: view.cwd || d.cwd,
      ms: Date.now() - t0,
      jobId: view.id,
      label: `中止 ${view.label || view.id}`,
      model: view.model,
      argsSummary: { jobId: view.id },
      resultSummary: `已中止任务 ${view.id}（已跑 ${view.secs}s）`,
      jobState: 'cancelled',
    })
    return { ok: true, job: view }
  } catch (e) {
    recordPanelCall('panel_cancel', {
      ok: false,
      cwd: d.cwd,
      ms: Date.now() - t0,
      jobId: d.jobId,
      label: `中止 ${d.jobId || '未知任务'}`,
      argsSummary: { jobId: d.jobId },
      error: e.message,
    })
    throw e
  }
}

export function runJobState(d = {}) {
  const t0 = Date.now()
  try {
    const job = startJob({
      task: d.task,
      cwd: d.cwd,
      sessionId: d.sessionId,
      permissionMode: d.permissionMode,
      addDirs: Array.isArray(d.addDirs) ? d.addDirs : undefined,
      timeoutSec: d.timeoutSec ? Number(d.timeoutSec) : undefined,
      label: d.label,
      source: 'panel',
    })
    const view = jobView(job)
    recordPanelCall('panel_run', {
      ok: true,
      cwd: view.cwd,
      ms: Date.now() - t0,
      jobId: view.id,
      label: view.label,
      model: view.model,
      permissionMode: view.permissionMode,
      sessionId: view.sessionId,
      argsSummary: {
        task: d.task,
        label: d.label,
        permissionMode: view.permissionMode,
        timeoutSec: job.timeoutSec,
        sessionId: d.sessionId,
      },
      resultSummary: `已派发至后台运行 · ${view.model || '桌面默认'}`,
      jobState: view.state,
    })
    return { ok: true, job: view }
  } catch (e) {
    recordPanelCall('panel_run', {
      ok: false,
      cwd: d.cwd,
      ms: Date.now() - t0,
      label: d.label || clip(String(d.task || '面板派活'), 40),
      permissionMode: d.permissionMode,
      argsSummary: { task: d.task, permissionMode: d.permissionMode, cwd: d.cwd },
      error: e.message,
    })
    throw e
  }
}

// ---------------------------------------------------------------------------
// Dashboard aggregation
// ---------------------------------------------------------------------------

const VALID_SCOPES = new Set(['all', 'workspace'])

export function getDashboardStats(d = {}) {
  const scope = VALID_SCOPES.has(d.scope) ? d.scope : 'all'
  const workspace = safeWorkspace(d.cwd)
  const win = resolveTimeWindow({ range: d.range, from: d.from, to: d.to })

  const { items: allInvocations, jobsMap } = loadEnrichedInvocations(workspace)
  const wsKey = workspace ? pathKey(workspace) : ''

  let allJobs = scope === 'workspace'
    ? (wsKey ? [...jobsMap.values()].filter(j => j.cwd && pathKey(j.cwd) === wsKey) : [])
    : [...jobsMap.values()]
  allJobs.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))

  let scopedInvocations = scope === 'workspace'
    ? (wsKey ? allInvocations.filter(r => r.cwd && pathKey(r.cwd) === wsKey) : [])
    : allInvocations

  const jobs = allJobs.filter(j => {
    const t = j.startedAt || 0
    if (win.fromMs > 0 && t < win.fromMs) return false
    if (win.toMs > 0 && t > win.toMs) return false
    return true
  })

  const invocations = scopedInvocations.filter(r => {
    if (win.fromMs > 0 && r.ts < win.fromMs) return false
    if (win.toMs > 0 && r.ts > win.toMs) return false
    return true
  })

  let completedJobs = 0
  let runningJobs = 0
  let failedJobs = 0
  let cancelledJobs = 0
  let timeoutJobs = 0
  let tokensIn = 0
  let tokensOut = 0
  let tokensCacheRead = 0
  let totalSteps = 0
  let totalToolCalls = 0
  let totalDurationSec = 0
  let mcpJobs = 0
  let panelJobs = 0

  const modelMap = new Map()
  const wsMap = new Map()
  const byPermission = { 'workspace-write': 0, 'read-only': 0, 'danger-full-access': 0 }

  for (const j of jobs) {
    if (j.state === 'completed') completedJobs++
    else if (j.state === 'running') runningJobs++
    else if (j.state === 'failed') failedJobs++
    else if (j.state === 'cancelled') cancelledJobs++
    else if (j.state === 'timeout') timeoutJobs++

    const jIn = Number(j.tokens?.input || 0)
    const jOut = Number(j.tokens?.output || 0)
    const jCache = Number(j.tokens?.cacheRead || 0)
    const jTok = jIn + jOut
    const jSecs = Number(j.secs || 0)

    tokensIn += jIn
    tokensOut += jOut
    tokensCacheRead += jCache
    totalSteps += Number(j.steps || 0)
    totalToolCalls += Number(j.toolCallCount || 0)
    totalDurationSec += jSecs
    if (j.source === 'panel') panelJobs++
    else mcpJobs++

    const pm = j.permissionMode || 'workspace-write'
    byPermission[pm] = (byPermission[pm] || 0) + 1

    const mKey = j.model || '桌面版默认'
    let mRec = modelMap.get(mKey)
    if (!mRec) {
      mRec = { model: mKey, jobs: 0, completed: 0, failed: 0, tokensIn: 0, tokensOut: 0, totalTokens: 0, totalSecs: 0 }
      modelMap.set(mKey, mRec)
    }
    mRec.jobs++
    if (j.state === 'completed') mRec.completed++
    else if (j.state === 'failed' || j.state === 'timeout') mRec.failed++
    mRec.tokensIn += jIn
    mRec.tokensOut += jOut
    mRec.totalTokens += jTok
    mRec.totalSecs += jSecs

    const wKey = j.cwd || '未知'
    const wNorm = pathKey(wKey)
    let wRec = wsMap.get(wNorm)
    if (!wRec) {
      wRec = { cwd: wKey, name: wsDisplayName(wKey), jobs: 0, calls: 0, totalTokens: 0, lastAt: 0 }
      wsMap.set(wNorm, wRec)
    }
    wRec.jobs++
    wRec.totalTokens += jTok
    if ((j.startedAt || 0) > wRec.lastAt) wRec.lastAt = j.startedAt || 0
  }

  // Invocation breakdown (100% accurate for BOTH workspace scope & custom time ranges!)
  const byTool = {}
  for (const name of MCP_TOOL_NAMES) byTool[name] = { count: 0, errors: 0 }
  const byAction = {}
  let totalCalls = invocations.length
  let mcpTotal = 0
  let mcpErrors = 0
  let panelTotal = 0
  let panelErrors = 0

  for (const r of invocations) {
    const isErr = !r.ok
    if (r.source === 'panel') {
      panelTotal++
      if (isErr) panelErrors++
    } else {
      mcpTotal++
      if (isErr) mcpErrors++
      if (!byTool[r.action]) byTool[r.action] = { count: 0, errors: 0 }
      byTool[r.action].count++
      if (isErr) byTool[r.action].errors++
    }
    if (!byAction[r.action]) {
      byAction[r.action] = { action: r.action, title: r.actionTitle, source: r.source, count: 0, errors: 0 }
    }
    byAction[r.action].count++
    if (isErr) byAction[r.action].errors++

    if (r.cwd) {
      const wn = pathKey(r.cwd)
      const wRec = wsMap.get(wn)
      if (wRec) {
        wRec.calls++
        if (r.ts > wRec.lastAt) wRec.lastAt = r.ts
      }
    }
  }

  const totalJobs = jobs.length
  const totalTokens = tokensIn + tokensOut
  const finishedCount = completedJobs + failedJobs + timeoutJobs
  const successRate = finishedCount > 0 ? Math.round((completedJobs / finishedCount) * 1000) / 10 : null

  const summary = {
    totalJobs,
    totalCalls,
    completedJobs,
    runningJobs,
    failedJobs,
    cancelledJobs,
    timeoutJobs,
    successRate,
    tokensIn,
    tokensOut,
    tokensCacheRead,
    totalTokens,
    totalSteps,
    totalToolCalls,
    totalDurationSec,
    avgDurationSec: totalJobs > 0 ? Math.round(totalDurationSec / totalJobs) : 0,
    avgTokensPerJob: totalJobs > 0 ? Math.round(totalTokens / totalJobs) : 0,
    mcpJobs,
    panelJobs,
    mcpTotal,
    panelTotal,
  }

  // Time series: hourly when viewing a single day, daily otherwise!
  const dayMs = 86_400_000
  const granularity = win.singleDay ? 'hour' : 'day'
  const series = []

  if (granularity === 'hour') {
    const targetDate = localDateKey(win.fromMs || Date.now())
    for (let h = 0; h < 24; h++) {
      const hh = String(h).padStart(2, '0')
      series.push({
        key: `${targetDate} ${hh}`,
        date: targetDate,
        hour: h,
        label: `${hh}:00`,
        jobs: 0,
        completed: 0,
        failed: 0,
        other: 0,
        tokensIn: 0,
        tokensOut: 0,
        totalTokens: 0,
        calls: 0,
        mcpCalls: 0,
      })
    }
    for (const j of jobs) {
      if (!j.startedAt) continue
      const h = new Date(j.startedAt).getHours()
      const b = series[h]
      if (!b) continue
      b.jobs++
      if (j.state === 'completed') b.completed++
      else if (j.state === 'failed' || j.state === 'timeout') b.failed++
      else b.other++
      const jIn = Number(j.tokens?.input || 0)
      const jOut = Number(j.tokens?.output || 0)
      b.tokensIn += jIn
      b.tokensOut += jOut
      b.totalTokens += jIn + jOut
    }
    for (const r of invocations) {
      const b = series[r.hour]
      if (!b) continue
      b.calls++
      if (r.source === 'mcp') b.mcpCalls++
    }
  } else {
    let endStart = win.todayStart
    let numDays = 14
    if (win.range === '7d') {
      numDays = 7
    } else if (win.range === '30d') {
      numDays = 30
    } else if (win.range === 'month') {
      const now = new Date()
      numDays = Math.max(1, now.getDate())
    } else if (win.range === 'custom' && win.fromMs > 0 && win.toMs > 0) {
      const dEnd = new Date(win.toMs)
      endStart = new Date(dEnd.getFullYear(), dEnd.getMonth(), dEnd.getDate()).getTime()
      const dStart = new Date(win.fromMs)
      const startDay = new Date(dStart.getFullYear(), dStart.getMonth(), dStart.getDate()).getTime()
      numDays = Math.max(1, Math.min(60, Math.round((endStart - startDay) / dayMs) + 1))
    } else if (win.range === 'all') {
      const timestamps = [
        ...jobs.map(j => j.startedAt).filter(Boolean),
        ...invocations.map(r => r.ts).filter(Boolean),
      ]
      if (timestamps.length) {
        const earliest = Math.min(...timestamps)
        const dEarliest = new Date(earliest)
        const earliestDay = new Date(dEarliest.getFullYear(), dEarliest.getMonth(), dEarliest.getDate()).getTime()
        const span = Math.round((endStart - earliestDay) / dayMs) + 1
        numDays = Math.max(7, Math.min(30, span))
      } else {
        numDays = 14
      }
    }

    const dailyMap = new Map()
    for (let i = numDays - 1; i >= 0; i--) {
      const ts = endStart - i * dayMs
      const date = localDateKey(ts)
      const bucket = {
        key: date,
        date,
        label: `${date.slice(5, 7)}/${date.slice(8, 10)}`,
        jobs: 0,
        completed: 0,
        failed: 0,
        other: 0,
        tokensIn: 0,
        tokensOut: 0,
        totalTokens: 0,
        calls: 0,
        mcpCalls: 0,
      }
      series.push(bucket)
      dailyMap.set(date, bucket)
    }
    for (const j of jobs) {
      if (!j.startedAt) continue
      const b = dailyMap.get(localDateKey(j.startedAt))
      if (!b) continue
      b.jobs++
      if (j.state === 'completed') b.completed++
      else if (j.state === 'failed' || j.state === 'timeout') b.failed++
      else b.other++
      const jIn = Number(j.tokens?.input || 0)
      const jOut = Number(j.tokens?.output || 0)
      b.tokensIn += jIn
      b.tokensOut += jOut
      b.totalTokens += jIn + jOut
    }
    for (const r of invocations) {
      const b = dailyMap.get(r.date)
      if (!b) continue
      b.calls++
      if (r.source === 'mcp') b.mcpCalls++
    }
  }

  const byModel = [...modelMap.values()]
    .sort((a, b) => (b.totalTokens - a.totalTokens) || (b.jobs - a.jobs))
    .map(m => {
      const done = m.completed + m.failed
      return {
        model: m.model,
        jobs: m.jobs,
        completed: m.completed,
        failed: m.failed,
        successRate: done > 0 ? Math.round((m.completed / done) * 1000) / 10 : null,
        tokensIn: m.tokensIn,
        tokensOut: m.tokensOut,
        totalTokens: m.totalTokens,
        avgSecs: m.jobs > 0 ? Math.round(m.totalSecs / m.jobs) : 0,
        sharePct: totalTokens > 0
          ? Math.round((m.totalTokens / totalTokens) * 1000) / 10
          : (totalJobs > 0 ? Math.round((m.jobs / totalJobs) * 1000) / 10 : 0),
      }
    })

  const byWorkspace = [...wsMap.values()].sort((a, b) => (b.jobs - a.jobs) || (b.totalTokens - a.totalTokens))

  const recentJobs = jobs.slice(0, 8).map(j => ({
    id: j.id,
    label: j.label,
    state: j.state,
    model: j.model,
    secs: j.secs,
    steps: j.steps,
    tokens: j.tokens,
    startedAt: j.startedAt,
    source: j.source,
    cwd: j.cwd,
  }))

  const recentCalls = [...invocations]
    .sort((a, b) => b.ts - a.ts)
    .slice(0, 6)

  return {
    ok: true,
    version: VERSION,
    workspace,
    scope,
    range: win.range,
    from: win.fromIso,
    to: win.toIso,
    granularity,
    petOnline: petOnline(),
    updatedAt: new Date().toISOString(),
    summary,
    series,
    daily: series, // backwards-compatible alias
    byModel,
    byWorkspace,
    byPermission,
    mcpCalls: {
      total: mcpTotal,
      errors: mcpErrors,
      byTool,
      globalOnly: false,
    },
    panelCalls: {
      total: panelTotal,
      errors: panelErrors,
    },
    byAction: Object.values(byAction).sort((a, b) => b.count - a.count),
    recentJobs,
    recentCalls,
    knownWorkspaces: loadKnownWorkspaces(),
  }
}

// ---------------------------------------------------------------------------
// Text rendering (MCP side)
// ---------------------------------------------------------------------------

export function renderJob(job, { full }) {
  const secs = Math.round(((job.endedAt || Date.now()) - job.startedAt) / 1000)
  const lines = []
  const icon = {
    running: '⏳', completed: '✅', failed: '❌', cancelled: '⛔', timeout: '⏱',
  }[job.state] || '•'
  lines.push(`${icon} ${job.label}`)
  lines.push(`状态    ${job.state}${job.state === 'running' ? `（已 ${secs}s，用 dsh_job 继续等）` : `（耗时 ${secs}s）`}`)
  lines.push(`任务 ID ${job.id}`)
  if (job.sessionId) lines.push(`会话 ID ${job.sessionId}`)
  if (job.model) lines.push(`模型    ${job.model}（${job.modelSource === 'saved' ? '面板选定' : '桌面版默认'}）`)
  if (job.reasoningEffort && job.modelSource === 'saved') lines.push(`推理档位 ${job.reasoningEffort}`)
  if (job.effortNote) lines.push(`档位调整 ${job.effortNote}`)
  lines.push(`工作区  ${job.cwd}`)
  lines.push(`权限    ${job.permissionMode}`)
  lines.push(`进度    ${job.steps} 步 · 输入 ${job.tokensIn ?? job.tokens?.input ?? 0} tok · 输出 ${job.tokensOut ?? job.tokens?.output ?? 0} tok`)

  const tools = (job.toolCalls || []).slice(-15)
  if (tools.length) {
    lines.push('')
    lines.push(`工具调用（最近 ${tools.length} 条）`)
    for (const t of tools) {
      const mark = t.status === 'error' ? '✗' : (t.status === 'running' ? '…' : '✓')
      lines.push(`  ${mark} ${t.tool}  ${clip(t.input, 100)}${t.error ? `\n      └ ${t.error}` : ''}`)
    }
  }

  if (job.error) {
    lines.push('')
    lines.push(`错误    ${clip(errorText(job), 500)}`)
  }

  if (full && job.finalText) {
    lines.push('')
    lines.push('最终回复')
    lines.push(clip(job.finalText, 4000))
  }

  lines.push('')
  lines.push(`日志    ${job.logPath}`)
  return lines.join('\n')
}

export function renderIndexList(jobs) {
  if (!jobs.length) return '还没有匹配的任务。用 dsh_run 派一个。'
  const lines = [`任务列表（共 ${jobs.length} 条，最新在前）`, '']
  for (const j of jobs.slice(0, 40)) {
    const secs = Math.round(((j.endedAt || Date.now()) - (j.startedAt || Date.now())) / 1000)
    const icon = { running: '⏳', completed: '✅', failed: '❌', cancelled: '⛔', timeout: '⏱' }[j.state] || '•'
    const dt = j.startedAt ? localDateTimeStr(j.startedAt).slice(5, 16) : ''
    lines.push(`${icon} ${dt}  ${j.id}  ${String(j.state).padEnd(9)} ${secs}s  ${j.steps || 0}步  ${j.label}`)
  }
  if (jobs.length > 40) lines.push(`…另有 ${jobs.length - 40} 条`)
  return lines.join('\n')
}

/** Text view of the job list for MCP dsh_jobs (backwards compatible + optional time/state/scope filters). */
export function listJobsText(cwdOrOpts, onlyRunning) {
  const opts = typeof cwdOrOpts === 'object' && cwdOrOpts !== null
    ? cwdOrOpts
    : { cwd: cwdOrOpts, onlyRunning }
  const res = listJobsState({
    cwd: opts.cwd,
    onlyRunning: opts.onlyRunning,
    state: opts.state,
    scope: opts.allWorkspaces ? 'all' : 'workspace',
    from: opts.from,
    to: opts.to,
    range: opts.range,
    q: opts.q,
    limit: opts.limit || 40,
  })
  return renderIndexList(res.jobs)
}

/** Text view of invocation history for MCP dsh_history. */
export function renderHistoryText(opts = {}) {
  const res = queryInvocations({
    preset: opts.preset || opts.range || (opts.from || opts.to ? 'custom' : '7d'),
    from: opts.from,
    to: opts.to,
    source: opts.source || 'all',
    action: opts.action || 'all',
    status: opts.status || 'all',
    cwd: opts.cwd || '',
    q: opts.q || '',
    limit: Math.min(100, Math.max(1, Number(opts.limit) || 30)),
  })

  const s = res.summary
  const lines = []
  const rangeDesc = res.query.from || res.query.to
    ? `${res.query.from ? localDateTimeStr(Date.parse(res.query.from)) : '起始'} ~ ${res.query.to ? localDateTimeStr(Date.parse(res.query.to)) : '现在'}`
    : '全部时间'
  lines.push(`📋 agy-dsh-helper 调用记录（${rangeDesc}）`)
  lines.push(
    `汇总：共 ${s.totalCalls} 次调用（MCP ${s.mcpCalls} / 面板 ${s.panelCalls}）` +
    ` · 成功 ${s.okCalls} / 异常 ${s.errorCalls}` +
    (s.successRate !== null ? `（${s.successRate}%）` : '') +
    ` · Token ${s.totalTokens.toLocaleString('en-US')}`
  )
  lines.push('')

  if (!res.items.length) {
    lines.push('该时间范围内没有匹配的调用记录。')
    return lines.join('\n')
  }

  let lastDate = ''
  for (const r of res.items) {
    if (r.date !== lastDate) {
      if (lastDate) lines.push('')
      lines.push(`── ${r.date} ──`)
      lastDate = r.date
    }
    const icon = r.effectiveStatus === 'error' || r.effectiveStatus === 'failed' || r.effectiveStatus === 'timeout'
      ? '❌'
      : r.effectiveStatus === 'running'
        ? '⏳'
        : r.effectiveStatus === 'cancelled'
          ? '⛔'
          : '✅'
    const hhmmss = r.timeText.slice(11, 19)
    const src = r.source === 'panel' ? '面板' : 'MCP'
    const tok = r.totalTokens > 0 ? ` · ${r.totalTokens.toLocaleString('en-US')} tok` : ''
    const dur = r.durationMs >= 1000 ? `${(r.durationMs / 1000).toFixed(1)}s` : `${r.durationMs}ms`
    const ws = r.workspaceName ? ` · [${r.workspaceName}]` : ''
    lines.push(`${icon} ${hhmmss} [${src}/${r.action}] ${r.label} (${dur}${tok}${ws})`)
    if (r.jobId) lines.push(`     job=${r.jobId} state=${r.jobState || r.effectiveStatus}${r.model ? ` model=${r.model}` : ''}`)
    if (r.error || r.jobError) lines.push(`     err=${clip(r.error || r.jobError, 160)}`)
  }

  if (res.hasMore) {
    lines.push('')
    lines.push(`…共 ${res.total} 条，当前显示前 ${res.items.length} 条（可加大 limit 或缩小时间范围）。`)
  }
  return lines.join('\n')
}

export function getJobText(jobId, cwd) {
  if (!jobId) throw new Error('jobId 不能为空')
  const live = running.get(jobId)
  if (live) return { live: true, job: live }
  const workspace = safeWorkspace(cwd)
  if (workspace) {
    const rec = loadIndex(dataPaths(workspace)).find(j => j.id === jobId)
    if (rec) {
      const view = { ...rec, tokensIn: rec.tokens?.input || 0, tokensOut: rec.tokens?.output || 0, toolCalls: rec.toolCalls || [] }
      if (!view.toolCalls.length && view.logPath) {
        const trace = readJobTrace(view.logPath)
        if (trace) view.toolCalls = trace.toolCalls
      }
      return { live: false, job: view }
    }
  }
  const all = loadAllJobsMap(workspace)
  const hit = all.get(jobId)
  if (hit) {
    const view = { ...hit, tokensIn: hit.tokens?.input || 0, tokensOut: hit.tokens?.output || 0 }
    if (!view.toolCalls.length && view.logPath) {
      const trace = readJobTrace(view.logPath)
      if (trace) view.toolCalls = trace.toolCalls
    }
    return { live: false, job: view }
  }
  throw new Error(`找不到任务 ${jobId}。用 dsh_jobs 看有哪些。`)
}

export function shutdownAll() {
  for (const job of running.values()) {
    job.cancelled = true
    killTree(job)
  }
}

export { sleep }
