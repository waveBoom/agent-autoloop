// Claude Code: the user's own, installed and signed in by them. This only ever runs the official program.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { findProgram, tail, type Adapter, type AgentLogEntry } from "../../worker/agents.ts";
import { claudeSessionId, formatClaudeTool, readClaudeSessionActivity } from "./session-activity.ts";

const PERMISSIONS = { read: "plan", edit: "acceptEdits", full: "bypassPermissions" };
// A worktree moves the conversation away from where a later --resume looks for it.
const WORKTREE_TOOLS = ["EnterWorktree", "ExitWorktree"];
// In read mode (plan approval phase 1), explicitly disallow mutating and shell tools.
const READ_DISALLOWED_TOOLS = [...WORKTREE_TOOLS, "Edit", "Write", "NotebookEdit", "Bash"];

function addDirArgs(turn: Parameters<Adapter["command"]>[0]) {
  const dirs =
    turn.access === "read"
      ? [turn.folder].filter(Boolean)
      : [...new Set([turn.folder, ...(turn.writableRoots ?? [])].filter(Boolean))];
  return dirs.flatMap((dir) => ["--add-dir", dir]);
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
        return (part as { text: string }).text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** The newest Claude Code the desktop app ships, for those without a separate install. */
export function inTheApp() {
  const root = path.join(homedir(), "Library/Application Support/Claude/claude-code");
  if (!existsSync(root)) return [];
  // The app keeps its own files, such as auto-update-state.json, beside the version folders.
  const folders = (at: string) =>
    readdirSync(at, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  const oldestFirst = folders(root).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return oldestFirst.reverse().flatMap((version) => {
    const builds = folders(path.join(root, version));
    return builds.map((build) => path.join(root, version, build, "claude.app/Contents/MacOS/claude"));
  });
}

export default {
  planApproval: true,
  presentation: {
    name: "Claude Code",
    icon: new URL("./icon.png", import.meta.url),
    resume: true,
    sessionActivity: readClaudeSessionActivity,
    terminalCommand: (session) => (claudeSessionId.test(session) ? `claude --resume ${session}` : null),
    logDecoder() {
      const commands = new Map<string, Extract<AgentLogEntry, { kind: "command" }>>();
      return (line, files) => {
        let raw: any;
        try {
          raw = JSON.parse(line);
        } catch {
          return undefined;
        }
        const events = Array.isArray(raw) ? raw : [raw];
        let last: AgentLogEntry | undefined;
        for (const event of events) {
          if (!event || typeof event !== "object") continue;
          if (event.type === "system" && event.subtype === "init") {
            last = { kind: "status", text: "Claude Code 开始执行" };
            continue;
          }
          if (event.type === "result") {
            if (event.is_error || event.subtype !== "success") {
              const message =
                String(event.result ?? "").split("\n")[0] ||
                event.errors?.[0] ||
                event.subtype ||
                "Claude Code 报告执行错误，详情见轮次结果";
              last = { kind: "error", text: message };
            } else {
              last = { kind: "status", text: "Claude Code 执行完成" };
            }
            continue;
          }
          if (event.type === "user") {
            const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
            for (const block of blocks) {
              if (block?.type !== "tool_result" || typeof block.tool_use_id !== "string") continue;
              const entry = commands.get(block.tool_use_id);
              if (!entry) continue;
              const output = toolResultText(block.content);
              entry.running = false;
              entry.failed = Boolean(block.is_error);
              if (output) {
                entry.output = output.slice(0, 16000);
                entry.outputClipped = output.length > entry.output.length;
              }
            }
            continue;
          }
          if (event.type !== "assistant") continue;
          const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
          for (const block of blocks) {
            if (!block || typeof block !== "object") continue;
            if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
              last = { kind: "message", text: block.text.slice(0, 16000) };
              continue;
            }
            if (block.type !== "tool_use" || typeof block.name !== "string") continue;
            const input = block.input as Record<string, unknown> | undefined;
            if (block.name === "Bash") {
              const id = typeof block.id === "string" ? block.id : undefined;
              const entry: Extract<AgentLogEntry, { kind: "command" }> = {
                kind: "command",
                ...(id && { id }),
                command: typeof input?.command === "string" ? input.command : undefined,
                running: true,
                failed: false,
                exitCode: null,
              };
              if (id) commands.set(id, entry);
              last = entry;
              continue;
            }
            const formatted = formatClaudeTool(block.name, input);
            if (formatted.filePath && formatted.change) {
              if (!files.has(formatted.filePath)) files.set(formatted.filePath, new Set());
              files.get(formatted.filePath)!.add(formatted.change);
            }
            const kind = formatted.kind === "command" ? "tool" : formatted.kind;
            last = { kind, text: formatted.text };
          }
        }
        return last;
      };
    },
  },
  command: (turn) => [
    findProgram("claude", inTheApp),
    "-p",
    turn.prompt,
    ...(turn.resume ? ["--resume", turn.resume] : ["--session-id", turn.session]),
    // As it goes: with "json" nothing comes out until the end, and a turn cut short leaves no sign it ever started.
    "--output-format",
    "stream-json",
    "--verbose",
    ...(turn.model ? ["--model", turn.model] : []),
    ...(turn.effort ? ["--effort", turn.effort] : []),
    "--permission-mode",
    PERMISSIONS[turn.access],
    ...(turn.access === "read" ? ["--permission-prompts", "none", "--disable-slash-commands"] : []),
    ...addDirArgs(turn),
    `--disallowedTools=${(turn.access === "read" ? READ_DISALLOWED_TOOLS : WORKTREE_TOOLS).join(",")}`,
  ],
  read(stdout, code, stderr) {
    const messages = stdout.split("\n").flatMap((line) => {
      try {
        // With "json" and verbose on in its settings, every message comes as one array on a single line.
        return [JSON.parse(line)].flat();
      } catch {
        return [];
      }
    });
    const result = messages.findLast((message) => message?.type === "result");
    const session = messages.findLast((message) => message?.session_id)?.session_id;
    const model =
      messages
        .findLast((message) => typeof message?.message?.model === "string" && message.message.model.trim())
        ?.message?.model?.trim() ??
      (result?.modelUsage && typeof result.modelUsage === "object"
        ? Object.keys(result.modelUsage).find((name) => name.trim())
        : undefined);
    const started =
      result?.num_turns > 0 || messages.some((message) => message?.type === "assistant" || message?.subtype === "init");
    const known = { ...(session && { session }), ...(model && { model }), ...(started && { started }) };
    // Each turn ends in a result, and a background task brings it back for another when it ends. Only one that's left
    // nothing to come back for is its answer, unless it has exited by itself: then it was its last word.
    const later = messages.slice(messages.lastIndexOf(result) + 1);
    const another = later.some(
      (message) => ["assistant", "user"].includes(message?.type) || message?.subtype === "init",
    );
    const tasks = messages.findLast((message) => message?.subtype === "background_tasks_changed")?.tasks ?? [];
    if (!result || another || (tasks.length && code !== 0)) {
      // Its messages are what it was doing, not what went wrong.
      return code === null
        ? known
        : { ...known, error: tail(stderr || (messages.length ? "" : stdout)) || "没留下结果" };
    }
    const usage = result.usage
      ? {
          input: result.usage.input_tokens ?? 0,
          output: result.usage.output_tokens ?? 0,
          cached: (result.usage.cache_read_input_tokens ?? 0) + (result.usage.cache_creation_input_tokens ?? 0),
        }
      : undefined;
    // Resumed, it goes on counting the price from the session so far, though its tokens start again.
    const sessionUsage = result.total_cost_usd === undefined ? undefined : { cost: result.total_cost_usd };
    const said = String(result.result ?? "");
    if (result.is_error || result.subtype !== "success") {
      const error = said.split("\n")[0] || result.errors?.[0] || result.subtype || "没留下结果";
      return { ...known, usage, sessionUsage, finished: true, error };
    }
    return { text: said, ...known, usage, sessionUsage, finished: true };
  },
  link: (session) => `claude://resume?session=${session}`,
  check() {
    try {
      const program = findProgram("claude", inTheApp);
      const status = JSON.parse(execFileSync(program, ["auth", "status"], { encoding: "utf8", timeout: 20_000 }));
      return status.loggedIn ? null : "Claude Code 没有登录：运行 claude auth login";
    } catch (error) {
      return `Claude Code 用不了：${(error as Error).message.split("\n")[0]}`;
    }
  },
} satisfies Adapter;
