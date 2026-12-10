import type { Adapter, AgentLogEntry, SessionActivity } from "../../worker/agents.ts";
import { createReadStream } from "node:fs";
import { glob, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { zstdDecompressSync } from "node:zlib";

const sessionId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxBytes = 64 * 1024 * 1024;
const maxEntries = 500;

function activityText(item: any) {
  switch (item.type) {
    case "UserMessage":
    case "AgentMessage":
      return item.content
        ?.filter((part: any) => part.type === "text" || part.type === "Text")
        .map((part: any) => part.text)
        .join("\n");
    case "CommandExecution": {
      const command = Array.isArray(item.command) ? item.command.join(" ") : item.command;
      return Number.isInteger(item.exit_code) ? `${command}\n退出码 ${item.exit_code}` : command;
    }
    case "FileChange":
      return (
        Array.isArray(item.changes)
          ? item.changes.map(({ path }: { path: string }) => path)
          : Object.keys(item.changes ?? {})
      )
        .filter(Boolean)
        .join("\n");
    case "McpToolCall":
      return [item.server, item.tool].filter(Boolean).join(" / ");
    default:
      return undefined;
  }
}

const kinds: Record<string, SessionActivity["entries"][number]["kind"]> = {
  UserMessage: "user",
  AgentMessage: "assistant",
  CommandExecution: "command",
  FileChange: "file",
  McpToolCall: "tool",
};

async function readSessionActivity(
  id: string,
  home = process.env.CODEX_HOME || join(homedir(), ".codex"),
): Promise<SessionActivity | null> {
  if (!sessionId.test(id)) return null;
  const name = `rollout-*-${id}.jsonl`;
  for await (const relative of glob(
    [`sessions/**/${name}`, `archived_sessions/${name}`, `sessions/**/${name}.zst`, `archived_sessions/${name}.zst`],
    { cwd: home },
  )) {
    const path = join(home, relative);
    const { size } = await stat(path);
    if (size > maxBytes) throw new RangeError("会话记录超过读取上限");
    const lines = path.endsWith(".zst")
      ? zstdDecompressSync(await readFile(path), { maxOutputLength: maxBytes })
          .toString("utf8")
          .split("\n")
      : createInterface({
          input: createReadStream(path, { start: 0, end: Math.max(0, size - 1) }),
          crlfDelay: Infinity,
        });
    const turns = new Map();
    const entries: SessionActivity["entries"] = [];
    let total = 0;
    let first = true;
    for await (const line of lines) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        if (first) break;
        continue;
      }
      const { type, payload, timestamp } = record ?? {};
      if (first) {
        if (type !== "session_meta" || payload?.id !== id) break;
        first = false;
      }
      if (type !== "event_msg") continue;
      if (payload?.type === "task_started") {
        turns.set(payload.turn_id, payload.turn_attribution?.turn_trigger);
      }
      if (payload?.type !== "item_completed" || !payload.item) continue;
      const text = activityText(payload.item);
      if (!text) continue;
      const source = turns.get(payload.turn_id);
      entries[total % maxEntries] = {
        at: timestamp,
        kind: kinds[payload.item.type],
        source: source === "exec" ? "CLI" : source === "user" ? "交互会话" : undefined,
        text: text.length > 4000 ? `${text.slice(0, 4000)}…` : text,
      };
      total++;
    }
    if (!first && total) {
      const start = total > maxEntries ? total % maxEntries : 0;
      return { entries: [...entries.slice(start), ...entries.slice(0, start)], omitted: total - entries.length };
    }
    if (!first) return { entries: [], omitted: 0 };
  }
  return null;
}

const changeLabels: Record<string, string> = { add: "新增", update: "修改", delete: "删除" };

function logEntry(
  line: string,
  files: Map<string, Set<string>>,
  commands: Map<string, Extract<AgentLogEntry, { kind: "command" }>>,
): AgentLogEntry | undefined {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (!event) return;
  const { type, item } = event;
  if (type === "turn.started") return { kind: "status", text: "Codex 开始执行" };
  if (type === "turn.completed") return { kind: "status", text: "Codex 执行完成" };
  if (type === "turn.failed" || type === "error") return { kind: "error", text: "Codex 报告执行错误，详情见轮次结果" };
  if (type === "item.completed" && item?.type === "agent_message" && typeof item.text === "string")
    return { kind: "message", text: item.text.split("\n```agent-autoloop")[0] };
  if (item?.type === "command_execution" && ["item.started", "item.updated", "item.completed"].includes(type)) {
    const previous = commands.get(item.id);
    const entry: Extract<AgentLogEntry, { kind: "command" }> = previous ?? {
      kind: "command",
      id: item.id,
      running: false,
      failed: false,
      exitCode: null,
    };
    if (typeof item.command === "string") entry.command = item.command;
    if (typeof item.aggregated_output === "string") {
      const output = item.aggregated_output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").trimEnd();
      const clipped = (output as string).slice(0, 16000);
      entry.output = clipped;
      entry.outputClipped = output.length > clipped.length;
    }
    entry.running = type !== "item.completed";
    entry.failed = item.status === "failed" || (Number.isInteger(item.exit_code) && item.exit_code !== 0);
    entry.exitCode = Number.isInteger(item.exit_code) ? item.exit_code : null;
    if (typeof item.id === "string") commands.set(item.id, entry);
    if (!previous) return entry;
    return;
  }
  if (item?.type === "mcp_tool_call" && ["item.started", "item.completed"].includes(type)) {
    const name = [item.server, item.tool].filter(Boolean).join(" / ");
    return {
      kind: "tool",
      text: `${type === "item.started" ? "调用工具" : "工具调用结束"} · ${name}${item.status === "failed" ? " · 失败" : ""}`,
    };
  }
  if (item?.type === "web_search" && type === "item.completed")
    return { kind: "tool", text: `网页搜索 · ${item.query ?? ""}` };
  if (item?.type === "file_change" && type === "item.completed" && Array.isArray(item.changes)) {
    const changes = (item.changes as { path: string; kind: string }[]).filter(({ path }) => typeof path === "string");
    if (item.status === "completed") {
      for (const { path, kind } of changes) {
        if (!files.has(path)) files.set(path, new Set());
        files.get(path)!.add(changeLabels[kind] ?? "变更");
      }
    }
    return {
      kind: "file",
      text: [
        item.status === "failed" ? "文件变更失败" : "文件变更",
        ...changes.map(({ path, kind }) => `${changeLabels[kind] ?? "变更"} · ${path}`),
      ].join("\n"),
    };
  }
}

export const codexPresentation: NonNullable<Adapter["presentation"]> = {
  name: "Codex",
  icon: new URL("./icon.png", import.meta.url),
  resume: true,
  desktopHandoff: true,
  terminalCommand: (id) => (sessionId.test(id) ? `codex resume -- ${id}` : null),
  sessionActivity: readSessionActivity,
  logDecoder() {
    const commands = new Map<string, Extract<AgentLogEntry, { kind: "command" }>>();
    return (line, files) => logEntry(line, files, commands);
  },
  legacyLog: (command) => /^exec '[^'\n]*\bcodex' 'exec' (?:'resume' )?'--json'(?: |$)/im.test(command),
};
