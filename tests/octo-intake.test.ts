// Prevent a different sender, a replay or a lost create response from creating a second Issue.
import assert from "node:assert/strict";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { intake } from "../plugins/octo/intake.ts";
import { handleGatewayIntake } from "../plugins/octo/intake-gateway.ts";
import { interpretIssueMessage, issueCommand } from "../plugins/octo/issue-language.ts";

test("natural Issue requests can submit directly and old confirmations still work", () => {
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
