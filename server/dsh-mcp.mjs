#!/usr/bin/env node
// agy-dsh-helper MCP server (v1.1.0).
//
// Gives the Antigravity agent five tools to hand work to the local DeepSeek
// Harness and query its invocation history:
//   dsh_run / dsh_job / dsh_jobs / dsh_cancel / dsh_history
//
// Every single tool invocation (success or failure) is recorded in the
// append-only plugin_data/agy-dsh-helper/invocations.jsonl ledger with millisecond
// timestamps, resolved workspace, duration, parameters, and linked job metadata.
//
// Model selection remains a user-only action in the side panel
// (sidecars/dsh_panel) and is deliberately NOT reachable from here.
//
// Zero npm dependencies. Speaks MCP (JSON-RPC 2.0, newline-delimited) over stdio.
// stdout is reserved for protocol messages — all logging goes to stderr.

import {
  CFG, VERSION, log, PERMISSION_MODES,
  startJob, waitFor, cancelJob, safeWorkspace,
  renderJob, listJobsText, getJobText, renderHistoryText,
  findPetPort, shutdownAll, recordToolCall,
} from './dsh-core.mjs'

const TOOLS = [
  {
    name: 'dsh_run',
    description:
      '把一段可独立完成的任务派给本机 DeepSeek Harness 后台执行。' +
      '任务数据（日志、会话、产物）会落在当前工作区的 dsh-data/ 里，调用会自动收录到调用记录账本。' +
      '进度会同步到 dsh-pet 桌宠。task 必须自包含：写清目标、范围、约束、交付物。' +
      '用哪个模型由用户在 agy-dsh-helper 侧栏面板里点选，这里不能指定。',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '完整任务说明。DSH 看不到你的对话上下文，必须自包含。' },
        cwd: {
          type: 'string',
          description: '工作区绝对路径。省略则用 Antigravity hook 记录的当前工作区。',
        },
        sessionId: { type: 'string', description: '续接已有会话（返工/追问用）。必须与首次任务同一 cwd。' },
        permissionMode: {
          type: 'string',
          enum: PERMISSION_MODES,
          description: 'read-only 只读调研；workspace-write 可改文件（默认）；danger-full-access 无限制。',
        },
        addDirs: {
          type: 'array',
          items: { type: 'string' },
          description: '额外可写目录（绝对路径）。',
        },
        waitSec: { type: 'number', description: `同步等待秒数，默认 ${CFG.defaultWaitSec}。超时不会杀任务，只是先返回。` },
        timeoutSec: { type: 'number', description: `任务硬超时秒数，默认 ${CFG.defaultTimeoutSec}。到点强制杀进程树。` },
        label: { type: 'string', description: '任务短名，显示在桌宠和任务列表里。省略则截取 task 前 40 字。' },
      },
      required: ['task'],
    },
  },
  {
    name: 'dsh_job',
    description: '查看单个任务的详情，或等待它跑完。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: 'dsh_run 返回的任务 ID。' },
        waitSec: { type: 'number', description: '最多等待多少秒，默认 60。' },
        cwd: { type: 'string', description: '工作区绝对路径。省略则用 hook 记录的当前工作区。' },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'dsh_jobs',
    description: '列出派发过的任务（支持按时间范围、状态、关键字筛选及跨工作区查看）。',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: '工作区绝对路径。省略则用 hook 记录的当前工作区。' },
        onlyRunning: { type: 'boolean', description: '只看运行中的。' },
        state: {
          type: 'string',
          enum: ['all', 'running', 'completed', 'failed', 'cancelled', 'timeout'],
          description: '按状态筛选。',
        },
        range: {
          type: 'string',
          enum: ['today', 'yesterday', '24h', '7d', '30d', 'month', 'all'],
          description: '快捷时间范围。',
        },
        from: { type: 'string', description: '起始时间（本地 YYYY-MM-DD、YYYY-MM-DD HH:mm 或 ISO 时间戳）。' },
        to: { type: 'string', description: '结束时间（本地 YYYY-MM-DD、YYYY-MM-DD HH:mm 或 ISO 时间戳）。' },
        allWorkspaces: { type: 'boolean', description: '是否跨全部工作区列出，默认 false（仅当前工作区）。' },
        q: { type: 'string', description: '按标题/任务内容/模型/ID 关键字筛选。' },
        limit: { type: 'number', description: '返回最大条数，默认 40。' },
      },
    },
  },
  {
    name: 'dsh_cancel',
    description: '中止一个正在跑的任务，杀掉整个进程树。',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '要中止的任务 ID。' },
        cwd: { type: 'string', description: '工作区绝对路径。省略则用 hook 记录的当前工作区。' },
      },
      required: ['jobId'],
    },
  },
  {
    name: 'dsh_history',
    description:
      '按时间范围查询 agy-dsh-helper 插件的每一次调用记录（包含 MCP 工具调用与侧栏面板操作），' +
      '返回调用汇总、成功率、Token 用量与按日期分组的时间线明细。',
    inputSchema: {
      type: 'object',
      properties: {
        preset: {
          type: 'string',
          enum: ['today', 'yesterday', '24h', '7d', '30d', 'month', 'all'],
          description: '快捷时间范围（未传 from/to 时生效，默认 7d）。',
        },
        from: { type: 'string', description: '起始时间（YYYY-MM-DD、YYYY-MM-DD HH:mm 或 ISO 时间戳，按本地时区解析）。' },
        to: { type: 'string', description: '结束时间（YYYY-MM-DD、YYYY-MM-DD HH:mm 或 ISO 时间戳，按本地时区解析）。' },
        source: {
          type: 'string',
          enum: ['all', 'mcp', 'panel'],
          description: '按调用来源筛选：all（全部）、mcp（AI 调用）、panel（面板操作）。',
        },
        action: {
          type: 'string',
          description: '按具体动作筛选（如 dsh_run、dsh_job、panel_run、panel_select 等，可用逗号分隔）。',
        },
        status: {
          type: 'string',
          enum: ['all', 'ok', 'error', 'running', 'completed', 'failed', 'cancelled', 'timeout'],
          description: '按调用或任务状态筛选。',
        },
        cwd: { type: 'string', description: '仅看指定工作区的调用记录（绝对路径）；省略则查全部工作区。' },
        q: { type: 'string', description: '关键字搜索（匹配标题、任务说明、模型、工作区、错误信息、任务 ID）。' },
        limit: { type: 'number', description: '最多返回条数（1–100，默认 30）。' },
      },
    },
  },
]

async function callTool(name, args = {}) {
  switch (name) {
    case 'dsh_run': {
      const job = startJob({
        task: args.task,
        cwd: args.cwd,
        sessionId: args.sessionId,
        permissionMode: args.permissionMode,
        addDirs: args.addDirs,
        timeoutSec: args.timeoutSec,
        label: args.label,
        source: 'mcp',
      })
      const waitSec = args.waitSec === undefined ? CFG.defaultWaitSec : Number(args.waitSec)
      await waitFor(job, waitSec)
      const text = renderJob(job, { full: true })
      const tokIn = job.tokensIn || 0
      const tokOut = job.tokensOut || 0
      return {
        text,
        meta: {
          cwd: job.cwd,
          jobId: job.id,
          label: job.label,
          model: job.model,
          permissionMode: job.permissionMode,
          sessionId: job.sessionId,
          tokens: {
            input: tokIn,
            output: tokOut,
            cacheRead: job.tokensCacheRead || 0,
            cacheWrite: job.tokensCacheWrite || 0,
          },
          steps: job.steps || 0,
          jobState: job.state,
          resultSummary: `${job.state} · ${job.steps || 0} 步 · ${tokIn + tokOut} tok`,
        },
      }
    }

    case 'dsh_job': {
      const { live, job } = getJobText(args.jobId, args.cwd)
      if (live) {
        await waitFor(job, args.waitSec === undefined ? 60 : Number(args.waitSec))
      }
      const text = renderJob(job, { full: true })
      return {
        text,
        meta: {
          cwd: job.cwd || safeWorkspace(args.cwd),
          jobId: job.id,
          label: `查询 ${job.label || job.id}`,
          model: job.model || null,
          sessionId: job.sessionId || null,
          jobState: job.state,
          resultSummary: `状态 ${job.state} · ${job.steps || 0} 步`,
        },
      }
    }

    case 'dsh_jobs': {
      const text = listJobsText(args)
      const firstLine = text.split('\n')[0] || ''
      return {
        text,
        meta: {
          cwd: safeWorkspace(args.cwd),
          label: args.onlyRunning ? '列出运行中任务' : (args.allWorkspaces ? '列出全部工作区任务' : '列出工作区任务'),
          resultSummary: firstLine,
        },
      }
    }

    case 'dsh_cancel': {
      const job = await cancelJob(args.jobId, args.cwd)
      const text = renderJob({
        ...job,
        tokensIn: job.tokensIn ?? job.tokens?.input ?? 0,
        tokensOut: job.tokensOut ?? job.tokens?.output ?? 0,
        toolCalls: job.toolCalls || [],
      }, { full: false })
      return {
        text,
        meta: {
          cwd: job.cwd || safeWorkspace(args.cwd),
          jobId: job.id,
          label: `中止 ${job.label || job.id}`,
          model: job.model || null,
          jobState: 'cancelled',
          resultSummary: `已中止任务 ${job.id}`,
        },
      }
    }

    case 'dsh_history': {
      const text = renderHistoryText(args)
      const summaryLine = text.split('\n').slice(0, 2).join(' · ')
      return {
        text,
        meta: {
          cwd: args.cwd || safeWorkspace(''),
          label: `查询调用记录${args.from || args.to ? ` (${args.from || ''}~${args.to || ''})` : (args.preset ? ` (${args.preset})` : '')}`,
          resultSummary: summaryLine,
        },
      }
    }

    default:
      throw new Error(`未知工具：${name}`)
  }
}

// ---------------------------------------------------------------------------
// JSON-RPC over stdio
// ---------------------------------------------------------------------------

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  let i
  while ((i = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, i)
    buffer = buffer.slice(i + 1)
    if (!line.trim()) continue
    let msg
    try { msg = JSON.parse(line) } catch { continue }
    handle(msg)
  }
})

async function handle(msg) {
  const { id, method, params } = msg
  if (id === undefined) return // notification

  try {
    switch (method) {
      case 'initialize':
        reply(id, {
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {} },
      serverInfo: { name: 'agy-dsh-helper', version: VERSION },
          instructions:
            '把可独立完成的子任务派给本机 DeepSeek Harness。' +
            '派活：dsh_run 传自包含的 task（目标/范围/约束/交付）；cwd 省略则用当前工作区。' +
            '跟进：dsh_job 看进度，dsh_jobs 看任务（支持时间/状态筛选），dsh_cancel 中止，dsh_history 按时间查询每一次插件调用记录。' +
          '用哪个模型由用户自己在 agy-dsh-helper 侧栏面板里点选，这里没有选模型的工具。' +
            '任务数据落在当前工作区的 dsh-data/，所有调用收录于 plugin_data，完成或失败会通知 dsh-pet 桌宠。',
        })
        break

      case 'tools/list':
        reply(id, { tools: TOOLS })
        break

      case 'tools/call': {
        const name = params?.name
        const args = params?.arguments || {}
        const t0 = Date.now()
        try {
          const { text, meta } = await callTool(name, args)
          recordToolCall(name, {
            ok: true,
            ms: Date.now() - t0,
            argsSummary: args,
            ...(meta || {}),
          })
          reply(id, { content: [{ type: 'text', text }] })
        } catch (e) {
          recordToolCall(name, {
            ok: false,
            cwd: safeWorkspace(args.cwd),
            ms: Date.now() - t0,
            jobId: args.jobId || null,
            label: args.label || (args.jobId ? `${name} ${args.jobId}` : name),
            argsSummary: args,
            error: e.message || String(e),
          })
          reply(id, {
            content: [{ type: 'text', text: `错误：${e.message}` }],
            isError: true,
          })
        }
        break
      }

      case 'ping':
        reply(id, {})
        break

      default:
        replyError(id, -32601, `Method not found: ${method}`)
    }
  } catch (e) {
    log('handler error:', e.stack || e.message)
    replyError(id, -32603, String(e.message || e))
  }
}

function shutdown() {
  shutdownAll()
  process.exit(0)
}
process.stdin.on('end', shutdown)
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

findPetPort()
  log(`agy-dsh-helper v${VERSION} ready; plugin data at`, CFG.pluginData)
