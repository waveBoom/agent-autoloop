# 写插件

先看 [README 的内置插件目录](../README.md#插件体系四个方向都能自由替换)选择已有实现；需要扩展时，从下面三个可运行的最小模板开始，替换业务部分：

| 模板 | 已经演示了什么 | 你要替换什么 |
|---|---|---|
| [Agent 模板](../examples/plugins/hello-agent/agent.ts) | 用 `echo` 模拟执行，读取输出与会话编号 | 新 Agent 的启动命令和输出解析 |
| [通道模板](../examples/plugins/hello-channel/channel.ts) | 领卡片、写到文件、报告送达；通过命令行回答 | 目标平台的发送、更新和回答回调 |
| [事件插件模板](../examples/plugins/hello-source/source.ts) | 验证 HMAC-SHA256 签名，把模拟订单转换成事件 | 业务系统的验签方式和字段映射 |

事件插件、接单程序、通道和命令行共用同一套 HTTP + JSON 接口。只用 Shell 接协议，可以看 [接单脚本](../examples/worker.sh) 和 [通道脚本](../examples/channel.sh)：设置中台地址与密钥后运行，需要 `curl`、`jq`。它们适合演示短任务；长任务使用内置接单程序的心跳、停止和恢复能力。

一个插件就是一个目录，入口为 `agent.ts`、`channel.ts` 或 `source.ts`。只用 `node:` 模块和自己目录里的文件，类型在插件里声明；不要相对引用引擎源码。

用 `agent-autoloop add <git 地址>` 安装到 `~/.agent-autoloop/plugins/<仓库名>`，也接受本地 Git 仓库。它只克隆，不装依赖、不跑安装脚本、不自动更新。加载时会执行插件，安装目录的同名插件优先。

## 先跑起来

在引擎目录运行这条命令：它把三个例子分别装进临时中台，实际走完验签、派活、运行、通知和报告，退出后清理。

```bash
node --disable-warning=ExperimentalWarning --test --test-name-pattern='agent-autoloop add' tests/example-plugins.test.ts
```

## Agent 插件

第三方 Agent 的接口、可选能力、换绑与验收步骤见 [Agent 插件规约](agent-plugin-contract.md)。

从 [hello-agent/agent.ts](../examples/plugins/hello-agent/agent.ts) 开始。它用 `echo` 代替模型，克隆到别处也能运行。

| 导出对象的方法 | 作用 |
|---|---|
| `command(turn)` | 返回命令参数数组；参数不作为 shell 代码执行 |
| `read(stdout, code, stderr)` | 返回 `text`、`session`、`usage`、`sessionUsage`、`error`、`finished`、`started`；运行中 `code` 为 `null` |
| `link(session)` | 可选，会话链接；支持会话的插件可只重写错误回执 |
| `history(sessions)` | 可选，给新轮次交接用的用户和助手消息。缺省或返回空值时，使用 Hub 的事项资料 |
| `check()` | 可选，能用返回 `null`，否则返回下一步怎么做 |
| `planApproval` | 可选。插件已验证能约束审批前的只读权限和审批后的工作区权限时填 `true` |
| `presentation` | 可选。声明执行器名称与看板能力 |

`presentation` 的 `resume` 表示能按会话 ID 续接，`terminalCommand(session)` 返回供用户复制的命令，`sessionActivity(session)` 返回带角色、时间和正文的活动列表，`logDecoder()` 为一次读取创建解析器，将原生 stdout 行转成统一日志条目。`desktopHandoff` 表示桌面端能接手同一会话并交回，须同时实现 `link`。各能力独立，未实现的方法可省略，单个会话没有数据时可返回 `null`。看板点击未实现的能力时给出提示。日志没有结构化解析时显示保留的 stdout。

`turn` 包含 `prompt`、`session`、`resume`、`cwd`、`access`、`model`、`effort`、`command`、`contextFile`、`folder`。`contextFile` 是资料文件，受限 CLI 需要允许读取 `folder`。`read` 要能处理未写完的输出；CLI 真正完成后才返回 `text`。`read` 抛错或什么也不返回时，还在跑的接着跑，结束后这一轮算没跑成，留在原会话重派。

支持 `resume` 的插件，从 Agent 收下提示词起都要返回 `started: true`，包括运行中和出错之后。否则干到一半断了，也会被当成会话接不上，开新会话把业务重做一遍。

`usage` 是这次启动用掉的量。有的 CLI 只给整个会话累计到现在的数（Codex 的 Token、Claude Code 的费用），这几项放进 `sessionUsage`，同时要返回 `session`。接单程序启动前记下这个会话上次的累计值，结束后相减，和 `usage` 合起来上报；这些记录放在 `worker/usage/`，接单程序中途重启也不会多算。

没有记录的续接（换了电脑、升级前就有的会话、超过 90 天没用的会话）或累计值变小时，这几项这次不报，不猜；下一次续接恢复正常。其他程序在同一个会话里用掉的量分不出来，比如本人打开链接接着聊，会算进下一次续接。CLI 改成只报单次时，插件要把这几项改回 `usage`，不要靠数字大小去猜。

在规则里选择这个插件：

```json
{ "name": "Hello", "worker": "my-computer", "use": "hello-agent", "access": "read" }
```

只需要打印最后一条消息时，用内置 `command` 加参数数组即可，不必写插件。

Antigravity 使用 `"use": "antigravity"`，支持 `read`、`edit`、`full` 三档权限和 `"planApproval": true`。插件从 `agy` 的流式输出读取会话、回执和运行日志，按会话 ID 续接并支持查看本机 CLI 会话活动。`read` 保持只读沙箱并禁用斜杠命令；`edit` 和 `full` 放开技能与 MCP 执行。桌面接手和历史提取能力暂未声明。

Claude Code 使用 `"use": "claude"`，支持 `read`、`edit`、`full` 三档权限和 `"planApproval": true`。插件通过 `claude -p --output-format stream-json --verbose` 读取会话、回执和结构化运行日志，按会话 ID 续接并支持从本机 `~/.claude/projects/` 查看 CLI 会话活动。`read` 使用 `plan` 模式、`--permission-prompts none`、禁用斜杠命令以及显式禁用 `Edit`、`Write`、`NotebookEdit`、`Bash` 工具，且只挂载本轮资料目录；`edit` 和 `full` 附带获批工作区目录（`writableRoots`）。桌面接手和历史提取能力暂未声明。

Job 的 `rule` 可选包含 `repositories`，结构为 `{别名: {path, baseBranch}}`。Worker 会把它写入 `turn.prompt`，不改变 `turn.cwd` 或 `turn.access`；现有插件不需要新增方法或参数。它仅是可信规则声明，不自动授权访问仓库或创建工作区。省略时沿用旧行为，详见[协议](protocol.md#规则的仓库声明)。

### 浏览器接入

浏览器工具装在运行 Agent 的电脑上，由该 CLI 的工具配置或项目 Skill 提供。Codex 插件启动的是后台 [`codex exec`](https://developers.openai.com/codex/noninteractive/)；可以使用它已配置的 [MCP 工具](https://developers.openai.com/codex/mcp/)，不能只凭桌面应用能打开网页就认定后台也能访问同一浏览器。

Claude 委托 Codex 的完整规则、Skill 和参数调用脚本见[浏览器交接模板](../examples/recipes/browser-handoff/README.md)。入口命令、目标与允许操作由本人配置；网页助手返回证据和会话编号，主任务负责业务与回执。

已有专用浏览器入口时，在规则的 `prompt` 或 `skill` 写明实际命令、会话接续方式和允许的操作。只交网页步骤，返回看到的内容、操作结果和阻塞原因；主任务负责业务和中台回执。浏览器入口不是必装组件，中台不捆绑某台电脑的脚本，也不自动修改 CLI 的工具配置。

需要网页验收的任务，要用同一后台启动方式实际打开目标页面，核对内容并接续一次会话。缺少可用入口或需要本人恢复连接、登录、验证时，保留未验收项，用现有 `ask` 等待恢复；不要写“没跑成”触发重派，也不能把 HTTP 查询当作已经完成网页验收。

## 通道插件

从 [hello-channel/channel.ts](../examples/plugins/hello-channel/channel.ts) 开始。它把卡片写进文件，用命令行回答。

默认导出异步函数，参数是 `{ hub, options, log, signal }`；`options` 来自 `config.json`，不含中台密钥。

| 调用 | 作用 |
|---|---|
| `hub.nextCard(50)` | 长轮询领卡片，没卡片返回 `{ card: null }` |
| `hub.delivered(id, version, ref)` | 报告送达，保存外部消息编号 |
| `hub.failed(id, version, error)` | 报告发送失败 |
| `hub.answer(id, { choice, by, ref })` | 转交回答；核对回答人和原消息 |

`ref` 为空就发新消息，有值就更新原消息；不能更新时只报告。没报告的卡片一分钟后重派。`signal` 中止时退出；函数在此之前返回或抛错，都记日志并在 30 秒后重启，所以它要一直运行。插件和中台在同一个进程里：没接住的错误只记日志，不让中台退出。

在 `rules.json` 登记通道、用 `agent-autoloop key new channel cards` 取密钥，再把下面这项放进 `config.json` 的 `channels`，重启中台：

```json
{ "cards": { "use": "hello-channel", "key": "通道密钥", "file": "/tmp/cards.txt" } }
```

能收回调的通道要在规则里设置 `answerers`，没设时通道里谁都能回答，`doctor` 会提醒；只能发文字的通道设置 `links: true`，发送 `card.link`。拿到链接的人能回答这张卡片。

### Octo 通知

内置 `octo` 通道可以复用已绑定的 Codex Channel Bot 配置。先在 `rules.json` 的 `channels` 中登记 `"octo": { "name": "Octo" }`，并签发同名 Hub 通道密钥。然后在本机 `config.json` 的 `channels` 中配置：

```json
{
  "octo": {
    "use": "octo",
    "key": "Hub 通道密钥",
    "botConfig": "/绝对路径/机器人/config.json",
    "channelId": "目标群或子区 ID",
    "channelType": 5
  }
}
```

`channelType` 为 `2` 时发到群，为 `5` 时发到子区。Bot 配置文件须包含 `botToken` 和 HTTPS `apiUrl`；不需要启动 Codex Channel Gateway。Hub 会把要发给本人的卡片正文投递到配置的目的地，所以应选择允许接收这些内容的子区。

默认发送文字通知，审批用消息中的本机命令完成。直接从源码运行时，可设置 `answerCommand` 为 `node /绝对路径/bin/agent-autoloop.ts answer`。

要在 Octo 里审批开发方案，在本机通道配置里增加 `"approver": "本人 Octo UID"`，并在 `rules.json` 的同名通道中设置 `"planApprovals": true, "answerers": ["同一个 Octo UID"]`。重新启动 Hub 后，通道为新的开发方案发原生按钮卡，并用该 Bot 拉取点击。为这个 Bot 只保留一个卡片事件消费者。Hub 记录决定后，通道更新原生卡的状态并移除按钮和输入框。

Octo 原生卡的首屏显示事项、任务线、待决定的内容和简短选项。输入框旁的「发指令」接续原事项，方案和提测由各自的确认按钮提交。需要填写退回原因时，在同一个输入框填写后点「退回」。发卡轮次、触发事件、原 Issue 和备用回复命令放在「详情」。客户端无法打开卡片操作时，可用 `/回复卡 <Issue 编号>` 查待处理卡片和回复方式。

通道和中台共用一个 Node 进程，外部调用应异步等待。内置飞书通道的用户查询、发送和更新均异步调用 CLI，发送期间中台仍能接收事件和心跳。

## 事件插件

从 [hello-source/source.ts](../examples/plugins/hello-source/source.ts) 开始。它检查 `x-shop-signature` 中的 HMAC-SHA256，再把订单变成事件。

默认导出同步函数，参数为 `{ headers, body, secret }`。先验签，再解析原文；返回事件数组，无事返回 `[]`，拒绝请求就抛异常。事件插件只翻译，不发请求。

在 `rules.json` 登记来源：

```json
{ "shop": { "name": "商店", "adapter": "hello-source" } }
```

请求地址是 `/v1/in/shop`；秘密放在 `secrets.env` 的 `AGENT_AUTOLOOP_SECRET_SHOP`，不写进规则。事件必须有稳定的 `id` 和合法的 `type`，可带 `subject`、`summary`、`detail`、`link`，上限见[协议](protocol.md#来源把世界变成事件)。

来源能直接发标准 JSON 时不必写插件，用来源密钥调用 `POST /v1/events` 即可。

## access 实际能做什么

`access` 由插件翻译，不是中台提供的系统沙箱。以下是未额外放宽本机权限时的行为。

| 插件 | `read` | `edit` | `full` |
|---|---|---|---|
| Codex | `read-only`：能跑 shell，不能写文件，命令默认不能联网 | `workspace-write`：能跑 shell、写工作目录和临时目录，命令默认不能联网 | `danger-full-access`：能写文件、跑 shell、联网，无审批 |
| Claude Code | `plan`：能读文件和运行只读命令；其他命令取决于自动审批及本机规则 | `acceptEdits`：再允许目录内文件编辑和常见文件操作；任意 shell 或联网仍需放行 | `bypassPermissions`：跳过工具审批，没有额外系统隔离 |

Codex 的三个档位已用插件命令实跑；Claude Code 依据[官方权限说明](https://code.claude.com/docs/en/permission-modes)整理，没有调用模型实跑。Codex 的命令网络限制与托管搜索、MCP 不是同一个边界，详见[官方沙箱说明](https://learn.chatgpt.com/docs/agent-approvals-security)。用户的 CLI 配置可能改变上述能力；`read` 也不代表读不到本机密钥。

场景模板据此选权限：早报用 `edit` 写本地文件，issue 用 `edit` 改代码并让固定脚本联网取正文，告警用 `read` 看代码和事件附带的调用栈。反馈处理和飞书摘要用 `edit`，网站排查用 `read`；固定巡检与飞书读取脚本负责联网，摘要 Agent 只读完整快照。`command` 和固定脚本以本机账号运行，不受 `access` 约束。

## 一致性测试

在引擎目录运行协议的现有 HTTP 检查，全部使用临时数据和随机端口：

```bash
node --disable-warning=ExperimentalWarning --test tests/conformance.test.ts
```

检查其他中台实现时，用 `agent-autoloop conformance <测试地址> --config <测试凭据文件>`，文件格式见[协议](protocol.md#一致性和复现)。它会写事件和卡片，只对专用测试中台运行。

插件本身的完整接入测试见 [tests/example-plugins.test.ts](../tests/example-plugins.test.ts)。用其他语言写独立进程也可以，参考 [curl/jq 通道](../examples/channel.sh)和[接单程序](../examples/worker.sh)。
