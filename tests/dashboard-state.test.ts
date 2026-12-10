// Failure modes: an owner client loses a card's issue or mistakes a blocked session for ordinary queued work.
import assert from "node:assert/strict";
import { test } from "node:test";
import { stateOf } from "../kernel/state.ts";
import { cardView } from "../kernel/query.ts";
import { rules, World } from "../sim/world.ts";
import { setup } from "./helpers.ts";
import { cardHistory } from "../kernel/query.ts";

test("the owner snapshot exposes blocked original sessions and clears them on retry", async () => {
  setup("dashboard-session-blocked");
  const hub = await import("../host/runtime.ts");
  try {
    hub.execute("rules", [rules], Date.now());
    hub.ingest("app", { id: "original", type: "one", subject: "issue-1" });
    const original = hub.claimNext("w1", "original")!;
    hub.started(original.run, original.token, {
      session: "original-session",
      link: "codex://threads/original-session",
    });
    hub.finish(original.run, original.token, { outcome: "done" });
    hub.execute("retrySession", [original.run], Date.now());
    const retry = hub.claimNext("w1", "retry")!;
    hub.finish(retry.run, retry.token, { outcome: "failed", sessionBlocked: true, error: "原会话仍被占用" });
    assert.equal(hub.stateOf().runs.find(({ id }) => id === retry.run)?.sessionBlocked, true);
    hub.execute("retrySession", [retry.run], Date.now());
    assert.equal(hub.stateOf().runs.find(({ id }) => id === retry.run)?.sessionBlocked, false);
    assert.equal(hub.claimNext("w1", "after-block")?.session, "original-session");
  } finally {
    hub.db.close();
  }
});

test("owner can archive and close an independent approval without creating a run", () => {
  const world = new World();
  try {
    const { card } = world.call("createCard", {
      key: "dashboard-rehearsal",
      kind: "ask",
      title: "审批演练",
      text: "确认范围",
      options: ["确认", "退回"],
    });
    const target = { kind: "card", id: card };
    world.call("issueDisposition", { target, action: "archive" });
    world.call("issueDisposition", { target, action: "close", reason: "演练结束" });
    assert.deepEqual(
      cardHistory(world.view, { id: card }).map(({ id, state, result }) => [id, state, result]),
      [[card, "closed", "演练结束"]],
    );
    world.restart();
    assert.equal(world.view.get("cards", card)?.state, "closed");
    assert.equal(world.view.get("cards", card)?.answer_event, null);
    const key = `issue:task:card:${card}`;
    assert.equal(world.view.get("config", key)?.closed, true);
    assert.equal(world.view.get("config", key)?.archived, true);
    world.call("issueDisposition", { target, action: "restore" });
    assert.equal(world.view.get("config", key)?.archived, false);
    assert.equal(world.view.get("config", key)?.closed, true);
  } finally {
    world.view.close();
  }
});

test("owner state links issue subjects to runs and open cards", () => {
  const run = { id: 90, rule: "one", lane: "issue-90", state: "queued" };
  const card = { id: 1, rule: "one", lane: "issue-1", run_id: 1, kind: "ask", state: "open", options: "[]" };
  const state = stateOf(0, undefined, rules, {
    all: <T>(sql: string): T[] => {
      if (sql.startsWith("SELECT * FROM cards WHERE state =")) return [card] as T[];
      if (sql.startsWith("SELECT * FROM runs")) return [run] as T[];
      if (sql.startsWith("SELECT COUNT(*) AS n FROM events")) return [{ n: 0 }] as T[];
      return [];
    },
    view: (row) => cardView(row, { secret: "test-only", publicUrl: "" }),
    unrouted: () => [],
  });
  assert.deepEqual(
    state.runs.map((row) => [row.id, row.subject]),
    [[90, "issue-90"]],
  );
  assert.deepEqual(
    state.cards.map((row) => [row.id, row.runId, row.subject]),
    [[1, 1, "issue-1"]],
  );
});

test("owner state exposes pending review timers and lets the owner cancel one before it fires", () => {
  const world = new World();
  try {
    const start = Date.parse("2026-12-03T03:00:00Z");
    const reviewAt = "2026-12-03T08:30:00.000Z";
    world.now = start;
    world.call("ingest", "app", { id: "t1", type: "one", subject: "issue-timer" });
    const first = world.call("claimNext", "w1", "first")!;
    world.finish(first.run, {
      outcome: "done",
      session: "timer-session",
      later: [{ key: "release-check", at: reviewAt, about: "复查生产上线进度" }],
    });
    const timerRow = world.view.get("timers", 1);
    assert.ok(timerRow);
    const snapshot = stateOf(start, undefined, rules, {
      all: <T>(sql: string): T[] => {
        if (sql.includes("FROM timers WHERE event_id IS NULL")) return [timerRow] as T[];
        if (sql.startsWith("SELECT COUNT(*) AS n FROM events")) return [{ n: 0 }] as T[];
        return [];
      },
      view: (row) => cardView(row, { secret: "test-only", publicUrl: "" }),
      unrouted: () => [],
    });
    assert.deepEqual(snapshot.timers, [
      {
        id: 1,
        rule: "one",
        subject: "issue-timer",
        key: "release-check",
        agent: "a",
        cwd: null,
        related: [],
        at: reviewAt,
        about: "复查生产上线进度",
        createdAt: timerRow.created_at,
      },
    ]);

    world.call("cancelTimer", 1);
    world.restart();
    assert.equal(world.view.get("timers", 1), undefined);
    assert.throws(() => world.call("cancelTimer", 1), /没有这条定时复查/);

    world.now = Date.parse(reviewAt) + 1000;
    world.call("tick");
    assert.equal(world.call("claimNext", "w1", "after-cancel"), null);
  } finally {
    world.view.close();
  }
});

test("owner can create a manual timer with a chosen agent and it dispatches to that agent when due", () => {
  const world = new World();
  try {
    const start = Date.parse("2026-12-03T03:00:00Z");
    const reviewAt = "2026-12-03T09:00:00.000Z";
    const multiRules = {
      ...rules,
      agents: {
        ...rules.agents,
        alt: { name: "Alt Agent", worker: "w2", use: "claude", access: "read" as const },
      },
    };
    world.now = start;
    world.call("rules", multiRules);
    world.call("ingest", "app", { id: "m1", type: "one", subject: "issue-manual" });
    const first = world.call("claimNext", "w1", "first")!;
    world.finish(first.run, { outcome: "done", session: "orig-session" });

    const { timer } = world.call("createTimer", {
      rule: "one",
      subject: "issue-manual",
      at: reviewAt,
      about: "用 Alt Agent 复查线上状态",
      agent: "alt",
    });
    const timerRow = world.view.get("timers", timer);
    assert.equal(timerRow?.agent, "alt");
    assert.equal(timerRow?.session, null);

    world.now = Date.parse(reviewAt) + 1000;
    world.call("tick");
    assert.equal(world.call("claimNext", "w1", "wrong-worker"), null);
    const job = world.call("claimNext", "w2", "right-worker");
    assert.ok(job);
    assert.equal(job.agent.id, "alt");
    assert.equal(job.session, null);
    assert.equal(job.context.timers[0]?.about, "用 Alt Agent 复查线上状态");
  } finally {
    world.view.close();
  }
});

test("owner can create a rule-free timer that runs directly on a chosen agent and cwd", () => {
  const world = new World();
  try {
    const start = Date.parse("2026-12-03T03:00:00Z");
    const reviewAt = "2026-12-03T09:30:00.000Z";
    const multiRules = {
      ...rules,
      agents: {
        ...rules.agents,
        alt: { name: "Alt Agent", worker: "w2", use: "claude", access: "read" as const },
      },
    };
    world.now = start;
    world.call("rules", multiRules);

    const { timer } = world.call("createTimer", {
      at: reviewAt,
      about: "独立巡检：检查线上报错日志并总结",
      agent: "alt",
      cwd: "/tmp/ops-check",
    });
    const timerRow = world.view.get("timers", timer);
    assert.equal(timerRow?.rule, "定时任务");
    assert.equal(timerRow?.agent, "alt");
    assert.equal(timerRow?.cwd, "/tmp/ops-check");

    world.now = Date.parse(reviewAt) + 1000;
    world.call("tick");
    // Reloading rules while queued must not cancel a free timer run.
    world.call("rules", multiRules);
    const job = world.call("claimNext", "w2", "free-timer-claim");
    assert.ok(job);
    assert.equal(job.rule.name, "定时任务");
    assert.equal(job.rule.cwd, "/tmp/ops-check");
    assert.equal(job.agent.id, "alt");
    assert.equal(job.context.timers[0]?.about, "独立巡检：检查线上报错日志并总结");

    world.finish(job.run, {
      outcome: "done",
      session: "free-session",
      ask: [{ key: "confirm-merge", title: "确认合并上线", text: "是否继续", options: ["确认", "取消"] }],
    });
    world.call("answer", 1, { by: "本人", choice: 0 });
    const continued = world.call("claimNext", "w2", "free-timer-after-answer");
    assert.ok(continued);
    assert.equal(continued.rule.name, "定时任务");
    assert.equal(continued.rule.cwd, "/tmp/ops-check");
    assert.equal(continued.agent.id, "alt");
    assert.equal(continued.session, "free-session");
  } finally {
    world.view.close();
  }
});

test("owner can link multiple issues to one free timer and pass them in state and job context", () => {
  const world = new World();
  try {
    const start = Date.parse("2026-12-03T03:00:00Z");
    const reviewAt = "2026-12-03T10:00:00.000Z";
    world.now = start;
    const related = [
      { rule: "one", subject: "issue-a", taskId: "T-80", title: "ADM-287" },
      { rule: "one", subject: "issue-b", taskId: "T-81", title: "ADM-288" },
    ];
    const { timer } = world.call("createTimer", {
      at: reviewAt,
      about: "合并上线复查：核对 ADM-287 和 ADM-288 生产生效",
      agent: "a",
      cwd: "~/agent-autoloop",
      related,
    });
    const timerRow = world.view.get("timers", timer);
    assert.ok(timerRow);
    const snapshot = stateOf(start, undefined, rules, {
      all: <T>(sql: string): T[] => {
        if (sql.includes("FROM timers WHERE event_id IS NULL")) return [timerRow] as T[];
        if (sql.startsWith("SELECT COUNT(*) AS n FROM events")) return [{ n: 0 }] as T[];
        return [];
      },
      view: (row) => cardView(row, { secret: "test-only", publicUrl: "" }),
      unrouted: () => [],
    });
    assert.deepEqual(snapshot.timers[0]?.related, related);

    world.now = Date.parse(reviewAt) + 1000;
    world.call("tick");
    const firedRow = world.view.get("timers", timer);
    assert.ok(firedRow?.event_id);
    const afterTick = stateOf(world.now, undefined, rules, {
      all: <T>(sql: string): T[] => {
        if (sql.includes("FROM timers WHERE event_id IS NOT NULL")) return [firedRow] as T[];
        if (sql.startsWith("SELECT COUNT(*) AS n FROM events")) return [{ n: 0 }] as T[];
        return [];
      },
      view: (row) => cardView(row, { secret: "test-only", publicUrl: "" }),
      unrouted: () => [],
    });
    assert.equal(afterTick.recentTimers.length, 1);
    assert.equal(afterTick.recentTimers[0]?.eventId, firedRow.event_id);
    assert.deepEqual(afterTick.recentTimers[0]?.related, related);

    const job = world.call("claimNext", "w1", "multi-timer");
    assert.ok(job);
    assert.deepEqual(job.context.timers[0]?.related, related);
  } finally {
    world.view.close();
  }
});

test("channel cards include task ID, rule, agent name, round and trigger summary", () => {
  const world = new World();
  try {
    world.call("rules", {
      ...rules,
      agents: { a: { name: "Antigravity", worker: "w1", use: "scripted", access: "edit" as const } },
      rules: [
        {
          name: "monitor-api 任务",
          when: { source: "app", types: ["task.created", "task.comment"] },
          to: "a",
          cwd: "/work",
          group: "api",
          parallel: 2,
          tell: "needed" as const,
        },
      ],
    });
    world.call("ingest", "app", { id: "c1", type: "task.created", subject: "ADM-292" });
    const first = world.call("claimNext", "w1", "r1")!;
    world.finish(first.run, { outcome: "done", session: "s1" });
    world.call("ingest", "app", { id: "c2", type: "task.comment", subject: "ADM-292" });
    const second = world.call("claimNext", "w1", "r2")!;
    world.finish(second.run, {
      outcome: "done",
      session: "s1",
      ask: [{ key: "env", title: "ADM-292 本地自测", text: "请确认", options: ["继续", "跳过"] }],
    });
    const delivered = world.call("nextCard", "chat");
    assert.equal(delivered?.taskId, `T-${first.run}`);
    assert.equal(delivered?.rule, "monitor-api 任务");
    assert.equal(delivered?.agentName, "Antigravity");
    assert.equal(delivered?.round, 2);
    assert.equal(delivered?.trigger, "Issue 评论");
  } finally {
    world.view.close();
  }
});

test("owner state exposes runtime agentModel on runs with configured model fallback", () => {
  const world = new World();
  try {
    const withModel = {
      ...rules,
      agents: {
        ...rules.agents,
        a: { ...rules.agents.a, model: "configured-model" },
      },
    };
    world.call("rules", withModel);
    world.call("ingest", "app", { id: "m1", type: "one", subject: "issue-m1" });
    const first = world.call("claimNext", "w1", "m1")!;
    const readRun = () =>
      stateOf(0, undefined, withModel, {
        all: <T>(sql: string): T[] => {
          if (sql.startsWith("SELECT * FROM runs")) return [world.view.get("runs", first.run)!] as T[];
          if (sql.startsWith("SELECT COUNT(*)")) return [{ n: 0 }] as T[];
          return [];
        },
        view: (row) => cardView(row, { secret: "test-only", publicUrl: "" }),
        unrouted: () => [],
      }).runs[0] as any;

    assert.equal(readRun().agentModel, "configured-model");

    world.call("started", first.run, first.token, { session: "s-m1", model: "runtime-started-model" });
    assert.equal(readRun().agentModel, "runtime-started-model");

    world.finish(first.run, { outcome: "done", model: "runtime-final-model" });
    assert.equal(readRun().agentModel, "runtime-final-model");
  } finally {
    world.view.close();
  }
});
