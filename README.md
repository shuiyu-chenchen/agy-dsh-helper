# agy-dsh-helper v1.2.0

把活派给本机 **DeepSeek Harness（dsh）**，实时检测并刷新 DSH 是否在线，并完整收录插件的每一次调用，支持按时间查询与导出。面板「agy-dsh-helper」提供在线状态条（手动刷新 + 每 5 秒自动刷新）、用量看板、按时间查询的调用记录时间线、跨工作区任务详情与会话续接、快捷派活模板；模型页支持选择 DSH 内置模型。

本版适配 DeepSeek Harness 0.4.0-rc.1。实时模型目录仍从 DSH 自己的 `llm` 服务读取，因此 DSH 更新后的模型目录（如 pi-ai 1.11 的目录调整、WorkBuddy 新增模型及其推理档位）会直接反映到面板；派活前会按所选模型当前的推理档位元数据核对 `reasoningEffort`（不支持时回退到模型的 `defaultEffort`，没有任何推理元数据的模型会移除显式档位），旧版缓存会自动失效并重探。

## 安装（Windows）

需要本机已安装 Antigravity、Node.js（`node` 在 PATH 中）和 DeepSeek Harness 桌面版；DSH 的登录、模型配置与额度由使用者在本机自行配置，不包含在发行包中。

1. 从 [Releases](https://github.com/shuiyu-chenchen/agy-dsh-helper/releases/latest) 下载 `agy-dsh-helper-v1.2.0.zip`，并用发布页提供的 SHA-256 核对文件。
2. 将 ZIP 解压到本机 Antigravity 的插件目录，例如 `%USERPROFILE%\.gemini\config\plugins\agy-dsh-helper`。解压后的根目录应直接包含 `plugin.json`；已有安装请先备份插件目录，不要删除插件数据目录。
3. 重启或重新加载 Antigravity，在侧栏打开 **agy-dsh-helper** 面板，确认在线状态与五个页签可用。

当前版本的验证环境为 Windows。

## 原理

```
Antigravity
  ├─ 侧栏面板  ──HTTP──> sidecars/dsh_panel/main.mjs ──┐
  │   （用户点击）                                      │
  │                                                     ├──> server/dsh-core.mjs ──spawn──> dsh --profile headless --patch … --json -
  └─ 对话  ──MCP(stdio)──> server/dsh-mcp.mjs ──────────┘        │
                                                                 ├── 读 hooks 写下的 workspace.json & known-workspaces.json
                                                                 ├── 每一次调用追加写入 plugin_data/agy-dsh-helper/invocations.jsonl
                                                                 ├── 数据落 <工作区>/dsh-data/
                                                                 └── HTTP ──> dsh-pet /work-status /broadcast（旧联动，可选）

hooks.json: SessionStart / PreInvocation ──> 捕获当前工作区并登记到已知工作区
```

MCP server 和面板是**两个独立进程**，通过原子写与追加式 JSONL 共享状态：

- `plugin_data/agy-dsh-helper/invocations.jsonl` —— **追加式全量调用账本**（每次 MCP 调用与面板操作均带毫秒时间戳、解析后的工作区、参数摘要、耗时、结果/错误及关联任务）
- `plugin_data/agy-dsh-helper/usage-history.json` —— 跨工作区任务汇总索引
- `plugin_data/agy-dsh-helper/known-workspaces.json` —— 已知工作区清单（支持只读同步历史任务）
- `plugin_data/agy-dsh-helper/selection.json` —— 面板当前选定的模型
- `<工作区>/dsh-data/index.json` —— 工作区任务索引（含 `pid`、任务说明与工具调用记录）

## 在线状态与刷新

- 面板头部徽标（`#badge-dsh`）与状态条（`#dsh-bar`）显示 **DSH 在线 / DSH 离线 / 正在检测**，并给出端口、响应耗时与最近更新时间。
- 右侧 **刷新按钮**（`#dsh-refresh`）或点击徽标：立即执行一次真实探测（`POST /api/refresh`）。
- **实时刷新开关**（`#dsh-auto`，默认开启）：每 5 秒自动重新探测；页面不可见时暂停，回到页面立即补测一次。
- 探测顺序：`AGY_DSH_HELPER_WEB_URL` / `DSH_WEB_URL` 显式地址 → 上次可用地址（30 秒内缓存）→ 仅扫描 `DeepSeek Harness.exe` 进程占用的本机监听端口 → 默认 `127.0.0.1:57595`。
- 判定签名：DSH 的登录页 `Connect to this Host`、或 DSH Web 首页（含 `DeepSeek Harness` 标题 / `pairing/client.js`）。其它占用端口的服务返回的 JSON 401、404 不会被误判为在线；探测不读取、不返回任何 Cookie 或令牌。

## 面板（五个页签）

面板是 **Antigravity sidecar**，从左侧栏、「+」菜单或聊天链接 `[agy-dsh-helper](sidecar://agy-dsh-helper/dsh_panel/)` 打开：

1. **看板**：全局 / 当前工作区维度切换，支持 `今日 / 昨日 / 7天 / 30天 / 全部 / 自选日期`；单日自动切为 **24 小时分布**，多日显示按日趋势；点击图表柱条、模型排行或工作区分布均可直接钻取对应「记录」。
2. **记录（按时间查询）**：全量时间线展示每一次 MCP 与面板调用，支持快捷时段 + 精确到分钟的自定义时间段查询、24 小时活跃分布条、来源/动作/状态/排序/关键字组合筛选、展开式详情检视、一键跳任务详情/再次派发、CSV/JSON 导出及只读扫描导入历史工作区。
3. **任务**：支持当前工作区与全部工作区切换、状态与关键字筛选；点击任务进入独立详情子视图（含原始任务说明、从 `.jsonl` 日志还原的工具调用轨迹、一键复制、**续接会话**、再次派发与二次确认中止）。
4. **派活**：内置四段式快捷模板（只读调研/代码审查/编写单测/定向修复）、权限分段开关、续接会话提示横幅、已知工作区自动补全与 `Ctrl+Enter` 快捷派发。
5. **模型**：支持选择 DSH 内置模型。

## 五个 MCP 工具

| 工具 | 作用 |
|---|---|
| `dsh_run` | 派活。`task` 必填，`cwd` / `sessionId` / `permissionMode` / `addDirs` / `waitSec` / `timeoutSec` / `label` 可选 |
| `dsh_job` | 查单个任务详情 / 等待跑完 |
| `dsh_jobs` | 列任务列表，支持 `onlyRunning` / `state` / `range` / `from` / `to` / `allWorkspaces` / `q` / `limit` 筛选 |
| `dsh_cancel` | 中止运行中的任务，杀掉整个进程树 |
| `dsh_history` | 按时间范围（`preset` / `from` / `to`）、来源（`mcp` / `panel`）、动作、状态、工作区与关键字查询插件的每一次调用记录 |

> 模型选择仍为严格的用户侧面板操作，MCP 侧不暴露选模型工具。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。Copyright (c) 2026 CHEN。

随包分发的第三方组件 `js-yaml` 保留其自己的 [MIT 许可证](server/vendor/js-yaml.LICENSE)。
