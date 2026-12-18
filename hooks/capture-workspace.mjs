#!/usr/bin/env node
// Antigravity hook: capture the current workspace path and persist it for the
// MCP server & sidecar. Also maintains known-workspaces.json so historical
// workspaces remain discoverable in the dashboard and invocation query views.
// Registered on SessionStart and PreInvocation so it survives workspace switches.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'

const PLUGIN_NAME = basename(dirname(dirname(fileURLToPath(import.meta.url))))
const DATA = process.env.PLUGIN_DATA
  || join(homedir(), '.gemini', 'antigravity', 'plugin_data', PLUGIN_NAME)

const done = () => {
  // A valid (empty) hook response. Never block the agent on our account.
  process.stdout.write('{}')
  process.exit(0)
}

function rememberKnownWorkspace(ws) {
  try {
    const file = join(DATA, 'known-workspaces.json')
    const norm = resolve(ws).replace(/[\\/]+$/, s => (ws.length <= 3 ? s : ''))
    const key = process.platform === 'win32' ? norm.toLowerCase() : norm
    let list = []
    if (existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
        if (Array.isArray(parsed?.workspaces)) list = parsed.workspaces
      } catch {}
    }
    if (list.some(p => (process.platform === 'win32' ? String(p).toLowerCase() : String(p)) === key)) return
    list.unshift(norm)
    writeFileSync(file, JSON.stringify({
      updatedAt: new Date().toISOString(),
      workspaces: list.slice(0, 60),
    }, null, 2), 'utf8')
  } catch {
    // Non-fatal
  }
}

let raw = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', c => { raw += c })
process.stdin.on('error', done)
process.stdin.on('end', () => {
  try {
    const payload = raw.trim() ? JSON.parse(raw) : {}
    const paths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : []
    const workspace = paths[0] || payload.cwd || ''
    if (workspace) {
      const record = {
        workspace,
        workspacePaths: paths,
        cwd: payload.cwd || '',
        conversationId: payload.conversationId || '',
        hookEventName: payload.hookEventName || '',
        updatedAt: new Date().toISOString(),
      }
      mkdirSync(DATA, { recursive: true })
      writeFileSync(join(DATA, 'workspace.json'), JSON.stringify(record, null, 2), 'utf8')
      rememberKnownWorkspace(workspace)
    }
  } catch {
    // Swallow: a broken hook must never break the user's session.
  }
  done()
})

// Guard against a host that opens stdin but never closes it.
setTimeout(done, 3000)
