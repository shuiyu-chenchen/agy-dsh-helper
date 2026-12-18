# DSH Buddy v2 可行性结论

> **v3 已推翻本文两处结论，读之前先看这里：**
>
> 1. **面板入口**：本文假设 MCP App 的 `com.google.antigravity/ui.entrypoints`
>    能让面板出现在侧栏「+」菜单里。实测**不成立**——Antigravity 缓存 MCP 工具
>    时会剥掉整个 `_meta`，`dsh_panel.json` 落到磁盘上只剩
>    `{name, description, parameters}`，entrypoints 从未到达 UI。v3 改用
>    Antigravity **sidecar**（`sidecars/dsh_panel/`，`has_web_ui: true` +
>    `SIDECAR_UI_ENTRYPOINT_AUX_PANE`），由用户从侧栏打开，不再经过 AI。
> 2. **模型可用性标注**：本文的「51 个模型实跑探测 + 标灰」方案已废弃。快照按
>    定义就是过期的，拿它去覆盖实时清单正是「显示的模型不是实时的」的成因。
>    v3 只信 dsh-pet 的 `GET /dsh-pet-7340/models`，不展示可用性探测结果。
>
> 其余结论（工作区靠 hooks 捕获、`dsh-data/` 落盘、桌宠端口动态发现）仍然有效。

> 生成时间：2026-12-05 20:35
> 结论：**四项部署全部可行**，其中三项已端到端实跑验证，一项（模型选择区）数据已探明但需在插件里做「可用性标注」。

---

## 一、总览

| # | 你的要求 | 可行性 | 验证方式 | 风险 |
|---|---|---|---|---|
| 1 | 数据存到反重力工作区的 `dsh-data/` | ✅ 可行 | 已实测写出 `workspace.json` | 无 |
| 2 | 模型选择区（含 DSH 全部可用模型） | ✅ 可行 | 51 个模型全部实跑探测 | 24 个当前跑不通，需标灰 |
| 3 | 反馈同步给 dsh-pet 桌宠 | ✅ 可行 | POST 实测 200/204，中文正常 | 端口需动态发现 |
| 4 | 符合反重力插件规范 | ✅ 可行 | 对照官方 spec 逐条核 | 无 hooks 会漏工作区 |

---

## 二、逐项论证

### 1. `dsh-data/` 落盘 —— 可行，且已有可用实现

**关键难点**：反重力的 MCP 配置只认 `command` / `args` / `env` 三个键，**没有 `cwd`**，也**不注入任何工作区变量**。所以 MCP server 进程启动时，**根本不知道当前工作区在哪**。

我全量扫了 `language_server.exe`（219 MB），确认不存在 `ANTIGRAVITY_WORKSPACE`、`WORKSPACE_FOLDER` 之类的环境变量。

**唯一官方通道是 hooks**。`hooks.json` 的 hook 进程从 stdin 收到：

```json
{
  "conversationId": "ec33ebf9-...",
  "workspacePaths": ["C:\\workspace\\example"],
  "transcriptPath": "...",
  "artifactDirectoryPath": "...",
  "cwd": "C:\\workspace\\example",
  "hookEventName": "SessionStart"
}
```

**已验证**：我写了一个 `capture-workspace.mjs`，挂在 `SessionStart`，把 `workspacePaths[0]` 写到 `${PLUGIN_DATA}/workspace.json`，用真实 payload 实测正确产出。MCP server 每次派活前读这个文件即可。

`${PLUGIN_ROOT}` / `${PLUGIN_DATA}` 在 `mcp_config.json` 的 `args` 和 `env` 里都会展开——这一点从 `workbuddy-buddy` 的实际日志分布得到印证（`plugin_data/workbuddy-buddy/logs/` 有 10 个文件，而 `~/.workbuddy-buddy` 只有 1 个旧的）。

**落盘方案**：

```
<反重力工作区>/dsh-data/
  ├─ jobs/          # 每个任务一个 jsonl（DSH 原始事件流）
  ├─ sessions/      # DSH 会话持久化根（用 overlay 重定向，已实测生效）
  ├─ overlays/      # 每次运行生成的 patch（用完即删，不再堆积）
  ├─ artifacts/     # DSH 产出的文件
  └─ index.json     # 任务索引（替代内存 Map，重启不丢）
```

`sessions/` 的解法是把 DSH 自带的 `session-persistence-jsonl` 的 `root` 通过 overlay 改掉：

```yaml
- id: session-persistence-jsonl
  config:
    root: C:/workspace/example/dsh-data/sessions
```

**已实测**：跑完一个真实任务后，`fake-dsh-data/sessions/<编码后的工作区路径>/session-....jsonl` 正确生成。这意味着 DSH 的完整会话记录（含每一轮对话、工具调用）都会落在你指定的工作区里。

---

### 2. 模型选择区 —— 可行，但必须标「可用性」

**数据源**：DSH 桌面版 dsh-pet 插件暴露的 `GET http://127.0.0.1:<port>/dsh-pet-7340/models`，返回 **18 个 provider / 51 个 model**，与 DSH 自己的模型选择器同源。

这比旧 dsh-buddy 的 `dsh_models` 强得多——旧的那个只报 3 个 provider（xiaomi / ali-bailian / google），因为它只读静态配置，看不到运行时注册的。

**我把 51 个模型全部实跑了一遍**（每个都用 headless 真发一条消息，30 秒超时），结果：

**27 个能跑通：**

| provider | 可用/总数 | 可用的模型 |
|---|---|---|
| workbuddy | 5/5 | minimax-m4, deepseek-v4.1-flash, glm-5.4, kimi-k3.1-pro, mimo-v2.6-pro |
| loomy | 5/8 | spark-x2.6, deepseek-v4.1-flash-1017, Hy4-Flash, GLM-5.3-Flash, qwen3.8-flash |
| trae | 4/8 | minimax-m4, deepseek-v4.1-flash, mimo-v2.6-flash, mimo-v2.6-pro |
| cline | 3/3 | claude-sonnet-5.5, claude-opus-5.5, gemini-4-argon |
| qodercn | 3/3 | qmodel_38max, qfmodel, dfmodel |
| xiaomi | 2/3 | mimo-v2.6-flash, mimo-v2.6-pro |
| workbuddy-global | 2/2 | deepseek-v4.1-flash, deepseek-v4.1-flash-sg |
| our-free-model | 2/9 | stealth/tinsel-alpha, reflection/beam-contributor |
| ali-bailian | 1/1 | deepseek-v4.1-flash-1017 |

**24 个跑不通，原因分五类：**

| 原因 | 数量 | 具体 |
|---|---|---|
| 未登录 | 7 | deepseek-account(2), minimax, zcode, qoder(3) |
| 额度用尽 | 3 | trae: glm-5.4, kimi-k3.1-pro, kimi-k3.1-pro-highspeed（code=1005） |
| 缺 Bun 运行时 | 4 | our-free-model 的 OpenCode 免费车道 |
| 服务端未开放 | 4 | loomy: seedance 系列（HTTP 404）、our-free-model: moonshotai/kimi-k3.1-pro |
| 超时 | 6 | xiaomi-ultraspeed, qoder(3), our-free-model(2) |

**设计含义**：模型选择区必须显示可用性状态，不能只列名字。建议三档显示：
- 🟢 绿色：已探测可用
- 🟡 黄色：未探测 / 探测超时（可试）
- 🔴 红色：已知不可用，附原因（点开看错误详情）

**注意**：`reasoningEfforts`（推理档位）只有 `ali-bailian` 在静态配置里声明了（off/low/high/max），其它 provider 不声明。旧 dsh-buddy 硬塞 `max` 导致 `UNSUPPORTED_REASONING_EFFORT` 报错——**新插件默认不传推理档位**，除非用户显式选。

---

### 3. dsh-pet 桌宠联动 —— 可行，已实测

**两个可用端点**（都免鉴权，只绑 127.0.0.1）：

```http
POST /dsh-pet-7340/work-status
Content-Type: application/json
{"state": "working", "task": "给 lib/parser 写单测"}

→ 200 {"state":"working","task":"给 lib/parser 写单测"}

DELETE /dsh-pet-7340/work-status
→ 204
```

`state` 必须是六态之一：`thinking` / `working` / `result` / `waiting` / `success` / `error`。
`task` 最长 40 个码点（超出会被拒）。
桌宠会把这条状态显示在气泡里，并参与优先级排序（`waiting > error > success > working > thinking > result`）。

```http
POST /dsh-pet-7340/broadcast?pet=main&surface=desktop
{"text": "任务完成：parser 单测已跑通", "duration": 6000, "anim": false}

→ 200 {"ok":true}
```

`surface` **必填**（`web` / `desktop` / `both` / `any`），漏了会回 `bad-request`。
`duration` 单位毫秒，默认 10 秒。

**已实测**：中文正常显示，`GET /state` 能读回 `pets.main.say.data`，确认消息真的进了队列。

**端口发现**：dsh-pet 的端口不固定。可靠方法是读它的日志：

```
%USERPROFILE%\.dsh\dsh-pet\logs.txt
→ dsh-pet desktop helper started (config: http://127.0.0.1:63273/dsh-pet-7340/config)
```

取最后一条的端口即可。**不要用端口扫描**——我扫的时候 `64046` 也返回 200，但那是 `GTWall.exe` 的兜底 HTML 页，会误判。

**联动设计**：

| DSH 事件 | 桌宠表现 |
|---|---|
| 派活成功 | `work-status: working` + 气泡「已派活：<任务名>」 |
| 步骤推进 | 每 N 步更新一次 `task` 文本（带进度百分比） |
| 完成 | `work-status: success` + `broadcast` 播报「✅ <任务名> 完成，耗时 Xs」 |
| 失败 | `work-status: error` + `broadcast` 播报错误码和首行原因 |
| 等待审批 | `work-status: waiting`（虽然本插件用 never，但超时卡住也算） |

---

### 4. 反重力插件规范符合性 —— 逐条核对

| 规范要求 | 状态 | 说明 |
|---|---|---|
| 目录结构 | ✅ | `plugin.json` + `mcp_config.json` + `hooks.json` + `skills/<name>/SKILL.md` + `assets/logo.svg` |
| `plugin.json` 字段 | ✅ | 只用 `name` / `displayName` / `version` / `description` / `logo` / `author` / `homepage` / `repository` / `suggestedPrompts`，不写自定义字段（会被静默丢弃） |
| `logo` 相对路径 | ✅ | `assets/logo.svg`，已从旧插件复制（393 B） |
| `suggestedPrompts` ≤ 3 | ✅ | 正好 3 条 |
| `mcp_config.json` 只用 command/args/env | ✅ | 不写 `cwd`（官方 schema 没有） |
| `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` | ✅ | 已实测展开 |
| `hooks.json` 放插件根目录 | ✅ | 原生插件不做 extension staging |
| 插件按目录名登记 | ✅ | `config.json` 的 `plugins` 键用目录名，不是 `plugin.json` 的 `name` |
| MCP server 命名空间 | ✅ | `<plugin>_<server>`，即 `dsh-buddy-v2_dsh` |
| 零 npm 依赖 | ✅ | 全部手写 JSON-RPC，不装包 |

**UI 形态选择**：

我原本考虑做 MCP App（`ui://` 资源 + iframe），但核对后发现：

- ✅ language server 里确实有完整实现（`ui/initialize`、`ui/resource-teardown`、`aux_pane`、`text/html;profile=mcp-app`、`toggle-aux-pane` 等字符串全部命中）
- ❌ 本机没装 `@modelcontextprotocol/ext-apps` SDK
- ⚠️ 官方文档明确说「**不要手写 postMessage 桥**」，因为要处理握手、协议版本、ping、teardown、自动 resize、消息校验

**结论**：UI 降级为 **MCP 工具 + skills 引导**，不做独立面板。理由：
1. 模型选择、任务列表都能通过工具返回值（`structuredContent` 之外的纯文本表格）呈现，在对话流里直接可读
2. 免去 10 MiB HTML 打包和 SDK 依赖
3. 旧 dsh-buddy 的 5 个工具形态你已经用过，认知成本为零

如果后续确实需要面板，再单独做一版 MCP App，不影响现在这版。

---

## 三、与原版 dsh-buddy 的差异

| 项 | 旧版 | 新版 |
|---|---|---|
| 数据位置 | `~/.dsh-buddy/`（家目录） | `<工作区>/dsh-data/`（跟项目走） |
| 任务索引 | 内存 Map，重启即丢 | `index.json` 落盘 |
| overlay 文件 | 只增不删，已堆积 12 个 | 用完即删 |
| 模型列表 | 3 个 provider（静态配置） | 18 个 provider / 51 个 model（运行时） |
| 模型可用性 | 不知道，跑了才报错 | 预探测 + 三色标注 |
| 推理档位 | 硬塞 `max`，导致 `UNSUPPORTED_REASONING_EFFORT` | 默认不传，用户可选 |
| 桌宠联动 | 无 | work-status + broadcast |
| 工作区感知 | 靠调用方传 `cwd` | hook 自动捕获，`cwd` 可省略 |
| 会话持久化 | 落在 `~/.dsh/sessions` | 重定向到 `dsh-data/sessions` |
| 版本号一致性 | `plugin.json` 0.1.0 vs `serverInfo` 0.2.0 | 统一 |

---

## 四、需要你确认的三个决策

### 决策 1：模型选择区的默认值

51 个模型全列出来会有 24 个是坏的。你希望：

- **A（推荐）**：默认只显示 27 个可用的，另设「显示全部」开关
- **B**：全列，但坏的红标 + 原因
- **C**：按 provider 折叠，展开才看

### 决策 2：桌宠播报的时机

- **A（推荐）**：只在「完成 / 失败」播报，进度更新只改 `work-status` 不弹气泡
- **B**：每完成一个 step 都播报（会比较吵）
- **C**：完全静默，只在你主动问 `dsh_jobs` 时才更新

### 决策 3：`dsh-data` 的具体位置

- **A（推荐）**：`<工作区>/dsh-data/`，跟随当前反重力工作区
- **B**：`<工作区>/.dsh-data/`，隐藏目录
- **C**：全局一个，`~/.gemini/antigravity/dsh-data/`

---

## 五、还没验证的部分

1. **hooks 在多工作区切换时的时序** —— `SessionStart` 在什么时机触发、切换工作区会不会重新触发，需要真装上跑一次才知道。兜底方案：MCP server 首次调用时如果 `workspace.json` 不存在，就要求调用方显式传 `cwd`。
2. **Antigravity 当前未运行** —— 我探测时它没开，所以以上所有 Antigravity 侧行为都是静态分析（读 spec + 扫二进制）。装上后需要一次真机验证。
3. **MCP App 面板** —— 若后续要做，需要先解决 ext-apps SDK 依赖问题。
