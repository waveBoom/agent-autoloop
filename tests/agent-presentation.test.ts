// Display capabilities must match the adapter, transcripts must hide internal reasoning, and retries must keep their engine.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runAgent } from "../kernel/query.ts";
import { parseRules } from "../protocol/rules.ts";
import { rules, World } from "../sim/world.ts";
import { adapterFor, describeAdapter } from "../worker/agents.ts";
import agy from "../plugins/antigravity/agent.ts";
import { parseAntigravityTranscript } from "../plugins/antigravity/session-activity.ts";

test("the owner UI uses the same adapter capabilities for every engine", async () => {
  const session = "19233d3f-8c0c-40b4-939d-c32d56da5c5e";
  const codex = describeAdapter(await adapterFor("codex"), session);
  assert.equal(codex.appLink, `codex://threads/${session}`);
  assert.equal(codex.canHandoff, true);
  assert.equal(codex.sessionActivity, true);
  const antigravity = describeAdapter(await adapterFor("antigravity"), session);
  assert.equal(antigravity.terminalCommand, `agy --conversation ${session}`);
  assert.equal(antigravity.canResume, true);
  assert.equal(antigravity.appLink, null);
  assert.equal(antigravity.canHandoff, false);
  assert.equal(antigravity.sessionActivity, true);
  const claude = describeAdapter(await adapterFor("claude"), session);
  assert.equal(claude.terminalCommand, `claude --resume ${session}`);
  assert.equal(claude.canResume, true);
  assert.equal(claude.appLink, `claude://resume?session=${session}`);
  assert.equal(claude.canHandoff, false);
  assert.equal(claude.structuredLog, true);
  assert.equal(claude.sessionActivity, true);
  const deepseek = describeAdapter(await adapterFor("deepseek-harness"), session);
  assert.equal(deepseek.name, "DeepSeek Harness");
  assert.equal(deepseek.hasIcon, true);
  assert.equal(deepseek.canResume, true);
  assert.equal(deepseek.structuredLog, true);
});

test("Antigravity session activity includes each turn and skips reasoning and raw tool results", () => {
  const at = "2026-11-23T04:15:00Z";
  const lines = [
    { type: "USER_INPUT", content: "First round", created_at: at },
    {
      type: "PLANNER_RESPONSE",
      thinking: "internal",
      tool_calls: [{ name: "finish", args: { message: '"First result"' } }],
    },
    { type: "GENERIC", content: "raw tool output" },
    { type: "USER_INPUT", content: "Follow up" },
    {
      type: "PLANNER_RESPONSE",
      tool_calls: [
        { name: "read_file", args: { Path: '"/private/file"' } },
        { name: "edit_file", args: { Path: '"/src/a.ts"' } },
        { name: "run_command", args: { CommandLine: '"git status"' } },
      ],
    },
    { type: "PLANNER_RESPONSE", tool_calls: [{ name: "finish", args: { message: '{"message":"Second result"}' } }] },
  ].map((line) => JSON.stringify(line));
  const { entries, omitted } = parseAntigravityTranscript([...lines, '{"partial"']);
  assert.deepEqual(
    entries.map(({ kind, text }) => [kind, text]),
    [
      ["user", "First round"],
      ["assistant", "First result"],
      ["user", "Follow up"],
      ["tool", "Explored file"],
      ["file", "修改 · /src/a.ts"],
      ["command", "git status"],
      ["assistant", "Second result"],
    ],
  );
  assert.equal(entries[0].at, at);
  assert.equal(omitted, 0);
  const long = parseAntigravityTranscript(
    Array.from({ length: 501 }, (_, idx) => JSON.stringify({ type: "USER_INPUT", content: String(idx) })),
  );
  assert.equal(long.omitted, 1);
  assert.equal(long.entries[0].text, "1");
  assert.equal(long.entries.at(-1)?.text, "500");

  const grouped = parseAntigravityTranscript(
    [
      {
        type: "PLANNER_RESPONSE",
        tool_calls: [
          { name: "read_file", args: { Path: '"/repo/a.ts"' } },
          { name: "read_file", args: { Path: '"/repo/b.ts"' } },
          { name: "run_command", args: { CommandLine: '"npm test"' } },
          { name: "run_command", args: { CommandLine: '"git status"' } },
        ],
      },
    ].map((line) => JSON.stringify(line)),
  );
  assert.deepEqual(
    grouped.entries.map(({ kind, text }) => [kind, text]),
    [
      ["tool", "Explored 2 files (a.ts, b.ts)\nExplored a.ts\nExplored b.ts"],
      ["command", "Ran 2 commands (npm test, git status)\nnpm test\ngit status"],
    ],
  );
});

test("Antigravity distinguishes an accepted but interrupted turn from a failure to start", () => {
  const init = JSON.stringify({ event: "init", conversation_id: "conversation-id" });
  const input = JSON.stringify({ event: "step_update", step_update: { step_type: "user_input", state: "DONE" } });
  const result = JSON.stringify({
    event: "result",
    result: { conversation_id: "conversation-id", status: "SUCCESS", structured_output: { message: "完成" } },
  });
  assert.equal(agy.read(init, null, "").started, false);
  assert.equal(agy.read([init, input].join("\n"), 1, "interrupted").started, true);
  assert.equal(agy.read([init, input, result].join("\n"), 0, "").text, "完成");
  assert.equal(agy.read(init, 0, "").text, undefined);
  const denied = JSON.stringify({ event: "result", result: { status: "WAITING", error: "permission" } });
  assert.match(agy.read([init, input, denied].join("\n"), 1, "").error ?? "", /permission/);
});

test("Codex and Antigravity convert native output to the same command and message entries", async () => {
  const files = new Map();
  const adapter = await adapterFor("codex");
  const codex = adapter.presentation!.logDecoder!();
  const command = { id: "task", type: "command_execution", command: "git status" };
  const row = codex(JSON.stringify({ type: "item.started", item: command }), files);
  assert.equal(row?.kind, "command");
  assert.equal(
    codex(
      JSON.stringify({
        type: "item.completed",
        item: {
          ...command,
          exit_code: 0,
          aggregated_output: "clean",
        },
      }),
      files,
    ),
    undefined,
  );
  assert.ok(row?.kind === "command" && !row.running && row.output === "clean");
  assert.equal(
    codex(
      JSON.stringify({
        type: "item.completed",
        item: {
          type: "file_change",
          status: "completed",
          changes: [{ path: "src/main.ts", kind: "update" }],
        },
      }),
      files,
    )?.kind,
    "file",
  );
  assert.deepEqual([...files.get("src/main.ts")], ["修改"]);

  const stream = (await adapterFor("antigravity")).presentation!.logDecoder!();
  const line = (delta: string) =>
    JSON.stringify({
      event: "step_update",
      step_update: { step_type: "agent_response", step_index: 1, state: "ACTIVE", text_delta: delta },
    });
  const message = stream(line("第一"), files);
  assert.equal(stream(line("句"), files), undefined);
  assert.deepEqual(message, { kind: "message", text: "第一句" });
  assert.deepEqual(
    stream(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_type: "agent_response",
          step_index: 2,
          state: "DONE",
          duration_seconds: 4,
          usage: { thinking_tokens: 393 },
        },
      }),
      files,
    ),
    { kind: "status", text: "Thought for 4.0s, 393 tokens" },
  );
  assert.deepEqual(
    stream(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_type: "tool",
          step_index: 3,
          state: "DONE",
          tool_info: { name: "read_file", parameters: { Path: "/repo/app.mjs" } },
        },
      }),
      files,
    ),
    { kind: "tool", text: "Explored app.mjs" },
  );
  assert.deepEqual(
    stream(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_type: "tool",
          step_index: 4,
          state: "DONE",
          tool_info: { name: "edit_file", parameters: { Path: "/repo/app.mjs" } },
        },
      }),
      files,
    ),
    { kind: "file", text: "修改 · /repo/app.mjs" },
  );
  assert.deepEqual([...files.get("/repo/app.mjs")], ["修改"]);
  const editedWithDiff = stream(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_type: "tool",
        step_index: 5,
        state: "DONE",
        tool_info: {
          name: "edit_file",
          parameters: { Path: "/repo/app.mjs", Target: "const a = 1;", Replacement: "const a = 2;" },
        },
      },
    }),
    files,
  );
  assert.deepEqual(editedWithDiff, {
    kind: "file",
    text: "修改 · /repo/app.mjs\n@@ 变更内容 @@\n-const a = 1;\n+const a = 2;",
  });
});

test("changing agents under the same ID preserves historical rendering and rejects old-session retry", () => {
  const world = new World();
  try {
    const first = { ...rules, agents: { ...rules.agents, a: { ...rules.agents.a, use: "codex" } } };
    world.call("rules", first);
    world.call("ingest", "app", { id: "1", type: "one", subject: "task" });
    const old = world.call("claimNext", "w1", "old");
    world.call("started", old.run, old.token, { session: "codex-original" });
    world.finish(old.run, { outcome: "done", session: "codex-original" });
    const next = { ...first, agents: { ...first.agents, a: { ...first.agents.a, use: "antigravity" } } };
    world.call("rules", next);
    assert.equal(runAgent(world.view, world.view.get("runs", old.run)!).use, "codex");
    assert.throws(() => world.call("retrySession", old.run), /无法续接原会话/);
    world.call("ingest", "app", { id: "2", type: "one", subject: "task" });
    const newJob = world.call("claimNext", "w1", "new");
    assert.equal(newJob.agent.use, "antigravity");
    assert.equal(newJob.session, null);
  } finally {
    world.view.close();
  }
});

test("a new engine declares approval support without changing Hub validation code", () => {
  const registered = {
    agents: { third: { name: "Third CLI", worker: "w1", use: "third", planApproval: true } },
    sources: { app: { name: "Fixture" } },
    rules: [{ ...rules.rules[0], to: "third", planApproval: true }],
  };
  assert.equal(parseRules(JSON.stringify(registered), 0, "UTC").rules[0].planApproval, true);
  registered.agents.third.planApproval = false;
  assert.throws(() => parseRules(JSON.stringify(registered), 0, "UTC"), /未声明支持方案审批/);
});

test("Antigravity supports planApproval and maps read, edit, and full access modes", () => {
  assert.equal(agy.planApproval, true);
  const base = {
    prompt: "完成任务",
    session: "session-1",
    resume: null,
    cwd: "/tmp/workflow",
    contextFile: "/tmp/run/context.json",
    folder: "/tmp/run",
  };
  const readCmd = agy.command({ ...base, access: "read" });
  assert.ok(readCmd.includes("--sandbox"));
  assert.ok(readCmd.includes("--disable-slash-commands"));
  assert.match(readCmd.at(-1) ?? "", /只读核对/);

  const editCmd = agy.command({
    ...base,
    access: "edit",
    writableRoots: ["/tmp/worktree-a", "/tmp/worktree-b"],
  });
  assert.ok(!editCmd.includes("--sandbox"));
  assert.ok(!editCmd.includes("--disable-slash-commands"));
  assert.deepEqual(editCmd.slice(editCmd.indexOf("--mode"), editCmd.indexOf("--mode") + 2), ["--mode", "accept-edits"]);
  assert.ok(editCmd.includes("/tmp/run"));
  assert.ok(editCmd.includes("/tmp/worktree-a"));
  assert.ok(editCmd.includes("/tmp/worktree-b"));
  assert.equal(editCmd.at(-1), "完成任务");

  const fullCmd = agy.command({
    ...base,
    access: "full",
    writableRoots: ["/tmp/worktree-a"],
  });
  assert.ok(!fullCmd.includes("--sandbox"));
  assert.ok(!fullCmd.includes("--disable-slash-commands"));
  assert.ok(fullCmd.includes("--dangerously-skip-permissions"));
  assert.ok(!fullCmd.includes("--mode"));
  assert.ok(fullCmd.includes("/tmp/run"));
  assert.ok(fullCmd.includes("/tmp/worktree-a"));
  assert.equal(fullCmd.at(-1), "完成任务");
});
