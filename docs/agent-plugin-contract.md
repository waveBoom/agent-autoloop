# Agent 插件规约 v1

Agent 插件放在 `plugins/<use>/agent.ts`，默认导出符合 [Adapter](../worker/agents.ts) 的对象。已有安装目录优先。Hub 派发规则并记录轮次，Worker 管理进程、工作区与回执，看板按统一数据展示。接入新执行器时，在插件里实现 CLI 细节，再登记规则。Hub 和看板按接口和能力运行。

## 执行与结果

| 接口 | 要求 |
|---|---|
| `command(turn)` | 必需。返回 argv 数组。Worker 设置工作目录，传入提示、资料文件、访问权限、本轮可写路径以及可续接的 ID |
| `read(stdout, code, stderr)` | 必需。能处理不完整的输出。CLI 收到提示后报告 `started: true`，只有实际结束才报告 `finished: true`。成功的最终文字、失败原因和会话 ID 分别写入 `text`、`error`、`session` |
| `usage` / `sessionUsage` | 按 CLI 口径选用。前者为单次启动用量，后者为该会话累计用量。Worker 对累计值求差 |
| `check()` | 可选。返回可操作的安装或登录诊断，可用时返回空 |
| `planApproval` | 可选。验证审批前的只读边界和审批后的工作区写入边界后，插件才声明支持。规则的 Agent 配置也须声明支持。现有 Codex 配置保留兼容 |

最终文字沿用 Worker 的第一行结论和可选的 `agent-autoloop` 回执块。可以用 CLI 自己的结构化输出携带这段文字。Worker 校验回执，Hub 根据现有权限、规则和审批推进。

自测从人工阻塞续办时，资料可包含 `testCandidateRepositories`。插件仍使用 Worker 传入的访问权限。自测通过后由 Agent 提交 `selfTestPassed: true`，由 Worker 核实和推送需求分支，再由 Hub 发出提测卡。验收见[开发方案确认](protocol.md#开发方案确认)和[自测续办测试](../tests/plan-approval.test.ts)。

## 日志和会话能力

| 接口 | 输出和约定 |
|---|---|
| `presentation.name` | 看板显示的执行器名称 |
| `presentation.icon` | 可选。插件目录内官方 PNG 图标的文件 URL，最大 64 KiB。看板通过本机接口加载，省略时显示名称 |
| `presentation.logDecoder()` | 创建单次读取使用的解析器。逐行读取 stdout，返回统一的 `status`、`message`、`command`、`tool`、`file` 或 `error` 条目。文件变更可填入解析器收到的文件汇总。日志按轮次、尝试和启动次数定位 |
| `presentation.resume` | 声明支持精确的原会话续接。启动时使用 `turn.resume` 指定 ID，报告 CLI 实际选用的 ID。出现不同 ID 时 Worker 停止续接并保留原 ID |
| `history(ids)` | 给新会话使用的历史。建议返回 `{ id, status, messages: [{ role, text }] }[]`，其中角色为 `user` 或 `assistant`，状态为 `available`、`missing`、`incomplete` 或 `unreadable`。省略方法或返回空值时，使用 Hub 提供的任务上下文 |
| `presentation.sessionActivity(id)` | 给人在看板上查看的记录。返回 `{ entries, omitted }`，条目含 `kind`、`text`，可含 `at`、`source`。类型为 `user`、`assistant`、`command`、`tool`、`file`。已支持此方法但查不到会话时，返回 `null` |
| `presentation.terminalCommand(id)` | 返回可安全复制的终端续接命令。校验参数或做 shell 转义。无法访问该 ID 时返回 `null` |
| `link(id)` | 可选的可打开会话链接。链接本身只表示查看入口 |
| `presentation.desktopHandoff` | 桌面端能接手并交回同一个本地会话时才声明。接手需有会话链接，Hub 管理暂停与交回 |

可选能力省略即可。看板保留相关入口，点击时提示当前 Agent 不支持。会话查不到、运行日志已清理和能力缺省分别反馈。没有结构化日志解析时，可阅读 Worker 保留的原始 stdout。当前本机看板直接读取同安装的 Worker 文件和本机插件。

内置插件的图标来自各产品官方资源。Codex 使用本机 ChatGPT 应用自带的 Codex 图标，Antigravity 使用官方彩色标识，Claude Code 使用官方文档图标。 [Antigravity 品牌资源](https://antigravity.google/press) · [Claude Code 官方文档](https://code.claude.com/docs/en/overview)

`GET /v1/state` 的轮次 `agentUse` 和 `GET /v1/runs/:id/agent` 都按该轮绑定的规则版本返回插件标识。后一接口限本人权限。新产生的尝试还会在 Worker 目录记录实际执行器，读取旧日志时以对应尝试为准。

## 新增插件或把规则换到另一个 Agent

1. 安装并登录 CLI，验证所在 Worker 能定位可执行文件。用虚构任务确认回执、失败、取消和实际会话 ID 的行为。
2. 在 `rules.json` 的 `agents` 登记新的 Agent ID、`worker`、`use` 和经验证的 `access`。试点规则用 `to` 指向该 ID。先用独立规则或空闲任务验证。
3. 更换已有规则时，先处理活动轮次、App 交接、待审批方案和本地调试。新执行器用自己的会话。历史轮次仍按原插件展示，续办依据 Hub 的任务上下文。
4. 验收至少覆盖一次正常回执、一次错误或取消，再测试实现了的可选能力。特别验证精确续接失配和能力缺省时的看板提示。

Antigravity 试点 Agent 可在 `agents` 下这样登记，将 `worker` 替换为实际接单程序，试点规则的 `to` 填 `agy-reader`。

```json
"agy-reader": { "name": "Antigravity", "worker": "my-computer", "use": "antigravity", "access": "read" }
```

这项配置支持 `read`、`edit`、`full` 权限、开发方案审批、自定义技能与 MCP、实时日志、按 ID 续接和查看本机 CLI 会话活动。桌面交接暂时缺省。真机模式以 Worker 所用账号的 agy 登录为准。Claude Code（`"use": "claude"`）现已具备同等范围的核心与看板能力（`read`/`edit`/`full`、`planApproval`、实时结构化日志、按 ID 续接和查看本机 CLI 会话活动）。更多示例见 [插件说明](plugins.md)。

## 同步维护

修改 Hub、Worker 或看板中第三方 Agent 可见的契约时，在同一变更更新本规约及受影响插件的说明和验收用例。记录默认值、可缺省的能力、错误口径和旧插件的兼容行为。新增 Agent 的原生细节写在对应插件区域。
