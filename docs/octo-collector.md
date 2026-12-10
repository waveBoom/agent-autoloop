# 独立 Octo Loop 采集器

采集器用已有 octo-cli profile 只读查询 Octo Loop，将 Issue 创建和新增评论送入本机 Hub 的 `POST /v1/events`。Hub 默认监听 `127.0.0.1:3350`。采集器是独立命令，Hub 或 Worker 不负责启动它。

从 [示例配置](../examples/octo-collector.json) 准备私有配置。填入 profile、工作区的确切名称、指派人的确切姓名、本机 Hub 地址、规则文件及独立状态文件的绝对路径。状态文件的父目录须已存在。采集器只在本机回环地址提交事件。

Hub 使用与采集器相同的规则文件。Octo Issue 共用来源 `octo-issue`，只需在 Hub 创建一把来源密钥，传给 `AUTOLOOP_OCTO_ISSUE_KEY`。配置只记变量名。Octo 凭据由 octo-cli profile 管理。保管好状态文件，同一个状态文件只运行一个采集实例。

每条项目规则使用自己的事件类型对，例如 ADM 的 `task.adm.created` 和 `task.adm.comment`，TVM 的 `task.tvm.created` 和 `task.tvm.comment`。规则的 `resumeOn` 指向对应评论类型。采集器按所选规则的创建类型确定这对事件，提交前检查两类事件是否分别只命中该规则。

```bash
node cli/collect-octo.ts --config /absolute/path/to/octo-collector.json --dry-run
node cli/collect-octo.ts --config /absolute/path/to/octo-collector.json --baseline
node cli/collect-octo.ts --config /absolute/path/to/octo-collector.json
node cli/collect-octo.ts --config /absolute/path/to/octo-collector.json --watch
node cli/collect-octo.ts --config /absolute/path/to/octo-collector.json --trigger
```

`--dry-run` 只查询与预演。`--baseline` 只建立一次本机基线，有旧状态时拒绝覆盖，可以在 Hub 启动前执行。首次正式运行若还没有基线，也只建立基线。基线快照中的 Issue，以及创建时间不晚于基线的 Issue，都视为历史任务。之后只接收基线后新建的合格 Issue 和这些 Issue 的新评论。已有状态时，预演返回本轮新增计数和需要选择归属的 Issue ID。正常单次执行只跑一轮，`--watch` 按配置间隔轮询。

自动采集默认每轮结束后等 600 秒。运行 `--watch` 时，另一个终端可以用 `--trigger` 提交一次立即采集请求。等待中的采集器每秒检查一次本机信号，正在查询的采集器在该轮结束后补采一轮。触发命令只写本机信号，不启动第二个采集器。未运行 `--watch` 时，可直接执行不带选项的单次采集。

手动指定 Issue 可运行 `node cli/collect-octo.ts --config <配置文件> --trigger --issue ADM-253`。也支持 UUID 或路径末尾、查询参数含唯一编号的 HTTP(S) 链接。手动采集保留工作区、指派人、状态及规则校验。首次入队可跳过历史基线提交创建事件。已入队的 Issue 使用自动匹配时，手动采集会检查基线后尚未提交的评论。用 `--rule <规则名或别名>` 可以补派创建事件到新规则，原规则的任务及事件编号保留。加 `--dry-run` 只预演。请用独立状态文件做联调，避免与使用同一状态文件的 `--watch` 同时运行。

查询服务端按工作区、Octo UID 和状态允许列表过滤，并按返回的分页信息读取。只接收 `backlog`、`todo`、`in_progress`、`in_review`。每轮重新检查当前符合条件的任务，离开范围的任务暂停采集。已有归属且仍符合条件的任务读取评论分页。当前未以父 Issue 的更新时间作为评论采集信号。

首次自动归属时，`svc/<项目>` 标签和正文的「项目」「所属项目」「归属项目」或「涉及项目」字段按规则名或别名精确匹配。正文字段支持 Markdown 列表、加粗和反引号。正文明确归属时，已识别的服务标签须覆盖正文项目。只有标签时，所有服务标签均须成功匹配。缺少这两项声明时，先匹配标题中的完整项目别名，再检查正文是否明确要求「修改某项目」等操作。正文兜底只接受唯一已配置项目。真正无法匹配或信息冲突时，采集器暂缓提交事件，通过需求通知通道请原需求方补充，下轮重新核对。已有归属继续沿用登记规则。负责人仍可显式指定规则。

首次匹配优先使用采集配置中的显式归属，其次读取正文的项目声明，最后按标题和正文关键词匹配。新 Issue 命中多条规则时，每条规则各提交一个创建事件，共用原 Issue 的 subject，事件编号按规则区分。首次发送前保存归属，各项目单独记录回执和评论去重状态。后续评论发给已保存的各条执行线。没有匹配、缺来源密钥，或单条事件无法唯一命中目标规则时，采集结果会列为待核对。

正常运行需先初始化并启动 Hub。本命令不创建 Octo 任务、发表评论或改变任务状态。任务描述和评论以标准事件资料传入 Hub，并受现有字段长度限制。采集器日志只输出计数、待处理任务 ID 与原因。

采集器保留 Octo 返回的 `url` 或 `web_url` 作为事件的 `link`。如果接口未提供网页地址，可在本机配置填写经过核实的 `taskUrlTemplate`，支持 `{taskId}`、`{identifier}`、`{workspaceId}` 和 `{workspaceSlug}`。模板必须含 `{taskId}` 或 `{identifier}`。缺少原链接或必要字段时，事件仍可采集，客户端可显示来源名。

已在 Octo 客户端验收的网页模板为 `https://im.example.invalid/fleet/{workspaceSlug}/issues/{identifier}`。例如某工作区的 slug 为 `example-ws`，编号 `DEMO-246` 打开 [DEMO-246 原单](https://im.example.invalid/fleet/example-ws/issues/DEMO-246)。slug 和短编号取自 Octo 的工作区及 Issue 数据，不从工作区名称或 UUID 猜测。

统一 CLI 可用 `agent-autoloop octo collect --issue ADM-246`，也支持 `--watch`、`--trigger`、`--dry-run` 和 `--config`。默认读取 Hub 目录的 `octo-collector.json` 和可选的 `octo-collector.env`，可通过 `AGENT_AUTOLOOP_OCTO_COLLECTOR_CONFIG` 或参数指定隔离配置。Bot 的业务命令由 Gateway 转给同一 CLI 的内部入口 `octo request`，身份来自 Gateway 收到的消息。

无法确定任何项目时，该 Issue 本轮不入 Hub，也不会启动 Agent。采集器优先以建单记录识别需求方，否则使用 Octo 返回的创建人身份，并在发送前核对工作区和通知群成员。补资料卡说明请在原 Issue 正文填写「项目：规则别名」、目标或现象、范围和期望结果。下一轮采集重新判断。每个 Issue 的补资料提醒只发一次。无法核实接收人时，采集结果留下失败编号供负责人核对。

## 从聊天提交 Issue

目标工作区成员可以在机器人能收到命令的会话使用 `/提需求` 和 `/确认提需求`。把选定消息的文字粘贴到 `@issue-dispatcher /提需求` 后。机器人整理草稿，原提交人在原会话执行草稿中的确认命令才创建 Issue。第一版记录提交命令的 Octo 消息编号作为出处。接口给出网页链接时返回链接，否则返回 Issue 编号。

机器人可以回答 Hub 流程问题，也可以通过受控工具操作 Issue 和 Hub。自然语言对话走 Octo Channel 的原生 Codex 会话、回复和持久化流程，Codex 主动调用项目规则、Hub 记录、代码和业务工具。会话里的通用 Shell 和插件关闭。业务入口按现有权限验证，系统会保存必要的业务状态和去重记录。

第一行发送 `@issue-dispatcher /提需求 指派给 姓名或UID`，第二行起填写需求正文，可单列「项目：规则别名」，多个项目用顿号分隔。CLI 先校验项目归属，并按工作区成员名单核对指派人。重名时请提供 UID。草稿整理发现资料不足时只返回具体问题，不生成确认码。原提交人在原会话确认后，使用草稿里保存的指派人建单。草稿、需求方、指派人和 Issue 关联保存在本机 `intake.sqlite`。建单超时或回执不明时保留待核对状态，可用 Issue 描述中的提交编号人工核对。

发送 `@issue-dispatcher /补充内容 ADM-268 补充说明`，机器人在核实发送者和 Issue 都属于目标工作区后，把内容追加成一条评论。支持多行，同一条聊天消息重复投递时只提交一次。评论按原有采集流程进入 Hub。

在群里 @ 机器人后，可以用自己的话提需求、补充评论或查进度。提需求时说明指派给谁，补充评论或查进度时带上 Issue 编号。常见说法直接处理，其余消息由机器人配置的 Codex 登录识别意图。自然语言请求明确且信息齐全时，机器人直接创建 Issue、追加评论或回复进度。已有草稿仍可用原来的确认方式提交。

Octo Channel 按频道和发话人存储并续接同一个 Codex 会话。迁移时首次启动可带入本机已有的对话记录。追问可以沿用前文的项目、Issue 和工具结果。建单、追加评论和采集根据当前消息识别并校验权限。向机器人发送 `/new` 或 `/reset` 可开始一段新的对话。

指定审批人可以在配置的审批群或子区 @ 机器人，发送 `/采集 ADM-269` 或「请采集 ADM-269」。机器人通过本机 Hub 看板的采集入口处理单条 Issue。

配置的建单和需求沟通会话中，工作区成员可以问 Issue 的需求内容、项目业务逻辑或任务实现。需求问答先核对本 Hub 的受理记录，再依据已采集的正文和评论解读。没有受理记录时，机器人明确告知并拒绝解读。查任务实现时，可以使用 Issue 编号或看板上的 T-编号，Bot 在对应任务的 worktree 启动 Codex CLI。Codex 可以按需对照原项目。查业务逻辑时，Codex CLI 直接通过原项目目录的 Git 数据读取配置的基线分支提交。优先读取本地已有的 origin 跟踪引用，否则使用本地基线分支。原项目当前分支及未提交改动不影响结果。代码查询全程只读，工具无法联网或请求提权。建单、评论和采集走各自的 Bot 命令。

普通业务逻辑查询没有写项目名时，机器人用业务关键词在规则登记的仓库中定位实现。无法定位或多个候选仓库无法区分时，会直接请对方补充项目名或 Issue 编号。问到代码作者或时间时，会补查命中代码行的 Git 提交历史。

同一 Issue 可以同时查多个项目。追问需求代码，或补充要查的项目名，仍沿用该 Issue 的范围。优先读取各项目的任务 worktree，工作区不可用时读取已登记的需求分支。两者都无法核实的项目会单独说明。

Gateway 的本机接线位于已安装插件的 `index`、`agent-bridge` 和 `app-server-events` 源文件及其编译产物。自然语言对话通过 App Server 的动态工具调用 Hub 侧业务处理。显式斜杠命令仍由命令处理器执行。升级插件后需要复核接线。首次上线要为该机器人的独立 Codex 目录登录，并验证一次从草稿到 Issue 再到 Hub 的真实链路。

交付卡经负责人处理后，`agent-autoloop octo deliver <交付卡号>` 推送短分支、核验远程提交，并在同一次 Hub 更新中关闭交付卡和标记「分支已交付 · 待人工测试」。重复采集同一评论不会改变状态。

获批的编码轮次结束后，Worker 核验远端配置的测试分支是否包含任务提交。核验通过后，Hub 将业务阶段记为「测试分支已推送: 分支名」。需要通知需求方时，可在看板填写 HTTPS 测试环境地址并发送。

- `agent-autoloop octo notify ADM-256 test` 发送提测通知，`agent-autoloop octo notify ADM-256 release` 发送需求上线通知，`agent-autoloop octo notify ADM-256 conclusion [结论摘要]` 发送排查/确认结论通知。通知发往已配置的需求沟通子区并提醒原需求方。提测通知可附项目测试配置里的地址。通知按最新已采集评论划分轮次去重。
- `agent-autoloop octo complete ADM-256 [结案原因]` 使用与看板「手动结案」相同的接口。结案后停止派发后续评论，若还有未结束的轮次则拒绝结案。
- 在审批子区原生 @ 机器人后，负责人可用 `/通知 ADM-256 提测`、`/通知 ADM-256 需求上线` 或 `/完成 ADM-256 [结案原因]`。上线通知和手动结案分别执行。

在 Octo 群或子区，只要能原生 @ 到机器人，就可以发送 `/查进度 Issue编号` 查询本工作区已采集的 Issue，支持 UUID 和短编号。私聊仍核对工作区成员身份和原提交人。需求沟通群和指定子区也可以点入队卡的「查进度」。卡底附 `/help` 用法。按钮由同一机器人的 Autoloop 卡片事件监听处理，部署时需启用该机器人的原生审批监听。

`/我的需求` 显示自己最近提交的 10 条 Issue、提交时的指派人和 Hub 状态。采集器只跟踪当前指派给配置负责人的 Issue。「查进度」按钮和 `/查进度` 展示受理时间、当前阶段和可用的 Issue 链接。多项目 Issue 会逐项目显示当前状态和最新进展。`/查时间线` 保留排查用的采集、评论、回复和执行轮次记录。卡片均不展示内部日志、评论原文或审批备注。`/流程帮助` 或 `/help` 显示业务命令。群和子区的消息接收沿用 Octo 的 Bot 成员和 @ 机制。

采集配置可填写 `requesterBotDir`，指向 `issue-dispatcher` 的本机配置目录。该目录下的 `intake.json` 用 `requesterChannelId` 指定需求通知子区，本机使用「monitor产研龙虾群 → monitor-需求沟通」。Hub 确认各创建事件的规则归属后，采集器在该子区 @ 建单人，发出「已入队」通知，附 Issue 编号、可用链接和 `@issue-dispatcher /查进度 Issue编号` 的用法。时间线按实际领取记录显示「运行中」，并带可用的原单入口。结果通知单列下一步，说明是否需要操作。每个 Issue 通知一次，发送前核对建单记录、工作区和通知群成员身份。通知失败单独报告，评论仍可采集。查进度需要 Gateway 在线。

原生方案卡在采集事件有 Issue 链接时显示「查看 Issue」。确认或退回后，卡片仍保留该入口。

负责人可以在 Hub 所在机器触发通知。使用建单返回的 Issue UUID，选择 `materials`（补材料）、`review`（可验收）或 `delivered`（有交付结论）。默认预览，添加 `--send` 后投递到同一通知子区并 @ 建单人。发送前须已有面向需求方的 Issue 结论。一个 Issue 的同一节点最多投递一次，回执不明时先人工核对。

```bash
node cli/notify-octo-requester.ts --bot-dir /绝对路径/issue-dispatcher ISSUE-UUID review
```
