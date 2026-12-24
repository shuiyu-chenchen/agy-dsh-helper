---
name: agy-dsh-helper
description: 和本机 DeepSeek Harness（dsh）协作干活——把边界清晰、能独立完成的子任务派给 DSH 后台并行执行，再验收它的结果，并支持按时间查询插件的全部历史调用记录。用户说「让 DSH 干活」「叫 dsh 一起做」「交给 DSH」「派给 DSH」「用 DSH 跑一下」「让 dsh 看看这个仓库」「查一下 DSH 调用记录」，或任务能拆出互不冲突的独立子任务时使用。
---

# agy-dsh-helper

把活派给本机 **DeepSeek Harness（dsh）**，并将插件的每一次调用完整收录，支持按时间随时查询。

## 什么时候用

- 任务边界清晰、能独立完成，不需要来回确认
- 想并行加速：几个互不相干的小活同时派出去
- 想要第二意见：同一个问题让另一个模型独立做一遍
- 想按时间回顾或统计自己调用过哪些 DSH 任务与工具

## 什么时候不用

- 需要反复确认、边做边改的活
- 会和你正在改的文件撞车
- 一句话就能干完的小事

## 派活的写法

`task` 必须**自包含**——DSH 看不到你的对话上下文。四段式最稳：

```
目标：<要达成什么>
范围：<改哪些文件/目录，明确禁止碰哪些>
约束：<技术栈、依赖、风格、不要做什么>
交付：<产出什么，怎么验证>
```

## 基本流程

1. `dsh_run` —— 派活。不传 `cwd` 就用当前工作区
2. `dsh_job` —— 跟进进度（`waitSec` 内没跑完就先返回，任务不会断）
3. 验收 —— 看最终回复 + 工具调用轨迹 + `dsh-data/artifacts/`
4. 返工 —— 把 `sessionId` 一起传回去，DSH 接着上次的上下文改
5. 回溯 —— 用 `dsh_history` 按精确日期/时间段查全部调用记录，用 `dsh_jobs` 筛选任务列表

`dsh_cancel` 中止运行中的任务。

## 模型：用户自己点，你不要碰

用哪个模型**由用户在右侧「agy-dsh-helper」面板里点选**，你这里**没有**列模型或选模型的工具。

- 面板是侧栏面板，用户自己点开，不需要你调任何工具。
- 用户没选过时，任务用 DSH 桌面版的默认模型。
- 用户问「有哪些模型」「换个便宜的」「现在用的是什么」——直接告诉他在面板里看，不要假装你能查。
- `dsh_run` 不接受 `model` 参数，单次覆盖不了。

## 权限三档

| 模式 | 能做什么 | 用在哪 |
|---|---|---|
| `read-only` | 只读。调研、审查、查问题 | 摸清仓库结构、看别人代码 |
| `workspace-write` | 能改工作区内的文件（默认） | 写代码、写测试、改文档 |
| `danger-full-access` | 无限制 | 装依赖、动系统配置 |

## 数据落在哪

每次派活都会在当前工作区建 `dsh-data/`，同时全局调用账本落在 `plugin_data/agy-dsh-helper/`：

```
<工作区>/dsh-data/
  jobs/        每个任务的完整事件流（jsonl，可回放工具轨迹）
  sessions/    DSH 会话记录
  overlays/    运行时 patch（用完自动删）
  artifacts/   DSH 产出的文件
  index.json   任务索引（重启不丢）

plugin_data/agy-dsh-helper/
  invocations.jsonl      全量追加式调用账本（每一次 MCP / 面板调用，按时间可查）
  usage-history.json     跨工作区任务汇总索引
  known-workspaces.json  已知工作区清单
  selection.json         面板选定的模型
  workspace.json         hook 捕获的当前工作区
```

## 桌宠

派活后 dsh-pet 会显示进度；**只有完成或失败才弹气泡**，中间步骤只更新状态不打扰。

## 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| `拿不到当前工作区` | hook 没跑过 | 随便发条消息触发 SessionStart，或显式传 `cwd` |
| 模型跑不通（认证 / 额度） | 该 provider 没登录或额度用尽 | 让用户在 DSH 桌面版的模型插件面板登录/换额度，然后在 agy-dsh-helper 面板重新点选 |
| `UNSUPPORTED_REASONING_EFFORT` | 模型不支持这个推理档位 | v1.1.0 只列用户在 DSH 对话里实际可选的模型（含 DSH 内置 DeepSeek Account）并按其实时元数据规范化；若仍出现，说明缓存过期或模型未在目录中，请在面板「模型」页点刷新后重派 |
| `找不到可用的 DSH 运行时` | 未发现已安装的 DeepSeek Harness 桌面版，或 `AGY_DSH_HELPER_BIN` 指向了无效位置 | v3.4 默认自动发现当前安装（含 app.asar 内的 CLI）；一般留空 `AGY_DSH_HELPER_BIN` 即可。仅在多套安装并存时手动指定 |
| 派活失败且 stderr 提示插件 `failed to import` / `did not activate` | 桌面版模型插件缺少运行依赖或版本不匹配 | v3.4 会生成独立托管 profile `headless-agy-dsh-helper` 并声明桌面版启用的模型 bundle；先确认该桌面插件本身能在 DSH 桌面版正常加载 |
| 卡住不动 | 模型或网络问题 | `dsh_cancel` 后重派 |
