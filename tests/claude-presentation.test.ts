// Claude Code plugin presentation and plan-approval boundaries.
// Failure modes prevented:
// 1. Declaring planApproval without enforcing read-only tool denial in read mode or passing writableRoots in edit/full.
// 2. Exposing internal thinking or raw tool_result secrets in session activity, or failing to decode stream-json logs.
// 3. Reading arbitrary files outside ~/.claude/projects via crafted session IDs or symlinks.
import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setup } from "./helpers.ts";
import claude from "../plugins/claude/agent.ts";
import { parseClaudeTranscript, readClaudeSessionActivity } from "../plugins/claude/session-activity.ts";

test("Claude Code supports planApproval and enforces read, edit, and full access boundaries", () => {
  assert.equal(claude.planApproval, true);
  const base = {
    prompt: "完成任务",
    session: "session-1",
    resume: null,
    cwd: "/tmp/workflow",
    contextFile: "/tmp/run/context.json",
    folder: "/tmp/run",
  };

  let readCmd: string[];
  try {
    readCmd = claude.command({ ...base, access: "read", writableRoots: ["/tmp/worktree-a"] });
  } catch (error) {
    if ((error as Error).message.startsWith("找不到 ")) return;
    throw error;
  }

  assert.deepEqual(readCmd.slice(readCmd.indexOf("--permission-mode"), readCmd.indexOf("--permission-mode") + 2), [
    "--permission-mode",
    "plan",
  ]);
  assert.deepEqual(
    readCmd.slice(readCmd.indexOf("--permission-prompts"), readCmd.indexOf("--permission-prompts") + 2),
    ["--permission-prompts", "none"],
  );
  assert.ok(readCmd.includes("--disable-slash-commands"));
  const readDisallowed = readCmd.find((arg) => arg.startsWith("--disallowedTools=")) ?? "";
  for (const tool of ["EnterWorktree", "ExitWorktree", "Edit", "Write", "NotebookEdit", "Bash"]) {
    assert.ok(readDisallowed.includes(tool), `read mode must disallow ${tool}`);
  }
  assert.ok(readCmd.includes("/tmp/run"));
  assert.ok(!readCmd.includes("/tmp/worktree-a"), "read mode must not grant writableRoots");

  const editCmd = claude.command({
    ...base,
    access: "edit",
    writableRoots: ["/tmp/worktree-a", "/tmp/worktree-b", "/tmp/run"],
  });
  assert.deepEqual(editCmd.slice(editCmd.indexOf("--permission-mode"), editCmd.indexOf("--permission-mode") + 2), [
    "--permission-mode",
    "acceptEdits",
  ]);
  assert.ok(!editCmd.includes("--disable-slash-commands"));
  assert.ok(!editCmd.includes("--permission-prompts"));
  const editDisallowed = editCmd.find((arg) => arg.startsWith("--disallowedTools=")) ?? "";
  assert.equal(editDisallowed, "--disallowedTools=EnterWorktree,ExitWorktree");
  assert.equal(editCmd.filter((arg) => arg === "/tmp/run").length, 1);
  assert.ok(editCmd.includes("/tmp/worktree-a"));
  assert.ok(editCmd.includes("/tmp/worktree-b"));

  const fullCmd = claude.command({
    ...base,
    access: "full",
    writableRoots: ["/tmp/worktree-a"],
  });
  assert.deepEqual(fullCmd.slice(fullCmd.indexOf("--permission-mode"), fullCmd.indexOf("--permission-mode") + 2), [
    "--permission-mode",
    "bypassPermissions",
  ]);
  assert.ok(!fullCmd.includes("--disable-slash-commands"));
  assert.ok(fullCmd.includes("/tmp/run"));
  assert.ok(fullCmd.includes("/tmp/worktree-a"));
});

test("Claude Code logDecoder converts stream-json lines to unified log entries and file summary", () => {
  const files = new Map<string, Set<string>>();
  const decode = claude.presentation!.logDecoder!();

  assert.deepEqual(decode(JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }), files), {
    kind: "status",
    text: "Claude Code 开始执行",
  });

  // Thinking blocks are skipped so internal reasoning is not exposed.
  assert.equal(
    decode(
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "thinking", thinking: "secret reasoning" }] },
      }),
      files,
    ),
    undefined,
  );

  assert.deepEqual(
    decode(
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: "开始检查仓库" }] },
      }),
      files,
    ),
    { kind: "message", text: "开始检查仓库" },
  );

  const cmd = decode(
    JSON.stringify({
      type: "assistant",
      message: {
        content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "git status" } }],
      },
    }),
    files,
  );
  assert.deepEqual(cmd, {
    kind: "command",
    id: "toolu_1",
    command: "git status",
    running: true,
    failed: false,
    exitCode: null,
  });

  assert.equal(
    decode(
      JSON.stringify({
        type: "user",
        message: {
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "On branch main", is_error: false }],
        },
      }),
      files,
    ),
    undefined,
  );
  assert.ok(cmd?.kind === "command" && !cmd.running && !cmd.failed && cmd.output === "On branch main");

  assert.deepEqual(
    decode(
      JSON.stringify({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "toolu_2", name: "Read", input: { file_path: "/repo/src/app.ts" } }],
        },
      }),
      files,
    ),
    { kind: "tool", text: "Explored app.ts" },
  );

  const editEntry = decode(
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "toolu_3",
            name: "Edit",
            input: { file_path: "/repo/src/app.ts", old_string: "const a = 1;", new_string: "const a = 2;" },
          },
        ],
      },
    }),
    files,
  );
  assert.deepEqual(editEntry, {
    kind: "file",
    text: "修改 · /repo/src/app.ts\n@@ 变更内容 @@\n-const a = 1;\n+const a = 2;",
  });
  assert.deepEqual([...files.get("/repo/src/app.ts")!], ["修改"]);

  const writeEntry = decode(
    JSON.stringify({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "toolu_4",
            name: "Write",
            input: { file_path: "/repo/src/new.ts", content: "export const ok = true;" },
          },
        ],
      },
    }),
    files,
  );
  assert.equal(writeEntry?.kind, "file");
  assert.match(writeEntry?.text ?? "", /^新增 · \/repo\/src\/new\.ts/);
  assert.deepEqual([...files.get("/repo/src/new.ts")!], ["新增"]);

  assert.deepEqual(decode(JSON.stringify({ type: "result", subtype: "success", is_error: false }), files), {
    kind: "status",
    text: "Claude Code 执行完成",
  });
  assert.deepEqual(
    decode(
      JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, result: "API 500" }),
      files,
    ),
    { kind: "error", text: "API 500" },
  );
  assert.equal(decode("{not-json", files), undefined);
});

test("Claude session activity parses transcript, groups explore/command steps, and hides reasoning/tool_result", () => {
  const at = "2026-12-09T02:00:00Z";
  const lines = [
    { type: "user", timestamp: at, message: { role: "user", content: "第一轮需求" } },
    {
      type: "assistant",
      timestamp: at,
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "hidden thoughts" },
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/repo/a.ts" } },
          { type: "tool_use", id: "t2", name: "Read", input: { file_path: "/repo/b.ts" } },
          { type: "tool_use", id: "t3", name: "Bash", input: { command: "npm test" } },
          { type: "tool_use", id: "t4", name: "Bash", input: { command: "git status" } },
        ],
      },
    },
    {
      type: "user",
      timestamp: at,
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t3", content: "secret output" }] },
    },
    {
      type: "assistant",
      timestamp: at,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "t5",
            name: "Edit",
            input: { file_path: "/repo/a.ts", old_string: "x", new_string: "y" },
          },
          { type: "text", text: "修改完成" },
        ],
      },
    },
  ].map((row) => JSON.stringify(row));

  const { entries, omitted } = parseClaudeTranscript([...lines, "{broken"]);
  assert.equal(omitted, 0);
  assert.deepEqual(
    entries.map(({ kind, text }) => [kind, text]),
    [
      ["user", "第一轮需求"],
      ["tool", "Explored 2 files (a.ts, b.ts)\nExplored a.ts\nExplored b.ts"],
      ["command", "Ran 2 commands (npm test, git status)\nnpm test\ngit status"],
      ["file", "修改 · /repo/a.ts\n@@ 变更内容 @@\n-x\n+y"],
      ["assistant", "修改完成"],
    ],
  );
  assert.equal(entries[0].at, at);

  const long = parseClaudeTranscript(
    Array.from({ length: 501 }, (_, idx) =>
      JSON.stringify({ type: "user", message: { role: "user", content: String(idx) } }),
    ),
  );
  assert.equal(long.omitted, 1);
  assert.equal(long.entries[0].text, "1");
  assert.equal(long.entries.at(-1)?.text, "500");
});

test("readClaudeSessionActivity locates project jsonl and rejects invalid IDs or symlink escapes", async () => {
  const home = setup("claude-session-activity");
  const configDir = join(home, ".claude");
  const projectDir = join(configDir, "projects", "-Users-bobo-agent-autoloop");
  mkdirSync(projectDir, { recursive: true });
  const id = "19233d3f-8c0c-40b4-939d-c32d56da5c5e";
  writeFileSync(
    join(projectDir, `${id}.jsonl`),
    `${JSON.stringify({ type: "user", message: { role: "user", content: "你好" } })}\n${JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "已收到" }] },
    })}\n`,
  );

  const outside = join(home, "outside.jsonl");
  writeFileSync(outside, `${JSON.stringify({ type: "user", message: { role: "user", content: "secret" } })}\n`);
  const escapedId = "escaped-session-1";
  symlinkSync(outside, join(projectDir, `${escapedId}.jsonl`));

  const prev = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = configDir;
  try {
    const activity = await readClaudeSessionActivity(id);
    assert.deepEqual(
      activity?.entries.map(({ kind, text }) => [kind, text]),
      [
        ["user", "你好"],
        ["assistant", "已收到"],
      ],
    );
    assert.equal(await readClaudeSessionActivity("missing-id"), null);
    assert.equal(await readClaudeSessionActivity("../outside"), null);
    assert.equal(await readClaudeSessionActivity(escapedId), null);
  } finally {
    if (prev === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prev;
  }
});
