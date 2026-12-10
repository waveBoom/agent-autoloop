// DeepSeek Harness (dsh headless) plugin tests.
// Failure modes prevented:
// 1. Declaring planApproval without enforcing read-only vs workspace-write + writableRoots vs danger-full-access.
// 2. Missing started/session/error/text extraction from dsh headless --json events.
// 3. Unsafe terminalCommand escaping or unparsed structured log lines.
import assert from "node:assert/strict";
import { test } from "node:test";
import dsh from "../plugins/deepseek-harness/agent.ts";

test("DeepSeek Harness maps read, edit, and full access modes and resumes by sessionId", () => {
  assert.equal(dsh.planApproval, true);
  assert.equal(dsh.presentation?.resume, true);
  assert.equal(dsh.presentation?.terminalCommand?.("session-abc-123"), "dsh tui --resume session-abc-123");
  assert.equal(dsh.presentation?.terminalCommand?.("bad;rm -rf /"), null);

  const base = {
    prompt: "完成任务",
    session: "unused-uuid",
    resume: null,
    cwd: "/tmp/workflow",
    contextFile: "/tmp/run/context.json",
    folder: "/tmp/run",
  };

  let readCmd: string[];
  try {
    readCmd = dsh.command({ ...base, access: "read", writableRoots: ["/tmp/worktree-a"] });
  } catch (error) {
    if ((error as Error).message.startsWith("找不到 ")) return;
    throw error;
  }

  assert.equal(readCmd[1], "headless");
  assert.ok(readCmd.includes("--json"));
  assert.deepEqual(readCmd.slice(readCmd.indexOf("--approval-policy"), readCmd.indexOf("--approval-policy") + 2), [
    "--approval-policy",
    "never",
  ]);
  assert.deepEqual(readCmd.slice(readCmd.indexOf("--permission-mode"), readCmd.indexOf("--permission-mode") + 2), [
    "--permission-mode",
    "read-only",
  ]);
  assert.ok(!readCmd.includes("--session-id"), "first turn should let dsh allocate its own sessionId");
  assert.ok(!readCmd.includes("/tmp/worktree-a"), "read mode must not grant writableRoots");
  assert.equal(readCmd.at(-1), "完成任务");

  const editCmd = dsh.command({
    ...base,
    access: "edit",
    resume: "session-48654287",
    writableRoots: ["/tmp/worktree-a", "/tmp/worktree-b", "/tmp/run"],
  });
  assert.deepEqual(editCmd.slice(editCmd.indexOf("--permission-mode"), editCmd.indexOf("--permission-mode") + 2), [
    "--permission-mode",
    "workspace-write",
  ]);
  assert.deepEqual(editCmd.slice(editCmd.indexOf("--session-id"), editCmd.indexOf("--session-id") + 2), [
    "--session-id",
    "session-48654287",
  ]);
  assert.equal(editCmd.filter((arg) => arg === "/tmp/run").length, 1);
  assert.ok(editCmd.includes("/tmp/worktree-a"));
  assert.ok(editCmd.includes("/tmp/worktree-b"));

  const fullCmd = dsh.command({ ...base, access: "full" });
  assert.deepEqual(fullCmd.slice(fullCmd.indexOf("--permission-mode"), fullCmd.indexOf("--permission-mode") + 2), [
    "--permission-mode",
    "danger-full-access",
  ]);
});

test("DeepSeek Harness read() parses session, started, text, error, usage, and model", () => {
  const sessionEvent = JSON.stringify({ type: "session", sessionId: "session-1", cwd: "/tmp" });
  const turnStart = JSON.stringify({ type: "status", phase: "turn_start", turn: 1 });
  assert.deepEqual(dsh.read(sessionEvent, null, ""), { session: "session-1" });
  assert.deepEqual(dsh.read(`${sessionEvent}\n${turnStart}`, null, ""), {
    session: "session-1",
    started: true,
  });

  const finalOk = JSON.stringify({
    type: "final",
    sessionId: "session-1",
    model: "mlamp/deepseek-v4.1-flash",
    usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 40 },
    reason: { kind: "completed" },
    text: "OK",
  });
  assert.deepEqual(dsh.read(`${sessionEvent}\n${turnStart}\n${finalOk}`, 0, ""), {
    session: "session-1",
    started: true,
    finished: true,
    text: "OK",
    model: "mlamp/deepseek-v4.1-flash",
    usage: { input: 100, output: 20, cached: 40 },
  });

  const finalErr = JSON.stringify({
    type: "final",
    sessionId: "session-1",
    reason: { kind: "error", error: { message: "MISSING_CREDENTIAL: no key", code: "MISSING_CREDENTIAL" } },
    text: "",
  });
  assert.deepEqual(dsh.read(`${sessionEvent}\n${turnStart}\n${finalErr}`, 1, ""), {
    session: "session-1",
    started: true,
    finished: true,
    error: "MISSING_CREDENTIAL: no key",
  });
});

test("DeepSeek Harness logDecoder() maps headless json events to unified log entries", () => {
  const files = new Map<string, Set<string>>();
  const decode = dsh.presentation!.logDecoder!();
  assert.deepEqual(decode(JSON.stringify({ type: "status", phase: "turn_start", turn: 1 }), files), {
    kind: "status",
    text: "DeepSeek Harness 开始执行",
  });
  assert.deepEqual(decode(JSON.stringify({ type: "final", reason: { kind: "completed" }, text: "完成" }), files), {
    kind: "message",
    text: "完成",
  });
  assert.deepEqual(
    decode(
      JSON.stringify({ type: "final", reason: { kind: "error", error: { message: "失败原因" } }, text: "" }),
      files,
    ),
    { kind: "error", text: "失败原因" },
  );
  assert.equal(decode("{invalid-json", files), undefined);
});
