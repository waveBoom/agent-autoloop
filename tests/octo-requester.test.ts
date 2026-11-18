// Private queries must preserve ownership, and group queries must expose only tracked progress.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  businessClarificationNotice,
  clarificationNotification,
  milestoneNotification,
  notification,
  rememberObservedRequester,
  rememberDeclaredRequester,
  declaredRequesterName,
  requesterIssues,
  requesterProgress,
  startNotification,
} from "../plugins/octo/requester.ts";

test("business clarification targets the declared requester and deduplicates the same request", async () => {
  using db = new DatabaseSync(":memory:");
  const issue = {
    id: "uuid",
    workspace: "adm",
    summary: "ADM-268 导出调整",
    link: "https://example.test/fleet/adm/issues/ADM-268",
  };
  rememberObservedRequester(db, { workspace: issue.workspace, issue: issue.id, sender: "creator" });
  rememberDeclaredRequester(db, issue.workspace, issue.id, "requester");
  const notice = businessClarificationNotice(db, issue, "请上传 PG 模板");
  assert.equal(notice.sender, "requester");
  assert.match(notice.text, /请在原 Issue 评论补充：请上传 PG 模板/);
  assert.ok(notice.text.includes(issue.link));
  assert.equal(await notice.send(async () => "123"), "123");
  assert.equal(
    await businessClarificationNotice(db, issue, "请上传 PG 模板").send(async () => {
      throw new Error("重复发送");
    }),
    "123",
  );
});

test("a declared requester overrides an already recorded creator for notifications", () => {
  using db = new DatabaseSync(":memory:");
  const issue = { id: "uuid", workspace: "adm", label: "ADM-266", cycle: 1 };
  const route = { intakeChannel: "intake", requesterChannel: "notify" };
  assert.equal(declaredRequesterName("正文\n提需人：王浩阳 通知渠道：群:example")?.name, "王浩阳");
  assert.equal(declaredRequesterName("## 提需人\n- 提需人：王浩阳\n- 通知渠道：群:example")?.name, "王浩阳");
  assert.equal(declaredRequesterName("1. **提需人**：王浩阳")?.name, "王浩阳");
  assert.equal(declaredRequesterName("- 提需人：王浩阳\n* 提需人：另一人")?.name, "");
  rememberObservedRequester(db, { workspace: "adm", issue: "uuid", sender: "creator" });
  rememberDeclaredRequester(db, "adm", "uuid", "requester");
  assert.equal(milestoneNotification(db, issue, "test", route).sender, "requester");
  rememberDeclaredRequester(db, "adm", "uuid", null);
  assert.throws(() => milestoneNotification(db, issue, "test", route), /提需人/);
});

test("milestone notices identify the verified requester and deduplicate by stage and feedback cycle", async () => {
  using db = new DatabaseSync(":memory:");
  const issue = { id: "uuid", workspace: "adm", label: "ADM-256", title: "调整日报导出", cycle: 1 };
  rememberObservedRequester(db, { workspace: issue.workspace, issue: issue.id, sender: "creator" });
  const route = { intakeChannel: "intake", requesterChannel: "notify" };
  const notice = milestoneNotification(db, issue, "test", route, "https://example.test/");
  assert.equal(notice.sender, "creator");
  assert.match(notice.text, /可以开始测试[\s\S]+测试地址/);
  assert.match(notice.text, /Issue 标题：调整日报导出/);
  let sends = 0;
  const send = async () => String(++sends);
  assert.equal(await notice.send(send), "1");
  assert.equal(await notice.send(send), "1");
  const release = milestoneNotification(db, issue, "release", route);
  assert.match(release.text, /需求已上线/);
  assert.match(release.text, /Issue 标题：调整日报导出/);
  assert.equal(await release.send(send), "2");
  assert.equal(await milestoneNotification(db, { ...issue, cycle: 2 }, "test", route).send(send), "3");
  const api = milestoneNotification(db, issue, "test", route, "https://api.example.test/", "这是 API 地址\n请验证接口");
  assert.match(api.text, /测试地址：https:\/\/api\.example\.test\/\n测试说明：这是 API 地址 请验证接口/);
  assert.equal(await api.send(send), "4");
  assert.equal(await api.send(send), "4");
});

test("a direct Octo Issue uses its verified creator without masquerading as a Bot submission", async () => {
  using intake = new DatabaseSync(":memory:");
  using hub = new DatabaseSync(":memory:");
  hub.exec("CREATE TABLE projections (collection TEXT, data TEXT)");
  const record = { workspace: "adm", issue: "task-1", sender: "creator", identifier: "ADM-255" };
  rememberObservedRequester(intake, record);
  assert.throws(() => rememberObservedRequester(intake, { ...record, sender: "other" }));
  assert.equal(requesterProgress(intake, hub, "adm", "other", "ADM-255"), undefined);
  assert.equal(requesterProgress(intake, hub, "adm", "creator", "ADM-255")?.label, "ADM-255");
  assert.deepEqual(requesterIssues(intake, hub, "adm", "creator"), []);
  const notice = startNotification(
    intake,
    record.issue,
    { intakeChannel: "input", requesterChannel: "output" },
    record.identifier,
    undefined,
    record.sender,
  );
  assert.equal(notice?.sender, record.sender);
});
import { requesterCard, requesterMention } from "../plugins/octo/requester-delivery.ts";
import { readTestDeliveryProfile } from "../plugins/octo/test-delivery-profile.ts";
import { fileURLToPath } from "node:url";

test("clarification and test-ready cards expose only the actions appropriate to each node", async () => {
  using db = new DatabaseSync(":memory:");
  const pending = clarificationNotification(db, "issue-1", "ADM-246", "requester");
  const card = requesterCard(pending.text);
  assert.match(card.plain, /暂未安排 Agent/);
  assert.match(card.plain, /项目：规则别名/);
  assert.match(card.plain, /下一轮定时采集/);
  assert.deepEqual(card.card.actions, []);
  let sends = 0;
  const send = async () => {
    sends++;
    return "ref";
  };
  await pending.send(send);
  await pending.send(send);
  assert.equal(sends, 1);
  const profile = readTestDeliveryProfile(fileURLToPath(new URL("../examples/test-delivery.json", import.meta.url)));
  const ready = requesterCard(`ADM-246 · 可以开始测试\n测试地址：${profile.testUrl}`);
  assert.deepEqual(ready.card.actions, [{ type: "Action.OpenUrl", title: "打开测试环境", url: profile.testUrl }]);
  assert.deepEqual(requesterCard("准备提测\n测试地址：javascript:alert(1)").card.actions, []);
});

test("one Issue reports its independently routed project states", () => {
  using hub = new DatabaseSync(":memory:");
  hub.exec("CREATE TABLE projections (collection TEXT, data TEXT)");
  const put = hub.prepare("INSERT INTO projections VALUES (?,?)");
  const subject = "loop:adm:task-1";
  for (const [id, rule, state] of [
    [1, "ADM", "done"],
    [2, "TVM", "claimed"],
  ] as const) {
    put.run(
      "events",
      JSON.stringify({
        id,
        subject,
        type: "task.created",
        source: "octo-issue",
        summary: "ADM-246 issue",
        routed: JSON.stringify([rule]),
      }),
    );
    put.run("runs", JSON.stringify({ id, rule, lane: subject, state }));
  }
  put.run("config", JSON.stringify({ rule: "ADM", subject, closed: true }));
  const result = requesterProgress(undefined, hub, "adm", "requester", "ADM-246", undefined, false, true);
  assert.equal(result?.publicState, "2 个项目");
  assert.deepEqual(
    result?.projects?.map(({ rule, state }) => [rule, state]),
    [
      ["ADM", "已结案"],
      ["TVM", "进行中"],
    ],
  );
});

test("the progress timeline uses recorded event times and omits internal text", () => {
  using intake = new DatabaseSync(":memory:");
  using hub = new DatabaseSync(":memory:");
  intake.exec(`CREATE TABLE octo_intake (issue TEXT, sender TEXT, state TEXT, url TEXT, identifier TEXT);
    INSERT INTO octo_intake VALUES ('task-1','requester','created',NULL,'ADM-246')`);
  hub.exec("CREATE TABLE projections (collection TEXT, data TEXT)");
  const put = hub.prepare("INSERT INTO projections VALUES (?,?)");
  const subject = "loop:adm:task-1";
  put.run(
    "events",
    JSON.stringify({
      id: 1,
      source: "octo-issue",
      type: "task.created",
      subject,
      summary: "ADM-246 issue",
      received_at: "2026-11-09T01:00:00Z",
      detail: "sensitive",
    }),
  );
  put.run(
    "events",
    JSON.stringify({
      id: 2,
      source: "octo-issue",
      type: "task.comment",
      subject,
      received_at: "2026-11-09T01:02:00Z",
      detail: "private comment",
    }),
  );
  put.run(
    "runs",
    JSON.stringify({
      id: 1,
      lane: subject,
      state: "done",
      created_at: "2026-11-09T01:01:00Z",
      claimed_at: "2026-11-09T01:01:30Z",
      finished_at: "2026-11-09T01:03:00Z",
      summary: "internal log",
    }),
  );
  const result = requesterProgress(intake, hub, "adm", "requester", "ADM-246", undefined, true);
  assert.deepEqual(
    result?.timeline?.map((x) => x.state),
    ["Issue 已采集", "已入队", "运行中", "收到 Issue 评论", "执行轮次已完成"],
  );
  assert.equal(result?.timeline?.[2].at, "2026-11-09T01:01:30Z");
  assert.doesNotMatch(JSON.stringify(result), /sensitive|private comment|internal log/);
  const summary = requesterProgress(intake, hub, "adm", "requester", "ADM-246");
  assert.equal(summary?.publicState, "待跟进");
  assert.equal(summary?.receivedAt, "2026-11-09T01:00:00Z");
  assert.equal(summary?.timeline, undefined);
  assert.equal(requesterProgress(intake, hub, "adm", "other", "ADM-246"), undefined);
  assert.deepEqual(requesterProgress(undefined, hub, "adm", "other", "ADM-246", undefined, true, true), result);
  assert.equal(requesterProgress(undefined, hub, "other", "other", "ADM-246", undefined, true, true), undefined);
});

test("a requester card can request progress without a fabricated Issue link", () => {
  const command = "@issue-dispatcher /查进度 ADM-253";
  const card = requesterCard(
    `Issue ADM-253 · 任务已开始\n需求已进入处理流程，当前可能还在排队。\n查进度请在群或子区发送 ${command}`,
  );
  assert.equal(card.type, 17);
  assert.ok(!("mention" in card));
  assert.deepEqual(card.card.actions, [
    { type: "Action.Submit", id: "autoloop-progress-ADM-253", title: "查进度", data: {} },
  ]);
  assert.equal(card.profile, "octo/v2");
  assert.match(card.plain, /@issue-dispatcher \/help/);
  assert.match(card.plain, /ADM-253.*任务已开始/);
  assert.ok(!JSON.stringify(card).includes("Action.OpenUrl"));
});

test("a supplied Octo Issue address becomes a separate navigation button", () => {
  const url = "https://im.deepminer.com.cn/fleet/adm-81pn/issues/ADM-254";
  const card = requesterCard(
    `Issue ADM-254 · 任务已开始\n${url}\n查进度请在群或子区发送 @issue-dispatcher /查进度 ADM-254`,
  );
  assert.deepEqual(card.card.actions[0], { type: "Action.OpenUrl", title: "查看 Issue", url });
});

test("the text reminder mentions only the requester and replies to the exact card", () => {
  const ref = "2119700732947894272";
  assert.deepEqual(requesterMention(ref, "请查看 ADM-253", "requester-uid", "黄春波"), {
    type: 1,
    content: "@黄春波 请查看 ADM-253",
    mention: { uids: ["requester-uid"], entities: [{ uid: "requester-uid", offset: 0, length: 4 }] },
    reply: { message_id: ref },
  });
});

test("a start notice goes once to the verified original requester in the configured notice thread", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE octo_intake (issue TEXT, sender TEXT, state TEXT, url TEXT, channel TEXT);
    INSERT INTO octo_intake VALUES ('task-1', 'person-1', 'created', NULL, 'intake-thread')`);
  const route = { intakeChannel: "intake-thread", requesterChannel: "notice-thread" };
  assert.equal(
    startNotification(db, "task-1", { ...route, intakeChannel: "other-thread" }, "ADM-12")?.sender,
    "person-1",
  );
  assert.equal(startNotification(db, "unknown-task", route, "ADM-12"), undefined);
  const link = "https://example.invalid/issues/ADM-12";
  const notice = startNotification(db, "task-1", route, "ADM-12", link, undefined, "核对报表字段")!;
  let sends = 0;
  const send = async (channel: string, text: string, uid: string) => {
    sends++;
    assert.equal(channel, "notice-thread");
    assert.equal(uid, "person-1");
    assert.match(text, /Issue ADM-12.*已入队/);
    assert.match(text, /Issue 标题：核对报表字段/);
    assert.doesNotMatch(text, /任务已开始|运行中/);
    assert.ok(text.includes(link));
    assert.match(text, /查进度命令：\/查进度 ADM-12/);
    return "msg-1";
  };
  assert.equal(await notice.send(send), "msg-1");
  assert.equal(await notice.send(send), "msg-1");
  assert.equal(sends, 1);
  const review = notification(db, "task-1", "review", route);
  assert.equal(review.channel, "notice-thread");
  assert.equal(review.sender, "person-1");
});

test("requester sees an aggregate state without Hub internals and confirms a private return channel", () => {
  using intake = new DatabaseSync(":memory:");
  using hub = new DatabaseSync(":memory:");
  intake.exec(`CREATE TABLE octo_intake (issue TEXT, sender TEXT, state TEXT, url TEXT);
    INSERT INTO octo_intake VALUES ('task-1', 'person-1', 'created', NULL)`);
  hub.exec(`CREATE TABLE projections (collection TEXT, data TEXT);
    INSERT INTO projections VALUES ('events','{"source":"octo-issue","type":"task.adm.created","subject":"loop:adm:task-1","summary":"ADM-12 confidential"}');
    INSERT INTO projections VALUES ('runs','{"lane":"loop:adm:task-1","state":"queued"}');
    INSERT INTO projections VALUES ('cards','{"lane":"loop:adm:task-1","state":"open","kind":"ask","text":"secret"}')`);
  assert.equal(requesterProgress(intake, hub, "adm", "person-2", "ADM-12", "dm-2"), undefined);
  assert.deepEqual(requesterProgress(intake, hub, "adm", "person-1", "ADM-12", "dm-1"), {
    label: "ADM-12",
    state: "等待负责人确认",
    publicState: "排队中",
    receivedAt: undefined,
    url: undefined,
  });
  const history = requesterProgress(intake, hub, "adm", "person-1", "ADM-12", undefined, true);
  assert.equal(history?.timeline?.length, 1);
  assert.equal(history?.timeline?.[0].state, "排队中");
  assert.ok(!JSON.stringify(history).includes("secret"));
  assert.equal(requesterProgress(intake, hub, "adm", "person-2", "ADM-12", undefined, true), undefined);
  assert.deepEqual(requesterIssues(intake, hub, "adm", "person-1"), [{ label: "ADM-12", state: "排队中" }]);
  assert.deepEqual(requesterIssues(intake, hub, "adm", "person-2"), []);
  assert.equal(notification(intake, "task-1", "review").channel, "dm-1");
});

test("a notification is claimed before delivery and repeated sends do not post again", async () => {
  using db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE octo_intake (issue TEXT, sender TEXT, state TEXT, url TEXT);
    INSERT INTO octo_intake VALUES ('task-1', 'person-1', 'created', NULL);
    CREATE TABLE octo_requester_dm (sender TEXT PRIMARY KEY, channel TEXT NOT NULL);
    INSERT INTO octo_requester_dm VALUES ('person-1', 'dm-1')`);
  const notice = notification(db, "task-1", "review");
  let calls = 0;
  const lost = async () => {
    calls++;
    throw new Error("lost response");
  };
  await assert.rejects(notice.send(lost), /核对/);
  await assert.rejects(notice.send(lost), /核对/);
  assert.equal(calls, 1);
});

test("my issues shows the original assignee and separates requests outside Hub tracking", () => {
  using intake = new DatabaseSync(":memory:");
  using hub = new DatabaseSync(":memory:");
  intake.exec(`CREATE TABLE octo_intake (issue TEXT, sender TEXT, state TEXT, url TEXT, identifier TEXT, assignee_uid TEXT, assignee_name TEXT);
    INSERT INTO octo_intake VALUES ('task-2', 'person-1', 'created', NULL, 'ADM-20', 'other', '王小明')`);
  hub.exec("CREATE TABLE projections (collection TEXT, data TEXT)");
  assert.deepEqual(requesterIssues(intake, hub, "adm", "person-1", "tracked"), [
    { label: "ADM-20", state: "暂无 Hub 进度（提交时指派给其他人）", assignee: "王小明" },
  ]);
  assert.equal(requesterProgress(intake, hub, "adm", "person-1", "ADM-20")?.label, "ADM-20");
});
