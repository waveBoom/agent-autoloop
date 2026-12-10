// Prevent a different sender, a replay or a lost create response from creating a second Issue.
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { intake } from "../plugins/octo/intake.ts";
import { handleGatewayIntake } from "../plugins/octo/intake-gateway.ts";
import {
  classifyIssueMessage,
  interpretIssueMessage,
  issueCommand,
  quotedIssueCommand,
  resolveIssueModelReply,
} from "../plugins/octo/issue-language.ts";

test("a reply to the bot's Issue reminder can attach a scope clarification without a model", () => {
  const quote = { from_uid: "bot", channel_id: "group", payload: { content: "@吴济 Issue ADM-271 · 待补充资料" } };
  const reply = "查询代码逻辑即可，暂不需要提供其他信息";
  const investigation = { ...quote, payload: { content: "@吴济 ADM-271 | 代码排查结论" } };
  assert.equal(quotedIssueCommand("查下哪个表", investigation, "bot", "group"), undefined);
  assert.equal(quotedIssueCommand("补充：已复核", investigation, "bot", "group"), "/补充内容 ADM-271 已复核");
  assert.equal(
    quotedIssueCommand("补充：已复核", { ...quote, payload: { content: "ADM-271 与 ADM-272" } }, "bot", "group"),
    undefined,
  );
  assert.equal(quotedIssueCommand(reply, quote, "bot", "group"), `/补充内容 ADM-271 ${reply}`);
  assert.equal(quotedIssueCommand(reply, { ...quote, from_uid: "someone" }, "bot", "group"), undefined);
  assert.equal(quotedIssueCommand(reply, quote, "bot", "other"), undefined);
  assert.equal(quotedIssueCommand("只查 ADM-272 代码逻辑即可", quote, "bot", "group"), undefined);
  assert.equal(quotedIssueCommand("能只查代码逻辑吗？", quote, "bot", "group"), undefined);
  assert.equal(quotedIssueCommand("确认上线", quote, "bot", "group"), undefined);
});

test("chat history resolves read-only follow-ups without supplying a write target", async () => {
  const history = "用户问 PlanningTool 的 Heavy Up 导出，并提到 ADM-268。历史上下文唯一标记";
  assert.deepEqual(
    interpretIssueMessage(
      { action: "project", project: "PlanningTool", terms: ["Heavy Up", "MZ"] },
      "那 MZ 呢？",
      history,
    ),
    { lookup: "project", target: "PlanningTool", terms: ["Heavy Up", "MZ"] },
  );
  assert.equal(interpretIssueMessage({ action: "progress", issue: "ADM-268" }, "进度呢？", history), "/查进度 ADM-268");
  assert.equal(
    interpretIssueMessage({ action: "progress", issue: "ADM-268" }, "ADM-269 的进度呢？", history),
    undefined,
  );
  assert.equal(
    interpretIssueMessage({ action: "comment", issue: "ADM-268", content: "兼容旧版" }, "把这条也补进去", history),
    undefined,
  );

  const prompts: string[] = [];
  const answer = await classifyIssueMessage("王小明现在忙吗？", "/tmp/fixture", history, async (prompt) => {
    prompts.push(prompt);
    return JSON.stringify(
      prompts.length === 1
        ? { action: "intake", assignee: "王小明", content: "历史消息里的需求" }
        : { action: "clarify", content: "请说明要查哪条任务。" },
    );
  });
  assert.deepEqual(answer, { reply: "请说明要查哪条任务。" });
  assert.match(prompts[0], /历史上下文唯一标记/);
  assert.doesNotMatch(prompts[1], /历史上下文唯一标记/);
});

test("unresolved requests tell the member what information to provide", () => {
  const reply = (value: unknown, message: string) => {
    const result = resolveIssueModelReply(value, message);
    assert.ok(typeof result === "object" && "reply" in result);
    return result.reply;
  };
  assert.match(reply({ action: "project", project: null, terms: [] }, "看下那个导出逻辑"), /项目名或 Issue 编号/);
  assert.match(reply({ action: "progress" }, "现在进度怎么样"), /Issue 编号/);
  assert.match(reply({ action: "intake", content: "新增一列" }, "帮我提个需求新增一列"), /指派/);
  assert.match(reply({ action: "none" }, "谁加的这个导出字段"), /项目名或 Issue 编号/);
  assert.equal(
    reply({ action: "clarify", content: "这段导出逻辑属于哪个项目？" }, "谁加的导出逻辑"),
    "这段导出逻辑属于哪个项目？",
  );
});

test("a named Issue requirements question goes through Hub even if the model proposes a free-form reply", () => {
  const message = "梳理一下 ADM-272 的需求逻辑";
  const details = { lookup: "details", target: "ADM-272", terms: [] };
  assert.deepEqual(resolveIssueModelReply({ action: "answer", content: "未经核实的需求内容" }, message), details);
  assert.deepEqual(
    resolveIssueModelReply({ action: "project", project: "PlanningTool" }, `PlanningTool 里${message}`),
    details,
  );
  assert.deepEqual(
    resolveIssueModelReply({ action: "answer", content: "一段猜测" }, "这条需求的背景呢？", message),
    details,
  );
  assert.equal(
    resolveIssueModelReply(
      { action: "comment", issue: "ADM-272", content: "补充需求范围" },
      "给 ADM-272 补评论，补充需求范围",
    ),
    "/补充内容 ADM-272 补充需求范围",
  );
});

test("an Issue code follow-up keeps the Issue and accepts two project selections", () => {
  const history = "[user]: ADM-269 里 ADM 和 TVM 新增的标识叫什么？\n[assistant]: 快手数据特殊处理";
  const question = "看下需求代码，具体的字段名是什么。";
  assert.deepEqual(resolveIssueModelReply({ action: "project", project: null, terms: ["字段名"] }, question, history), {
    lookup: "implementation",
    target: "ADM-269",
    terms: ["字段名"],
  });
  for (const [selection, projects] of [
    ["admonitor web和tvmonitor web", ["admonitor web", "tvmonitor web"]],
    ["ADM / TVM", ["ADM", "TVM"]],
    ["ADM", ["ADM"]],
  ] as const) {
    assert.deepEqual(
      resolveIssueModelReply({ action: "project", project: selection }, selection, `${history}\n[user]: ${question}`),
      { lookup: "implementation", target: "ADM-269", terms: [], projects },
    );
  }
  assert.deepEqual(
    resolveIssueModelReply({ action: "project", projects: ["ADM", "TVM"] }, "查 ADM 和 TVM 基线的权限字段", history),
    { lookup: "project", target: "", terms: [], projects: ["ADM", "TVM"] },
  );
});

test("natural Issue requests can submit directly and old confirmations still work", () => {
  assert.deepEqual(
    interpretIssueMessage(
      { action: "project", project: null, terms: ["Heavy Up", "BO"] },
      "看下 Heavy Up 导出从 BO 开始，这个逻辑谁加的",
    ),
    { lookup: "project", target: "", terms: ["Heavy Up", "BO"] },
  );
  assert.equal(
    issueCommand("帮我提个需求，指派给黄春波。Planningtool 要加一列。"),
    "/直接提需求 指派给 黄春波\nPlanningtool 要加一列。",
  );
  assert.equal(issueCommand("给 ADM-268 补充一条：旧版模板也要兼容。"), "/补充内容 ADM-268 旧版模板也要兼容。");
  assert.equal(issueCommand("帮我看看 ADM-268 做到哪了"), "/查进度 ADM-268");
  assert.equal(issueCommand("确认"), "/确认待提交");
  assert.equal(issueCommand("不要给 ADM-268 补充一条：旧版模板"), undefined);
  const message = "ADM-269所属 前端web端，后端计算不涉及当前需求";
  assert.equal(
    interpretIssueMessage(
      { action: "comment", issue: "ADM-269", content: "所属 前端web端，后端计算不涉及当前需求" },
      message,
    ),
    "/补充内容 ADM-269 所属 前端web端，后端计算不涉及当前需求",
  );
  assert.equal(
    interpretIssueMessage({ action: "comment", issue: "ADM-270", content: "所属 前端web端" }, message),
    undefined,
  );
  assert.equal(interpretIssueMessage({ action: "confirm", issue: "ADM-269" }, message), undefined);
  assert.equal(interpretIssueMessage({ action: "collect", issue: "ADM-269" }, "请采集 ADM-269"), "/采集 ADM-269");
  assert.equal(interpretIssueMessage({ action: "collect", issue: "ADM-269" }, "看看 ADM-269"), undefined);
  assert.equal(interpretIssueMessage({ action: "shell", command: "touch example" }, "请执行本机命令"), undefined);
  assert.deepEqual(interpretIssueMessage({ action: "implementation", issue: "ADM-269" }, "ADM-269 是怎么实现的"), {
    lookup: "implementation",
    target: "ADM-269",
    terms: [],
  });
  assert.equal(
    interpretIssueMessage({ action: "implementation", issue: "ADM-270" }, "ADM-269 是怎么实现的"),
    undefined,
  );
  assert.deepEqual(
    interpretIssueMessage(
      { action: "project", project: "M+", terms: ["快手", "/private/tmp"] },
      "M+ 任务中快手数据怎么处理？",
    ),
    { lookup: "project", target: "M+", terms: ["快手"] },
  );
  assert.equal(
    issueCommand("ADM-269所属 前端web端，后端计算不涉及当前需求"),
    "/补充内容 ADM-269 所属 前端web端，后端计算不涉及当前需求",
  );
  assert.equal(issueCommand("ADM-269 所属项目是什么？"), undefined);
});

const message = { channel: "thread", sender: "requester", message: "100", text: "/提需求 指派给 王小明\nTVM 播放失败" };
const assignee = { uid: "wang", name: "王小明" };
const draft = { title: "TVM 播放失败", description: "播放器报错。验收：可以正常播放。" };

test("the Gateway keeps the intake database open until the async draft is stored", async () => {
  const dir = mkdtempSync(join(tmpdir(), "autoloop-intake-gateway-"));
  const dataDir = join(dir, "data");
  mkdirSync(dataDir);
  const cli = join(dir, "octo-fixture");
  const comments = join(dir, "comments");
  writeFileSync(
    cli,
    `#!/bin/sh
case "$*" in
  *"task create"*) cat >/dev/null
    printf '%s\\n' '{"ok":true,"data":{"identifier":"ADM-270","task_id":"12345678-1234-1234-1234-123456789abc"}}' ;;
  *"task get ADM-268"*) printf '%s\\n' '{"ok":true,"data":{"identifier":"ADM-268","workspace_id":"workspace","task_id":"12345678-1234-1234-1234-123456789abc"}}' ;;
  *"task comment create 12345678-1234-1234-1234-123456789abc"*)
    cat >> "${comments}"
    printf '%s\\n' '{"ok":true,"data":{}}' ;;
  *) printf '%s\\n' '{"ok":true,"data":[{"uid":"requester","name":"Requester","robot":0},{"uid":"wang","name":"王小明","robot":0}]}' ;;
esac
`,
    { mode: 0o700 },
  );
  const rulesFile = join(dir, "rules.json");
  writeFileSync(
    rulesFile,
    JSON.stringify({
      sources: { app: { name: "App" } },
      agents: { codex: { name: "Codex", use: "codex", worker: "local" } },
      rules: [
        {
          name: "TVM",
          aliases: ["tvm"],
          keywords: ["TVM"],
          when: { source: "app", types: ["task.created"] },
          to: "codex",
          cwd: dir,
          prompt: "处理",
        },
      ],
    }),
  );
  writeFileSync(
    join(dir, "intake.json"),
    JSON.stringify({
      botId: "bot",
      apiOrigin: "https://example.invalid",
      workspaceId: "workspace",
      channelId: "thread",
      rulesFile,
      cli,
    }),
  );
  const result = await handleGatewayIntake(
    { botId: "bot", apiUrl: "https://example.invalid", botToken: "fixture", dataDir },
    { ...message, channel: "another-group", channelType: 2 },
    async () => draft,
  );
  assert.match(result ?? "", /指派给：王小明/);
  using db = new DatabaseSync(join(dataDir, "intake.sqlite"), { readOnly: true });
  assert.equal(db.prepare("SELECT count(*) AS n FROM octo_intake WHERE state='draft'").get()?.n, 1);
  const supplement = () =>
    handleGatewayIntake(
      { botId: "bot", apiUrl: "https://example.invalid", botToken: "fixture", dataDir },
      {
        ...message,
        channel: "another-group",
        channelType: 2,
        message: "101",
        text: "/补充内容 ADM-268 第一行\n第二行",
      },
      async () => {
        throw new Error("补充内容不应生成草稿");
      },
    );
  assert.match((await supplement()) ?? "", /追加到 ADM-268/);
  assert.match((await supplement()) ?? "", /追加到 ADM-268/);
  assert.deepEqual(JSON.parse(readFileSync(comments, "utf8")), { content: "第一行\n第二行" });
  const firstComment = readFileSync(comments, "utf8");
  const chat = (text: string, id: string, channel = "another-group") =>
    handleGatewayIntake(
      { botId: "bot", apiUrl: "https://example.invalid", botToken: "fixture", dataDir },
      { ...message, channel, channelType: 2, message: id, text: issueCommand(text)! },
      async () => draft,
    );
  assert.match((await chat("给 ADM-268 补充一条：兼容旧模板", "102")) ?? "", /追加到 ADM-268/);
  assert.match((await chat("给 ADM-268 补充一条：兼容旧模板", "102")) ?? "", /追加到 ADM-268/);
  const updatedComments = firstComment + JSON.stringify({ content: "兼容旧模板" });
  assert.equal(readFileSync(comments, "utf8"), updatedComments);
  const preview = await chat("/预览补充 ADM-268 补充测试数据", "106");
  const code = /确认 ([a-f0-9]{24})/.exec(preview ?? "")?.[1];
  assert.ok(code);
  assert.match((await chat("确认", "103")) ?? "", /多条待确认/);
  assert.match((await chat(`确认 ${code}`, "104", "other")) ?? "", /找不到/);
  assert.equal(readFileSync(comments, "utf8"), updatedComments);
  assert.match((await chat(`确认 ${code}`, "105")) ?? "", /追加到 ADM-268/);
  assert.match((await chat(`确认 ${code}`, "105")) ?? "", /追加到 ADM-268/);
  assert.equal(readFileSync(comments, "utf8"), updatedComments + JSON.stringify({ content: "补充测试数据" }));
  assert.match((await chat("帮我提个需求，指派给王小明。TVM 播放失败", "107")) ?? "", /ADM-270/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM octo_intake WHERE state='created'").get()?.n, 1);
});

test("unclear project or missing requirements cannot produce a confirmable draft", async () => {
  using db = new DatabaseSync(":memory:");
  let summaries = 0;
  const handle = intake(db, {
    allowed: async () => true,
    resolveAssignee: async () => assignee,
    checkProject: (content) => (content.includes("TVM") ? "tvm" : undefined),
    summarize: async () => {
      summaries++;
      return { ...draft, questions: ["影响哪些用户？"] };
    },
    create: async () => assert.fail("an unclear Issue must not be created"),
  });
  const unclear = await handle({ ...message, text: "/提需求 指派给 王小明\n播放失败" });
  assert.match(unclear!, /项目：规则别名/);
  assert.equal(summaries, 0);
  const missing = await handle(message);
  assert.match(missing!, /影响哪些用户/);
  assert.doesNotMatch(missing!, /确认提需求/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM octo_intake").get()?.n, 0);
});

test("only the submitting person in the original channel can confirm the saved draft", async () => {
  using db = new DatabaseSync(":memory:");
  let created = 0;
  const handle = intake(db, {
    allowed: async () => true,
    resolveAssignee: async (value) => (value === assignee.name ? assignee : undefined),
    summarize: async () => draft,
    create: async (input) => {
      assert.equal(input.requester, "requester");
      assert.equal(input.message, "100");
      assert.deepEqual(input.draft, draft);
      assert.deepEqual(input.assignee, assignee);
      created++;
      return { id: "issue-1", url: "https://octo.example/issue-1" };
    },
  });
  const preview = await handle(message);
  assert.match((await handle({ ...message, text: "/提需求 缺少指派人" }))!, /指派给/);
  assert.match(preview ?? "", /TVM 播放失败/);
  assert.match(preview ?? "", /指派给：王小明/);
  assert.equal(await handle(message), preview);
  const text = preview!.match(/\/确认提需求 [a-f0-9]+/)![0];
  assert.equal(created, 0);
  assert.match((await handle({ ...message, sender: "other", text }))!, /找不到/);
  assert.match((await handle({ ...message, channel: "other", text }))!, /找不到/);
  assert.match((await handle({ ...message, text }))!, /https:\/\/octo.example\/issue-1/);
  await handle({ ...message, text });
  assert.equal(created, 1);
});

test("an uncertain create response cannot be replayed", async () => {
  using db = new DatabaseSync(":memory:");
  let attempts = 0;
  const handle = intake(db, {
    allowed: async () => true,
    resolveAssignee: async () => assignee,
    summarize: async () => draft,
    create: async () => {
      attempts++;
      throw new Error("response lost");
    },
  });
  const text = (await handle(message))!.match(/\/确认提需求 [a-f0-9]+/)![0];
  assert.match((await handle({ ...message, text }))!, /需人工核对/);
  assert.match((await handle({ ...message, text }))!, /需人工核对/);
  assert.equal(attempts, 1);
});
