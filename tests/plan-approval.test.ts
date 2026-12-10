// Stale approvals must not queue work, and a comment between approval and claim must keep development read-only.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHandler } from "../kernel/http.ts";
import { digest } from "../kernel/credentials.ts";
import { environment, rules as fixtureRules, World } from "../sim/world.ts";

test("issue wording can select investigation without a tag or comment", () => {
  for (const [summary, detail, expected] of [
    ["ADM-271 [TVM] Bug 问题排查：媒体丢失", "", true],
    ["ADM-271 媒体丢失", "## 问题排查\n核对媒体覆盖路径", true],
    ["ADM-271 媒体丢失", "请排查媒体覆盖路径。", true],
    ["ADM-271 新增问题排查工具", "背景：之前遇到 Bug。", undefined],
  ] as const) {
    const world = new World();
    try {
      world.call("rules", {
        ...fixtureRules,
        rules: [{ ...fixtureRules.rules[0], when: { source: "app", types: ["task.created"] } }],
      });
      world.call("ingest", "app", {
        id: "created",
        type: "task.created",
        subject: "loop:workspace:issue",
        summary,
        detail,
      });
      assert.equal(world.call("claimNext", "w1", "investigate").context.investigationOnly, expected);
    } finally {
      world.view.close();
    }
  }
});

test("a code-only investigation cannot propose a repair until a later comment requests it", () => {
  const world = new World();
  const subject = "loop:workspace:investigation";
  const proposal = {
    outcome: "done",
    ask: [{ key: "development-plan", title: "修复方案", text: "改代码", options: ["确认方案和范围", "退回修改"] }],
  };
  const comment = (id: string, content: string) =>
    world.call("ingest", "app", {
      id,
      type: "task.comment",
      subject,
      detail: `新增评论：\n${content}\n\n任务描述：\n排查媒体丢失`,
    });
  try {
    world.call("rules", {
      ...fixtureRules,
      rules: [
        {
          ...fixtureRules.rules[0],
          planApproval: true,
          when: { source: "app", types: ["task.created", "task.comment"] },
        },
      ],
    });
    world.call("ingest", "app", {
      id: "created",
      type: "task.created",
      subject,
      detail: "任务类型：问题排查\n\n排查媒体丢失",
    });
    comment("code-only", "本轮只查代码逻辑，暂不需要补充其他信息。");
    const first = world.call("claimNext", "w1", "investigate");
    assert.equal(first.context.investigationOnly, true);
    assert.match(world.finish(first.run, proposal).rejected[0]?.reason ?? "", /只读排查/);
    assert.equal(world.view.get("cards", 1), undefined);
    comment("unrelated", "附另一个例子。");
    const next = world.call("claimNext", "w1", "another-example");
    assert.equal(next.context.investigationOnly, true);
    world.finish(next.run, { outcome: "done" });
    comment("repair", "请按结论修复媒体覆盖问题。");
    const repair = world.call("claimNext", "w1", "propose-repair");
    assert.equal(repair.context.investigationOnly, undefined);
    assert.deepEqual(world.finish(repair.run, proposal).rejected, []);
    assert.equal(world.view.get("cards", 1)?.state, "open");
    comment("return-to-investigation", "本轮只查代码逻辑，暂不需要补充其他信息。");
    const restrictedAgain = world.call("claimNext", "w1", "investigate-again");
    assert.equal(restrictedAgain.context.investigationOnly, true);
    assert.match(world.finish(restrictedAgain.run, proposal).rejected[0]?.reason ?? "", /只读排查/);
  } finally {
    world.view.close();
  }
});

test("a clarification uses the original issue and does not create an approval card", () => {
  const world = new World();
  const subject = "loop:workspace:issue";
  try {
    world.call("rules", {
      ...fixtureRules,
      rules: [{ ...fixtureRules.rules[0], when: { source: "app", types: ["task.created", "task.comment"] } }],
    });
    const original = {
      id: "original",
      type: "task.created",
      subject,
      summary: "ADM-268 导出调整",
      link: "https://example.test/issues/ADM-268",
    };
    world.call("ingest", "app", original);
    const job = world.call("claimNext", "w1", "clarify");
    const result = { outcome: "done", requesterClarification: "请补 PG 模板" };
    assert.deepEqual(world.finish(job.run, result).clarification, {
      source: "app",
      subject,
      summary: original.summary,
      link: original.link,
      text: result.requesterClarification,
    });
    assert.equal(world.view.get("cards", 1), undefined);
    assert.equal(world.call("finish", job.run, job.token, result).clarification, undefined);
    world.call("ingest", "app", { id: "reply", type: "task.comment", subject, detail: "已补模板" });
    assert.equal(world.call("claimNext", "w1", "continue").context.events[0].type, "task.comment");
  } finally {
    world.view.close();
  }
});

test("Full Access preserves the plan gate while using the configured runtime permissions", () => {
  const world = new World();
  try {
    world.call(
      "rules",
      parseRules(
        JSON.stringify({
          sources: { app: { name: "来源" } },
          agents: { dev: { name: "开发", worker: "w1", use: "codex", access: "full" } },
          rules: [
            {
              name: "开发",
              when: { source: "app", types: ["task.created"] },
              to: "dev",
              cwd: "/work",
              prompt: "处理",
              parallel: 1,
              planApproval: true,
            },
          ],
        }),
        0,
        "UTC",
      ),
    );
    world.call("ingest", "app", { id: "created", type: "task.created", subject: "issue-1" });
    const planning = world.call("claimNext", "w1", "planning");
    assert.equal(planning.agent.access, "full");
    assert.equal(planning.context.approvedPlan, undefined);
    world.finish(planning.run, {
      outcome: "done",
      ask: [{ key: "development-plan", title: "方案", text: "修改入口", options: ["确认方案和范围", "退回修改"] }],
    });
    world.call("answer", 1, { by: "本人", choice: 0 });
    const coding = world.call("claimNext", "w1", "coding");
    assert.equal(coding.agent.access, "full");
    assert.equal(coding.context.approvedPlan, "修改入口");
  } finally {
    world.view.close();
  }
});

test("Octo business stages require deployment, confirmation and a notification receipt", async () => {
  const world = new World();
  const subject = "loop:adm:task-1";
  const rule = "开发";
  const key = `issue:${JSON.stringify([rule, subject])}`;
  const stage = () => world.view.get("config", key);
  const record = (action: string, detail = {}) => world.call("issueDisposition", { rule, subject, action, ...detail });
  const event = (id: string, type: string) =>
    world.call("ingest", "app", { id, type, subject, summary: "ADM-1 示例任务" });
  const start = (id: string) => {
    const job = world.call("claimNext", "w1", id);
    world.call("started", job.run, job.token, {});
    return job.run;
  };
  try {
    world.call(
      "rules",
      parseRules(
        JSON.stringify({
          sources: { app: { name: "来源" } },
          agents: { dev: { name: "开发", worker: "w1", use: "codex", access: "edit" } },
          rules: [
            {
              name: rule,
              when: { source: "app", types: ["task.created", "task.comment"] },
              to: "dev",
              cwd: "/work",
              prompt: "处理",
              parallel: 1,
              planApproval: true,
            },
          ],
        }),
        0,
        "UTC",
      ),
    );
    event("created", "task.created");
    assert.equal(stage()?.stage, "accepted");
    record("set-display-status", { status: "released" });
    record("add-progress", { reason: "正在重跑报告" });
    record("edit-progress", { index: 0, expectedText: "正在重跑报告", expectedEditedAt: null, reason: "报告重跑完成" });
    assert.throws(
      () =>
        record("edit-progress", {
          index: 0,
          expectedText: "正在重跑报告",
          expectedEditedAt: null,
          reason: "旧页面提交",
        }),
      /进展已更新/,
    );
    assert.equal(stage()?.stage, "accepted");
    assert.equal(stage()?.manualStatus.label, "已上线");
    const planning = start("planning");
    assert.equal(stage()?.stage, "planning");
    assert.equal(stage()?.manualStatus, null);
    assert.equal(stage()?.manualStatusHistory[0].label, "已上线");
    assert.equal(stage()?.progressNotes[0].text, "报告重跑完成");
    world.finish(planning, {
      outcome: "done",
      ask: [{ key: "development-plan", title: "方案", text: "修改入口", options: ["确认方案和范围", "退回修改"] }],
    });
    assert.equal(stage()?.stage, "plan_review");
    world.call("answer", 1, { by: "本人", choice: 0 });
    const coding = start("coding");
    assert.equal(stage()?.stage, "coding");
    world.finish(coding, { outcome: "done", testBranchesPushed: ["developcustom"] });
    assert.equal(stage()?.stageLabel, "测试分支已推送: developcustom");
    record("deployed", { version: "build-1", environment: "QA", reason: "已自测，运行版本一致" });
    const review = stage()?.reviewCard;
    assert.equal(stage()?.stage, "deployed");
    assert.throws(() => record("test-notified", { receipt: "123", expectedStageAt: stage()?.stageAt }), /阶段已变化/);
    assert.throws(() => world.call("answer", review, { by: "本人", choice: 1 }), /修改意见/);
    assert.throws(() => world.call("answer", review, { by: "链接", choice: 0 }), /负责人/);
    const notifications: string[][] = [];
    const token = "test-owner";
    world.call("key", "owner", "test-owner", digest(token));
    const handle = createHandler({
      now: () => world.now,
      view: () => world.view,
      environment,
      commit: "test",
      dispatch: (type, args) => world.call(type, ...args),
      state: () => null,
      why: () => null,
      card: () => undefined,
      wait: async () => {},
      stream: () => new ReadableStream(),
      adapt: async () => [],
      notifyApprovedTest: (...notification) => {
        notifications.push(notification);
      },
    });
    const submit = () =>
      handle(
        new Request(`http://localhost/v1/cards/${review}/answer`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          body: JSON.stringify({ choice: 0 }),
        }),
      );
    assert.deepEqual(await (await submit()).json(), { changed: true, state: "closed", notificationQueued: true });
    assert.deepEqual(await (await submit()).json(), { changed: false, state: "closed" });
    assert.equal(stage()?.stage, "test_approved");
    assert.deepEqual(notifications, [["ADM-1", stage()?.stageAt, rule]]);
    record("test-notified", { receipt: "123", expectedStageAt: stage()?.stageAt });
    world.restart();
    assert.equal(stage()?.stageLabel, "已提测");
    event("feedback", "task.comment");
    assert.equal(stage()?.stage, "accepted");
    assert.throws(() => record("test-notified", { receipt: "123", expectedStageAt: stage()?.stageAt }), /仍在运行/);
    world.finish(start("feedback"));
    record("coded", { reason: "第二版提交已核验" });
    record("deployed", { version: "build-2", environment: "QA", reason: "第二版已部署" });
    const returned = stage()?.reviewCard;
    world.call("answer", returned, { by: "本人", choice: 1, text: "补一个边界用例" });
    assert.equal(stage()?.stage, "accepted");
    assert.equal(world.view.get("cards", returned)?.answer, "补一个边界用例");
    const resumed = world.call("claimNext", "w1", "returned");
    assert.equal(resumed.agent.access, "read");
    assert.equal(resumed.context.approvedPlan, undefined);
    assert.equal(resumed.context.continuity.previousPlan.card, 1);
    assert.equal(resumed.context.continuity.previousPlan.text, "修改入口");
    assert.equal(resumed.context.continuity.originalIssue.summary, "ADM-1 示例任务");
  } finally {
    world.view.close();
  }
});
import { parseRules } from "../protocol/rules.ts";

test("only an owner's approval of the current plan enables editing for its continuation", () => {
  const world = new World();
  try {
    world.call(
      "rules",
      parseRules(
        JSON.stringify({
          sources: { app: { name: "任务" } },
          agents: { dev: { name: "开发", worker: "w1", use: "codex", access: "edit" } },
          channels: {
            octo: { name: "交互审批", planApprovals: true, answerers: ["owner-uid"] },
            other: { name: "其他通道", answerers: ["owner-uid"] },
          },
          rules: [
            {
              name: "开发",
              when: { source: "app", types: ["task.created", "task.comment"] },
              to: "dev",
              cwd: "/work",
              prompt: "处理",
              parallel: 1,
              planApproval: true,
              prepareWorktrees: true,
              repositories: { web: { path: "/code/web", baseBranch: "main" } },
              resumeOn: ["task.comment"],
            },
          ],
        }),
        0,
        "UTC",
      ),
    );
    const issueLink = "https://example.invalid/issues/issue-1";
    const event = (id: string, type: string) =>
      world.call("ingest", "app", {
        id,
        type,
        subject: "issue-1",
        ...(type === "task.created" && { link: issueLink }),
      });
    const finishPlan = (job: { run: number; agent: { access: string } }) => {
      assert.equal(job.agent.access, "read");
      world.finish(job.run, {
        outcome: "done",
        session: "plan-session",
        ask: [
          {
            key: "development-plan",
            title: "开发方案",
            text: "范围：web 导出接口。验证：回归导出。",
            repositories: ["web"],
            options: ["确认方案和范围", "退回修改"],
          },
        ],
      });
    };
    const propose = (claim: string) => {
      const job = world.call("claimNext", "w1", claim);
      finishPlan(job);
      return job;
    };
    event("one", "task.created");
    propose("first");
    assert.throws(() => world.call("answer", 1, { choice: 0, by: "链接" }), /本人/);
    const click = { choice: 0, channel: "octo", by: "owner-uid", ref: "octo-1" };
    world.call("delivered", "octo", 1, 1, click.ref);
    event("two", "task.comment");
    const before = world.log.length;
    assert.deepEqual(world.call("answer", 1, { choice: 0, by: "本人" }), { changed: false, state: "closed" });
    assert.deepEqual(world.call("answer", 1, click), { changed: false, state: "closed" });
    assert.equal(world.log.length, before);
    assert.match(world.view.get("cards", 1)?.result, /新输入.*过期/);
    assert.equal(world.call("nextCard", "octo").state, "closed");
    world.call("delivered", "octo", 1, 2, click.ref);
    assert.ok(!propose("second").context.open.some((card: { card: number }) => card.card === 1));
    const card = world.call("nextCard", "octo");
    assert.equal(card.planApproval, true);
    assert.equal(card.sourceLink, issueLink);
    const fresh = { ...click, ref: "octo-2", text: "请补一个空列表用例" };
    world.call("delivered", "octo", 2, 1, fresh.ref);
    world.call("delivered", "other", 2, 1, fresh.ref);
    assert.throws(() => world.call("answer", 2, { ...fresh, by: "someone-else" }), /不能回答/);
    assert.throws(() => world.call("answer", 2, { ...fresh, ref: click.ref }), /不是发出去/);
    assert.throws(() => world.call("answer", 2, { ...fresh, channel: "other" }), /本人/);
    assert.equal(world.call("answer", 2, fresh).changed, true);
    assert.equal(world.call("answer", 2, fresh).changed, false);
    const approved = world.call("claimNext", "w1", "third");
    assert.equal(approved.agent.access, "edit");
    assert.equal(approved.session, "plan-session");
    assert.match(approved.context.approvedPlan, /准备这些仓库的任务 worktree：web/);
    assert.equal(approved.context.answers[0].text, fresh.text);
    assert.ok(!approved.context.approvedPlan.includes(fresh.text));
    assert.deepEqual(approved.context.approvedRepositories, ["web"]);
    assert.equal(approved.context.issueSubject, "issue-1");
    world.finish(approved.run, { outcome: "done", session: "development-session" });
    event("three", "task.comment");
    assert.equal(propose("fourth").session, "development-session");
    world.call("answer", 3, { choice: 0, by: "本人" });
    event("four", "task.comment");
    const followup = world.call("claimNext", "w1", "fifth");
    assert.equal(followup.agent.access, "read");
    assert.equal(followup.context.approvedPlan, undefined);
    event("five", "task.comment");
    finishPlan(followup);
    assert.equal(world.view.get("cards", 4)?.state, "closed");
  } finally {
    world.view.close();
  }
});

test("self-test answers can carry a delivery candidate without restoring development approval", () => {
  for (const scenario of ["automatic", "recover", "new input", "unrelated question"]) {
    const world = new World();
    const rule = "开发";
    const subject = "loop:adm:task-1";
    const targets = [{ alias: "api", taskBranch: "fea_ADM292", branch: "develop", commit: "a".repeat(40) }];
    const review = () => world.view.get("config", `issue:${JSON.stringify([rule, subject])}`)?.reviewCard;
    const ask = (key: string) => ({ key, title: "继续自测", text: "核对本地结果", options: ["继续", "暂缓"] });
    const next = (claim: string) => world.call("claimNext", "w1", claim);
    try {
      world.call(
        "rules",
        parseRules(
          JSON.stringify({
            sources: { app: { name: "来源" } },
            agents: { dev: { name: "开发", worker: "w1", use: "codex", access: "edit" } },
            rules: [
              {
                name: rule,
                when: { source: "app", types: ["task.created", "task.comment"] },
                to: "dev",
                cwd: "/work",
                prompt: "处理",
                parallel: 1,
                planApproval: true,
              },
            ],
          }),
          0,
          "UTC",
        ),
      );
      world.call("ingest", "app", { id: "create", type: "task.created", subject, summary: "ADM-292 自测" });
      world.finish(next("plan").run, {
        outcome: "done",
        ask: [{ ...ask("development-plan"), options: ["确认方案和范围", "退回修改"], repositories: ["api"] }],
      });
      world.call("answer", 1, { by: "本人", choice: 0 });
      world.finish(next("code").run, { outcome: "done", ask: [ask("local-self-test")] });
      world.call("answer", 2, { by: "本人", choice: 0 });
      world.finish(next("test").run, {
        outcome: "done",
        ask: [ask(scenario === "unrelated question" ? "unrelated" : "local-self-test-db-blocked")],
      });
      world.call("answer", 3, { by: "本人", choice: 0 });
      const continued = next("continue");
      assert.equal(continued.context.approvedPlan, undefined);
      assert.equal(continued.agent.access, "read");
      assert.deepEqual(
        continued.context.testCandidateRepositories,
        scenario === "unrelated question" ? undefined : ["api"],
      );
      if (scenario === "new input") world.call("ingest", "app", { id: "comment", type: "task.comment", subject });
      if (scenario === "recover") {
        world.finish(continued.run, { outcome: "done", selfTestPassed: true });
        const first = world.call("requestTestReview", continued.run, { testDelivery: targets });
        const again = world.call("requestTestReview", continued.run, { testDelivery: targets });
        assert.equal(first.card, again.card);
      } else {
        world.finish(continued.run, { outcome: "done", selfTestPassed: true, testDelivery: targets });
      }
      if (scenario === "automatic" || scenario === "recover") {
        const card = world.view.get("cards", review());
        assert.equal(card?.state, "open");
        assert.deepEqual(JSON.parse(card?.about), targets);
      } else assert.equal(review() ?? null, null);
    } finally {
      world.view.close();
    }
  }
});

test("test branch approval queues the merge before notification", async () => {
  const world = new World();
  const subject = "loop:adm:task-1";
  const rule = "开发";
  const targets = [
    {
      alias: "web",
      taskBranch: "fea_ADM257",
      branch: "develop",
      commit: "a".repeat(40),
      testAddress: "https://web.example.test/",
    },
    {
      alias: "api",
      taskBranch: "fea_ADM257",
      branch: "develop",
      commit: "b".repeat(40),
      testAddress: "https://api.example.test/",
    },
  ];
  const key = `issue:${JSON.stringify([rule, subject])}`;
  const stage = () => world.view.get("config", key);
  const record = (action: string, detail = {}) => world.call("issueDisposition", { rule, subject, action, ...detail });
  const event = (id: string, type: string) =>
    world.call("ingest", "app", { id, type, subject, summary: "ADM-1 示例任务" });
  const start = (id: string) => {
    const job = world.call("claimNext", "w1", id);
    world.call("started", job.run, job.token, {});
    return job.run;
  };
  try {
    world.call(
      "rules",
      parseRules(
        JSON.stringify({
          sources: { app: { name: "来源" } },
          agents: { dev: { name: "开发", worker: "w1", use: "codex", access: "edit" } },
          rules: [
            {
              name: rule,
              when: { source: "app", types: ["task.created", "task.comment"] },
              to: "dev",
              cwd: "/work",
              prompt: "处理",
              parallel: 1,
              planApproval: true,
            },
          ],
        }),
        0,
        "UTC",
      ),
    );
    event("created", "task.created");
    assert.equal(stage()?.stage, "accepted");
    const planning = start("planning");
    world.finish(planning, {
      outcome: "done",
      ask: [
        {
          key: "development-plan",
          title: "方案",
          text: "修改入口",
          repositories: ["web", "api"],
          options: ["确认方案和范围", "退回修改"],
        },
      ],
    });
    assert.equal(stage()?.stage, "plan_review");
    world.call("answer", 1, { by: "本人", choice: 0 });
    const coding = start("coding");
    assert.equal(stage()?.stage, "coding");
    world.finish(coding, {
      outcome: "done",
      summary: "修复导出监测代码时新媒体别名未命中问题",
      testDelivery: targets,
    });
    const delivery = stage()?.reviewCard;
    assert.equal(stage()?.stage, "test_merge_review");
    assert.equal(stage()?.deployment?.changeSummary, "修复导出监测代码时新媒体别名未命中问题");
    const card = world.view.get("cards", delivery);
    assert.match(card?.text ?? "", /本轮简述：修复导出监测代码时新媒体别名未命中问题/);
    assert.match(
      card?.text ?? "",
      /仓库：web\n任务分支：fea_ADM257[^\n]*\n测试分支：develop\n测试地址：https:\/\/web\.example\.test\//,
    );
    assert.match(
      card?.text ?? "",
      /仓库：api\n任务分支：fea_ADM257[^\n]*\n测试分支：develop\n测试地址：https:\/\/api\.example\.test\//,
    );
    assert.equal(world.call("answer", delivery, { by: "本人", choice: 0 }).notifyIssue, undefined);
    const merge = world.call("claimNext", "w1", "merge");
    assert.deepEqual(merge.context.testDelivery, targets);
    assert.equal(world.finish(merge.run, { outcome: "failed", error: "推送失败" }).notifyIssue, undefined);
    assert.equal(stage()?.stage, "test_merging");
    world.advance(60 * 60_000);
    const retry = world.call("claimNext", "w1", "retry-merge");
    assert.deepEqual(retry.context.testDelivery, merge.context.testDelivery);
    const finished = world.finish(retry.run, {
      outcome: "done",
      summary: "测试分支已推送",
      testBranchesPushed: ["develop"],
      testRepositoriesPushed: ["web", "api"],
    });
    assert.equal(finished.notifyIssue, "ADM-1");
    assert.equal(stage()?.stage, "test_approved");
    assert.equal(stage()?.deployment?.changeSummary, "修复导出监测代码时新媒体别名未命中问题");
    record("test-notified", { receipt: "auto-1", expectedStageAt: stage()?.stageAt });
    assert.equal(stage()?.stage, "testing");
  } finally {
    world.view.close();
  }
});
