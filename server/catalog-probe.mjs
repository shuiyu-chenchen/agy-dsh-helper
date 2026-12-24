// agy-dsh-helper catalog probe (v1.1.0).
//
// A tiny host-side probe plugin executed by the installed DSH headless runtime
// (with the managed profile and the real desktop model bundles) inside a
// short-lived, dedicated process. It asks DSH's own `llm` service for:
//   - the live provider list (ctx.llm.listProviders(), ctx.llm.listConfigurableProviders())
//   - each provider's live models (ctx.llm.listModels(provider))
//   - each model's reasoning metadata (ctx.llm.resolveModelInfo(provider, model))
// and writes the result as JSON to AGY_DSH_HELPER_CATALOG_OUT, then exits.
//
// DSH 0.3.0-rc.3 no longer serves dsh-pet's legacy `GET /models` bridge on the
// desktop web host (it answers 401 from the authenticated web app), so this is
// the supported way to enumerate the real catalog without reading any secrets.
// No credentials are written to the output — only provider/model ids and the
// public reasoning-effort capability metadata.

import { writeFileSync } from 'node:fs'

export const name = 'agy-dsh-helper-catalog-probe'
export const inject = ['llm']

const POLL_MS = 400
const QUIET_MS_REQUIRED = 1800
const MIN_WAIT_MS = 2600

export function apply(ctx) {
  const outFile = process.env.AGY_DSH_HELPER_CATALOG_OUT
  if (!outFile) return
  const timeoutMs = Math.max(2000, Number(process.env.AGY_DSH_HELPER_CATALOG_TIMEOUT_MS) || 15000)
  const nonce = process.env.AGY_DSH_HELPER_CATALOG_NONCE || ''

  let finished = false
  let pollTimer = null
  const startedAt = Date.now()
  let lastSignature = ''
  let lastChangeAt = Date.now()

  const writeResult = payload => {
    try {
      writeFileSync(outFile, JSON.stringify({ nonce, ...payload }, null, 2), 'utf8')
    } catch {}
  }

  const providerIds = llm => {
    let list = []
    try {
      if (typeof llm.listProviders === 'function') list = llm.listProviders()
    } catch {}
    if ((!Array.isArray(list) || !list.length) && typeof llm.listConfigurableProviders === 'function') {
      try { list = llm.listConfigurableProviders() } catch {}
    }
    return (Array.isArray(list) ? list : [])
      .filter(p => p && typeof p.id === 'string')
      .map(p => ({ id: p.id, name: p.name || p.displayName || p.id }))
  }

  const collect = async () => {
    const llm = ctx.llm
    const providers = providerIds(llm)
    const out = []
    for (const p of providers) {
      const entry = { id: p.id, name: p.name, models: [] }
      try {
        const models = typeof llm.listModels === 'function' ? await llm.listModels(p.id) : []
        for (const m of (Array.isArray(models) ? models : [])) {
          if (!m || typeof m.id !== 'string') continue
          let info = m
          if (typeof llm.resolveModelInfo === 'function') {
            try { info = { ...m, ...(await llm.resolveModelInfo(p.id, m.id)) } } catch {}
          } else if (typeof llm.resolveModel === 'function') {
            try { info = { ...m, ...(await llm.resolveModel(p.id, m.id)) } } catch {}
          }
          const reasoning = info?.reasoning || m.reasoning || null
          let normalized = null
          if (reasoning && typeof reasoning === 'object') {
            const efforts = Array.isArray(reasoning.efforts)
              ? reasoning.efforts
                  .filter(e => e && typeof e.id === 'string' && e.id)
                  .map(e => ({ id: e.id, name: e.name || e.id }))
              : Array.isArray(reasoning.supportedEfforts)
                ? reasoning.supportedEfforts.filter(e => typeof e === 'string' && e).map(e => ({ id: e, name: e }))
                : []
            normalized = {
              efforts,
              ...(reasoning.defaultEffort ? { defaultEffort: reasoning.defaultEffort } : {}),
            }
          }
          entry.models.push({
            id: m.id,
            name: info?.name || m.name || m.id,
            reasoning: normalized,
          })
        }
      } catch (e) {
        entry.error = String(e?.message || e).slice(0, 300)
      }
      out.push(entry)
    }
    return out
  }

  const finish = async (why, forced = false) => {
    if (finished) return
    finished = true
    if (pollTimer) clearTimeout(pollTimer)
    try {
      const providers = forced && Array.isArray(forced) ? forced : await collect()
      const totalModels = providers.reduce((n, p) => n + (p.models?.length || 0), 0)
      writeResult({ ok: true, why, at: new Date().toISOString(), providers, totalModels })
    } catch (e) {
      writeResult({ ok: false, why, at: new Date().toISOString(), error: String(e?.message || e).slice(0, 500) })
    }
    // Give stdout/stderr a tick to flush, then leave — the probe owns this process.
    setTimeout(() => process.exit(0), 40)
  }

  const tick = async () => {
    if (finished) return
    let sig = ''
    try {
      const llm = ctx.llm
      const list = providerIds(llm)
      const parts = []
      for (const p of list) {
        let count = 0
        try {
          const models = typeof llm.listModels === 'function' ? await llm.listModels(p.id) : []
          count = Array.isArray(models) ? models.length : 0
        } catch {}
        parts.push(`${p.id}:${count}`)
      }
      sig = parts.join('|')
    } catch {}
    const now = Date.now()
    if (sig !== lastSignature) {
      lastSignature = sig
      lastChangeAt = now
    }
    const hasModels = /:[1-9]\d*(\||$)/.test(sig)
    if (hasModels && now - lastChangeAt >= QUIET_MS_REQUIRED && now - startedAt >= MIN_WAIT_MS) {
      finish('stable')
      return
    }
    pollTimer = setTimeout(tick, POLL_MS)
  }

  try {
    ctx.on?.('llm/adapters-updated', () => { lastSignature = ''; lastChangeAt = Date.now() })
  } catch {}

  pollTimer = setTimeout(tick, 300)
  setTimeout(() => finish('timeout'), timeoutMs)
}
