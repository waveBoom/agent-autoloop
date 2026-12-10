// Prevent false delivery receipts, duplicate messages on card updates, and misleading approval instructions.
import assert from "node:assert/strict";
import test from "node:test";
import { deliver, withOctoTyping } from "../plugins/octo/channel.ts";
import { approvalPayload, listenForApprovals, readClick } from "../plugins/octo/approval.ts";

const settings = {
  endpoint: "https://octo.example/api/v1/bot/sendMessage",
  token: "test-bot-token",
  channelId: "group____thread",
  channelType: 5,
  answerCommand: "node /example/bin/agent-autoloop.ts answer",
};
const card = {
  id: 42,
  version: 1,
  ref: null,
  kind: "ask",
  state: "open",
  title: "TVM：审核方案",
  text: "本轮只读。\n修改范围：API。",
  options: ["确认方案和范围", "退回修改"],
};
const signal = new AbortController().signal;

test("native mobile cards keep decisions, origin metadata, and the instruction field visible and move reply hints to details", () => {
  const richCard = {
    ...card,
    title: "ADM-292 · 确认提测",
    text: "接口自测通过。确认后推送 develop。",
    options: ["确认提测", "退回修改"],
    testReview: true as const,
    rule: "monitor-api 任务",
    taskId: "T-114",
    agentName: "Codex",
    round: 3,
    trigger: "Issue 评论",
  };
  const payload = approvalPayload(richCard);
  const input = payload.card.body.find((item) => item.type === "Input.Text");
  assert(input && "inlineAction" in input);
  assert.deepEqual(input.inlineAction, {
    type: "Action.Submit",
    id: "autoloop-42-followup",
    title: "发指令",
    data: {},
  });
  assert.equal(input.placeholder, "给 Agent 发指令…");
  const visible = JSON.stringify(
    payload.card.body.filter((item) => !("isVisible" in item) || item.isVisible !== false),
  );
  assert.match(visible, /T-114 · monitor-api 任务 · Codex · 第 3 轮 · 触发：Issue 评论/);
  assert.doesNotMatch(visible, /卡片 #42|\/回复卡/);
  assert.match(payload.plain, /\/回复卡 42/);
  assert.deepEqual(
    payload.card.actions.map(({ title }) => title),
    ["确认提测", "退回", "详情"],
  );
  const donePayload = approvalPayload({ ...richCard, state: "done", choice: 0 });
  assert.match(donePayload.plain, /已确认提测/);
  assert.match(JSON.stringify(donePayload.card.body), /T-114 · monitor-api 任务 · Codex · 第 3 轮 · 触发：Issue 评论/);
});

test("typing goes to the same Octo channel and stops when processing ends", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const request = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const pending = Promise.withResolvers<string>();
  const result = withOctoTyping(settings, () => pending.promise);
  assert.equal(request.mock.callCount(), 1);
  const [url, init] = request.mock.calls[0].arguments as unknown as [string, RequestInit];
  assert.equal(url, "https://octo.example/api/v1/bot/typing");
  assert.equal(init.method, "POST");
  assert.deepEqual(JSON.parse(String(init.body)), { channel_id: "group____thread", channel_type: 5 });
  await new Promise<void>((done) => setImmediate(done));
  t.mock.timers.tick(5000);
  assert.equal(request.mock.callCount(), 2);
  pending.resolve("reply");
  assert.equal(await result, "reply");
  t.mock.timers.tick(5000);
  assert.equal(request.mock.callCount(), 2);
  assert.equal(init.signal?.aborted, true);
});

test("approval clicks must match the configured human, conversation and exact message", () => {
  const payload = approvalPayload(card);
  assert.equal(payload.type, 17);
  assert.equal(payload.profile, "octo/v2");
  assert.ok(
    payload.card.body.some((item) => item.type === "Input.Text" && "id" in item && item.id === "approval-note"),
  );
  const [approve] = payload.card.actions;
  assert(approve && "id" in approve);
  const event = {
    event_type: "card_action",
    event_data: {
      action_id: approve.id,
      message_id: "2119467995817316352",
      channel_id: settings.channelId,
      channel_type: settings.channelType,
      operator_uid: "owner",
    },
  };
  const scope = { ...settings, approver: "owner" };
  assert.deepEqual(readClick(event, scope), { card: 42, choice: 0, ref: "2119467995817316352", by: "owner" });
  const withNote = (note: unknown) => ({
    ...event,
    event_data: { ...event.event_data, inputs: { "approval-note": note } },
  });
  assert.equal(readClick(withNote("  请补一个空列表用例  "), scope)?.text, "请补一个空列表用例");
  assert.deepEqual(readClick(withNote("  "), scope), readClick(event, scope));
  for (const invalid of [
    { operator_uid: "other" },
    { channel_id: "other____thread" },
    { channel_type: 2 },
    { message_id: 2119467995817316352 },
    { action_id: "autoloop-42-8" },
    { inputs: { "approval-note": 123 } },
    { inputs: { "approval-note": "字".repeat(1001) } },
  ]) {
    assert.equal(readClick({ ...event, event_data: { ...event.event_data, ...invalid } }, scope), null);
  }
  assert.equal(readClick({ ...event, event_type: "message" }, scope), null);
});

test("the source Issue opens independently of approval and remains available after the decision", () => {
  const sourceLink = "https://example.invalid/issues/42";
  for (const state of ["open", "decided"]) {
    const { body, actions } = approvalPayload({ ...card, sourceLink, state }).card;
    const details = body.find((item) => item.type === "Container");
    const issueActions =
      state === "open" && details && "items" in details
        ? (details.items ?? []).flatMap((item) => ("actions" in item ? (item.actions ?? []) : []))
        : actions;
    assert.deepEqual(
      issueActions.find((item) => item.type === "Action.OpenUrl"),
      {
        type: "Action.OpenUrl",
        title: "查看 Issue",
        url: sourceLink,
      },
    );
    assert.equal(actions.filter((item) => item.type === "Action.Submit").length, state === "open" ? 2 : 0);
  }
  assert.equal(
    approvalPayload({ ...card, sourceLink: "javascript:alert(1)" }).card.actions.some(
      (item) => item.type === "Action.OpenUrl",
    ),
    false,
  );
});

test("a closed approval card explains why the original buttons disappeared", () => {
  const result = "收到新输入，开发方案已过期，请等候重新提交。";
  const payload = approvalPayload({ ...card, state: "closed", result });
  assert.ok(payload.plain.includes(result));
  assert.ok(
    payload.card.body.some((block) => "inlines" in block && block.inlines.some((line) => line.text === result)),
  );
  assert.ok(payload.card.actions.every((action) => action.type !== "Action.Submit"));
});

test("a valid click is acknowledged only after Hub accepts it, with exact Octo IDs", async (t) => {
  const stop = new AbortController();
  const scope = { ...settings, approver: "owner" };
  const handled: number[] = [];
  const event = (uid: string, id: string) =>
    `{"event_type":"card_action","event_id":${id},"event_data":${JSON.stringify({
      action_id: "autoloop-42-0",
      channel_id: settings.channelId,
      channel_type: settings.channelType,
      operator_uid: uid,
      inputs: { "approval-note": "请补一个空列表用例" },
    }).replace(/}$/, ',"message_id":2119467995817316352}')}}`;
  const request = t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/events")) {
      return new Response(
        `{"results":[${event("other", "2119467995817316353")},${event("owner", "2119467995817316354")}]}`,
      );
    }
    assert.equal(url, "https://octo.example/api/v1/bot/events/2119467995817316354/ack");
    assert.deepEqual(handled, [42]);
    stop.abort();
    return new Response(null, { status: 204 });
  });
  await listenForApprovals(
    scope,
    async (click) => {
      assert.equal(click.ref, "2119467995817316352");
      assert.equal(click.by, "owner");
      assert.equal(click.text, "请补一个空列表用例");
      handled.push(click.card);
      return true;
    },
    (line) => assert.fail(line),
    stop.signal,
  );
  assert.equal(request.mock.callCount(), 2);
});

test("Octo displays the Issue and next step without putting terminal commands in the message body", async (t) => {
  const request = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, settings.endpoint);
    assert.equal(init.redirect, "error");
    assert.deepEqual(init.headers, { authorization: "Bearer test-bot-token", "content-type": "application/json" });
    const body = JSON.parse(String(init.body));
    assert.equal(body.channel_id, settings.channelId);
    assert.equal(body.channel_type, 5);
    assert.equal(body.payload.type, 17);
    assert.match(body.payload.plain, /ADM-246 · 待补资料或回复/);
    assert.match(body.payload.plain, /本轮只读。\n修改范围：API。/);
    assert.match(body.payload.plain, /在原 Issue ADM-246 留评论/);
    assert.doesNotMatch(body.payload.plain, /node \/example/);
    assert.equal(body.payload.card.actions[0].text, "node /example/bin/agent-autoloop.ts answer 42 1");
    return new Response('{"message_id":2119467995817316352}');
  });
  assert.equal(await deliver({ ...card, sourceTitle: "ADM-246 下载异常" }, settings, signal), "2119467995817316352");
  assert.equal(
    await deliver({ ...card, ref: "2119467995817316352", version: 2 }, settings, signal),
    "2119467995817316352",
  );
  assert.equal(request.mock.callCount(), 1);
});

test("ordinary questions offer native replies and accept the fifth option with a note", async (t) => {
  const question = { ...card, title: "补充情况", options: ["已恢复", "尚未恢复", "选项三", "选项四", "选项五"] };
  const scope = { ...settings, approver: "owner" };
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { payload } = JSON.parse(String(init.body));
    assert.match(payload.plain, /待补资料或回复/);
    assert.ok(payload.card.body.some((item: { type: string }) => item.type === "Input.Text"));
    const action = payload.card.actions[4];
    assert.equal(action.type, "Action.Submit");
    assert.deepEqual(
      readClick(
        {
          event_type: "card_action",
          event_data: {
            operator_uid: "owner",
            channel_id: settings.channelId,
            channel_type: 5,
            message_id: "123",
            action_id: action.id,
            inputs: { "approval-note": "数据库还未恢复" },
          },
        },
        scope,
      ),
      { card: 42, choice: 4, ref: "123", by: "owner", text: "数据库还未恢复" },
    );
    return new Response('{"message_id":123}');
  });
  assert.equal(await deliver(question, scope, signal), "native:123");
});

test("Octo errors and HTTP success without a receipt do not count as delivery", async (t) => {
  const request = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response('{"error":"sensitive"}', { status: 403 }),
  );
  await assert.rejects(deliver(card, settings, signal), /^Error: Octo 发送失败（HTTP 403）$/);
  request.mock.mockImplementation(async () => new Response('{"error":"sensitive"}'));
  await assert.rejects(deliver(card, settings, signal), /^Error: Octo 未返回有效的消息编号$/);
});

test("Octo edits the original approval message to remove controls after a decision", async (t) => {
  const messageId = "2119467995817316352";
  const ref = `native:${messageId}`;
  const request = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://octo.example/api/v1/bot/message/edit");
    const body = JSON.parse(String(init.body));
    assert.equal(body.message_id, messageId);
    assert.equal(body.channel_id, settings.channelId);
    assert.equal(body.channel_type, settings.channelType);
    const frame = JSON.parse(body.content_edit);
    assert.equal(frame.card_seq, 2);
    assert.equal(frame.type, 17);
    assert.equal(frame.card.actions?.length ?? 0, 0);
    assert.ok(!frame.card.body.some((item: { type: string }) => item.type === "Input.Text"));
    assert.match(frame.plain, /已确认方案/);
    assert.match(frame.plain, /修改范围：API。/);
    return new Response(`{"message_id":${messageId},"card_seq":2}`);
  });
  assert.equal(
    await deliver({ ...card, planApproval: true, version: 2, state: "decided", choice: 0, ref }, settings, signal),
    ref,
  );
  assert.equal(request.mock.callCount(), 1);
  request.mock.mockImplementation(async () => new Response('{"message_id":"111","card_seq":2}'));
  await assert.rejects(deliver({ ...card, version: 2, state: "decided", choice: 0, ref }, settings, signal));
  assert.match(approvalPayload({ ...card, state: "decided", choice: 1 }).plain, /已退回修改/);
  assert.match(approvalPayload({ ...card, state: "decided", choice: null }).plain, /已追加指令继续对话/);
  const input = approvalPayload(card).card.body.find((item) => item.type === "Input.Text");
  assert(input && "inlineAction" in input && input.inlineAction);
  assert.equal(input.inlineAction.title, "发指令");
  assert.deepEqual(
    readClick(
      {
        event_type: "card_action",
        event_data: {
          action_id: `autoloop-${card.id}-followup`,
          message_id: "2119467995817316352",
          channel_id: settings.channelId,
          channel_type: settings.channelType,
          operator_uid: "owner",
          inputs: { "approval-note": "先补充核对边界情况" },
        },
      },
      { ...settings, approver: "owner" },
    ),
    {
      card: card.id,
      followup: true,
      ref: "2119467995817316352",
      by: "owner",
      text: "先补充核对边界情况",
    },
  );
});

test("an edit without a message ID is confirmed by reading back the persisted frame", async (t) => {
  const id = "2119467995817316352";
  const updated = { ...card, version: 2, state: "decided", choice: 1, ref: `native:${id}` };
  let content: string;
  const request = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (init.method === "POST") {
      content = JSON.parse(String(init.body)).content_edit;
      return new Response('{"status":200}');
    }
    assert.equal(url, `https://octo.example/api/v1/bot/groups/group/threads/thread/messages/${id}`);
    return Response.json({ message_idstr: id, message_extra: { content_edit: content } });
  });
  assert.equal(await deliver(updated, settings, signal), updated.ref);
  assert.equal(request.mock.callCount(), 2);
});

test("approval cards surface the rule and retain the full origin in details for split issues", () => {
  const payload = approvalPayload(
    {
      ...card,
      taskId: "T-114",
      rule: "monitor-api 任务",
      agentName: "Antigravity",
      round: 2,
      trigger: "Issue 评论",
    },
    true,
  );
  assert.match(payload.plain, /T-114 · monitor-api 任务 · Antigravity · 第 2 轮 · 触发：Issue 评论/);
  const details = payload.card.body.find((block) => block.type === "Container");
  assert.match(JSON.stringify(details), /T-114 · monitor-api 任务 · Antigravity · 第 2 轮 · 触发：Issue 评论/);
});
