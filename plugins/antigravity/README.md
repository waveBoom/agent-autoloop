# Antigravity CLI 插件

在 `rules.json` 的 `agents` 中登记 `"use": "antigravity"`，可配置 `access` 为 `read`、`edit` 或 `full`，并声明 `"planApproval": true` 以配合开发方案审批规则。Worker 使用其登录账号的 `agy`。在 Worker 所在机器上先核实安装和登录。[Agent 插件规约](../../docs/agent-plugin-contract.md) · [Google 登录说明](https://antigravity.google/docs/cli/install/)

插件按轮次调用 headless CLI，解析 `stream-json` 和 `--json-schema` 的最终结果。按 ID 续接使用 `--conversation`。收到其他会话 ID 时 Worker 停止续接，保留原会话。看板支持实时日志、原始 stdout 和复制终端命令。CLI 的工具权限拒绝和终端诊断写入失败结果。[Google Headless 文档](https://antigravity.google/docs/cli/headless/)

「查看会话记录」按会话 ID 读取 Antigravity CLI 的本机 `transcript.jsonl`。同一会话的用户输入、最终回复和工具名称按原顺序显示，模型内部推理和原始工具结果不展示。[Google 会话文件路径](https://antigravity.google/docs/hooks)

`read` 轮次使用沙箱与只读设置，禁用斜杠命令并拒绝文件写入、任意终端命令、MCP 和网页工具，仅允许读取本轮资料文件；`edit` 轮次使用 `--mode accept-edits` 并附带本轮资料目录与获批工作区；`full` 轮次使用 `--dangerously-skip-permissions` 与 `--mode auto`，允许自定义技能、MCP、命令执行与完整读写。给新会话的历史提取、桌面打开和 App 接手保持缺省。Google 提供 App 会话导入 CLI 及 Remote Control。要支持本地 headless 原会话与桌面 App 交接，需要另行验证整个交回流程。[Google 权限说明](https://antigravity.google/docs/permissions?tab=cli) · [会话续接](https://antigravity.google/docs/cli/commands/resume/) · [Remote Control](https://antigravity.google/docs/remote-control/)
