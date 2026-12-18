// agy-dsh-helper side panel — sidecar backend (v3.5.2).
//
// The host starts this with `node main.mjs` and injects the sidecar_sdk ESM
// resolver, so the bare `sidecar_sdk` import resolves without local node_modules.
//
// Every route here is driven by a user click in the panel. Active user actions
// (run / cancel / select / import) are recorded in the shared invocations.jsonl
// ledger alongside MCP tool calls so every plugin invocation is time-queryable.

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SidecarApp, Response } from 'sidecar_sdk'

import {
  VERSION,
  log,
  getState,
  getCatalogState,
  refreshDshStatus,
  getDshStatus,
  selectModel,
  listJobsState,
  getJobState,
  cancelJobState,
  runJobState,
  getDashboardStats,
  queryInvocations,
  exportInvocations,
  importWorkspaceHistory,
  shutdownAll,
} from '../../server/dsh-core.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))

const STATIC = {
  '/panel.css': 'text/css; charset=utf-8',
  '/panel.js': 'application/javascript; charset=utf-8',
}

const app = new SidecarApp()

app.page('/', () => readFileSync(join(__dirname, 'index.html'), 'utf-8'))

const LOGO_PNG = join(__dirname, '..', '..', 'assets', 'logo.png')
const LOGO_SVG = join(__dirname, '..', '..', 'assets', 'logo.svg')

app.api('/logo.png', () => new Response(readFileSync(LOGO_PNG), {
  contentType: 'image/png',
  headers: { 'cache-control': 'no-cache' },
}), 'GET')
app.api('/logo.svg', () => new Response(readFileSync(LOGO_SVG), {
  contentType: 'image/svg+xml',
  headers: { 'cache-control': 'no-cache' },
}), 'GET')

for (const [route, type] of Object.entries(STATIC)) {
  app.api(route, () => new Response(
    readFileSync(join(__dirname, route.slice(1)), 'utf-8'),
    { contentType: type },
  ), 'GET')
}

// --- state & catalog -------------------------------------------------------

app.api('/api/state', data => getState(data?.cwd), 'GET')

// --- DSH online status & refresh ------------------------------------------

// `fresh=1` forces an immediate network probe; otherwise a cached verdict is
// served when it is younger than 25 s. The probe never returns auth tokens or
// cookies — only a boolean/url/port/latency verdict.
app.api('/api/dsh-status', async data => {
  try {
    return await getDshStatus({
      maxAgeMs: data?.fresh === '1' || data?.fresh === 'true' || data?.fresh === true ? 0 : undefined,
      timeoutMs: data?.timeoutMs ? Number(data.timeoutMs) : undefined,
    })
  } catch (e) {
    log('dsh-status failed:', e.message)
    return { ok: false, online: false, error: e.message }
  }
}, 'GET')

app.api('/api/refresh', async data => {
  try {
    return await refreshDshStatus({
      forceNew: data?.forceNew === true || data?.forceNew === 'true',
      timeoutMs: data?.timeoutMs ? Number(data.timeoutMs) : undefined,
    })
  } catch (e) {
    log('refresh failed:', e.message)
    return { ok: false, online: false, error: e.message }
  }
}, 'POST')

app.api('/api/models', async data => {
  try {
    return await getCatalogState(data?.cwd, { fresh: data?.fresh === '1' || data?.fresh === 'true' || data?.fresh === true })
  } catch (e) {
    log('models failed:', e.message)
    return { ok: false, error: e.message }
  }
}, 'GET')

// --- user actions (all recorded into invocations.jsonl) --------------------

app.api('/api/select', async data => {
  try {
    return await selectModel({
      clear: data.clear === true || data.clear === 'true',
      provider: data.provider,
      model: data.model,
      reasoningEffort: data.reasoningEffort,
      cwd: data.cwd,
    })
  } catch (e) {
    return { ok: false, error: e.message }
  }
}, 'POST')

app.api('/api/jobs', data => {
  try {
    return listJobsState({
      cwd: data?.cwd,
      onlyRunning: data?.onlyRunning,
      scope: data?.scope,
      state: data?.state,
      from: data?.from,
      to: data?.to,
      range: data?.range,
      q: data?.q,
      limit: data?.limit,
    })
  } catch (e) {
    return { ok: false, error: e.message }
  }
}, 'GET')

app.api('/api/job', data => {
  try {
    return getJobState({ jobId: data?.jobId, cwd: data?.cwd })
  } catch (e) {
    return { ok: false, error: e.message }
  }
}, 'GET')

app.api('/api/cancel', async data => {
  try {
    return await cancelJobState({ jobId: data.jobId, cwd: data.cwd })
  } catch (e) {
    return { ok: false, error: e.message }
  }
}, 'POST')

app.api('/api/run', data => {
  try {
    return runJobState({
      task: data.task,
      cwd: data.cwd,
      sessionId: data.sessionId,
      label: data.label,
      permissionMode: data.permissionMode,
      timeoutSec: data.timeoutSec,
      addDirs: data.addDirs,
    })
  } catch (e) {
    return { ok: false, error: e.message }
  }
}, 'POST')

// --- dashboard & invocation ledger queries ---------------------------------

app.api('/api/stats', data => {
  try {
    return getDashboardStats({
      cwd: data?.cwd,
      range: data?.range,
      scope: data?.scope,
      from: data?.from,
      to: data?.to,
    })
  } catch (e) {
    log('stats failed:', e.message)
    return { ok: false, error: e.message }
  }
}, 'GET')

app.api('/api/calls', data => {
  try {
    return queryInvocations({
      preset: data?.preset || data?.range,
      from: data?.from,
      to: data?.to,
      source: data?.source,
      category: data?.category,
      action: data?.action,
      status: data?.status,
      scope: data?.scope,
      cwd: data?.cwd,
      workspace: data?.workspace,
      model: data?.model,
      q: data?.q,
      sort: data?.sort,
      limit: data?.limit,
      offset: data?.offset,
      currentCwd: data?.currentCwd,
    })
  } catch (e) {
    log('calls query failed:', e.message)
    return { ok: false, error: e.message }
  }
}, 'GET')

app.api('/api/calls/export', data => {
  try {
    const exp = exportInvocations({
      preset: data?.preset || data?.range,
      from: data?.from,
      to: data?.to,
      source: data?.source,
      category: data?.category,
      action: data?.action,
      status: data?.status,
      scope: data?.scope,
      cwd: data?.cwd,
      workspace: data?.workspace,
      model: data?.model,
      q: data?.q,
      sort: data?.sort,
      currentCwd: data?.currentCwd,
      format: data?.format,
    })
    return {
      ok: true,
      filename: exp.filename,
      contentType: exp.contentType,
      content: exp.body,
    }
  } catch (e) {
    log('calls export failed:', e.message)
    return { ok: false, error: e.message }
  }
}, 'GET')

app.api('/api/workspaces/import', data => {
  try {
    return importWorkspaceHistory(data?.cwd)
  } catch (e) {
    return { ok: false, error: e.message }
  }
}, 'POST')

app.run()

const bye = () => {
  shutdownAll()
  process.exit(0)
}
process.on('SIGTERM', bye)
process.on('SIGINT', bye)

log(`dsh panel sidecar v${VERSION} ready`)
