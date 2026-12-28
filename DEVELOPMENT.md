# 开发与仓库说明

本仓库是 **agy-dsh-helper v1.2.0** 的源码仓库。源码以归档包为基线，保留原有功能；在基线之外新增了仓库说明、Git 配置与 MIT 许可证，清理了源码和文档中的本机路径（包括移除硬编码的旧 DSH 安装位置，继续使用通用自动发现与环境变量覆盖）。[README.md](README.md) 已按当前版本精简，只介绍 v1.2.0。它当前是 Antigravity 插件，不是 DSH profile 插件。功能与使用说明见 [README.md](README.md)，安装和配置细节以各清单为准。

当前版本 v1.2.0 适配 DeepSeek Harness 0.4.0-rc.1：沿用 Electron Node 启动 ASAR 内 CLI、实时 `llm` 目录探针与按模型元数据核对推理档位的做法；0.4.0-rc.1 的 headless 参数（`--profile`/`--patch`/`--json`/`--session-id`/`--permission-mode`/`--approval-policy`/`--add-dir`）、ASAR 运行时布局与 `session.v4` 会话存储保持不变，0.4.0 的 auxiliary-model 设置与 pi-ai 1.11 模型目录变化不影响本插件；目录缓存记录版本号，旧版本写的缓存会被丢弃并重新探测。版本声明位于 `plugin.json`、`sidecars/dsh_panel/package.json`、`server/dsh-core.mjs` 的 `VERSION` 与前端品牌版本，发布前必须保持一致。

## 来源与可追溯性

- 基线来源：工作区归档中的 `agy-dsh-helper-v3.5.2.zip`，含 23 个文件。归档保持原位，不随仓库分发。
- 归档 SHA-256：`3a4598ab62d35b6dc8289bef85122361bb12d8ff6a4587a96a71e6697e38c3e2`。
- 本仓库是独立新建的本地 Git 历史，首个提交直接基于归档解包结果，不包含更早版本提交记录。旧版本归档与尚未导入本仓库的 `dev-artifacts`、`runtime-data` 位于工作区归档目录；README/FEASIBILITY 对这些目录的引用不代表它们已纳入本仓库。
- 归档包及其校验清单、已安装插件、用户配置与运行数据保持原位。项目整体采用 [MIT 许可证](LICENSE)（Copyright (c) 2026 CHEN）；随包分发的第三方组件保留各自的许可证。

## 目录

| 路径 | 用途 |
|---|---|
| `plugin.json`、`mcp_config.json`、`hooks.json` | 插件元数据、MCP 启动配置和捕获工作区的 Hook |
| `server/dsh-mcp.mjs` | MCP stdio 入口 |
| `server/dsh-core.mjs`、`server/models.json` | 调度、账本、看板、模型目录等核心逻辑及随包数据 |
| `server/catalog-probe.mjs` | 短生命周期 DSH 实时模型目录探针 |
| `server/dsh-overlay.yml` | 额外的可选 DSH overlay 空白基线，不要删除 |
| `sidecars/dsh_panel/` | Antigravity 侧栏的后端入口与静态前端 |
| `hooks/capture-workspace.mjs` | 采集当前工作区，供插件记录与任务数据落盘使用 |
| `skills/agy-dsh-helper/SKILL.md` | 随插件附带的技能说明 |
| `server/vendor/` | 随包分发的 js-yaml 4.3.3、原始包元数据与 [MIT 许可证](server/vendor/js-yaml.LICENSE) |
| `FEASIBILITY.md` | 历史可行性记录，保留原始结论；其中被 v3 推翻的结论见文件开头，本机路径示例已替换为通用占位 |
| `LICENSE` | 项目整体的 MIT 许可证 |

## 本地检查

源码是独立 ESM 文件，仓库不需要构建步骤，也没有需要先执行的依赖安装命令。本机 Node 检查方式（只做语法校验，不加载 `sidecar_sdk`、不启动插件、不触发派活）：

```powershell
# 在仓库根目录执行
$files = @(
  Get-ChildItem -LiteralPath . -Recurse -File -Filter *.mjs
  Get-ChildItem -LiteralPath . -Recurse -File -Filter *.js
)
foreach ($file in $files) {
  node --check $file.FullName
  if ($LASTEXITCODE -ne 0) { throw "Syntax check failed: $($file.FullName)" }
}
```

`sidecars/dsh_panel/main.mjs` 的裸导入 `sidecar_sdk` 由 Antigravity 宿主在运行面板时注入；真实面板验证仍需宿主及其注入环境。实际派活依赖本机安装的 DSH；本次建仓只做离线检查，没有运行真实任务或面板验证。

## 运行数据与提交约定

- 不要提交真实调用记录、任务产物、会话日志、模型选择、缓存、令牌、`.env` 或个人凭据。对应名称已写入 `.gitignore`；不要用 `git add -f` 绕过。
- 默认运行数据位于插件数据目录的 `invocations.jsonl`、`usage-history.json`、`known-workspaces.json`、`selection.json`、`catalog-cache.json`、`workspace.json` 等文件；任务、日志及产物可落在工作区的 `dsh-data/`。它们会随使用产生并可能含任务内容，不是分发包的一部分。
- `.gitattributes` 固定上游文本使用 LF，避免 Windows 的 `core.autocrlf` 引起无意义差异。不要批量重格式化上游文件。
- `main` 分支跟踪 `origin/main`，后续改动建议在明确范围后独立提交。
