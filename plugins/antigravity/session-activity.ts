import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { SessionActivity } from "../../worker/agents.ts";

const maxBytes = 64 * 1024 * 1024;
const maxEntries = 500;
const maxText = 4000;
export const antigravitySessionId = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/;

function unquoteArg(value: unknown): string {
  if (typeof value !== "string") return "";
  try {
    const parsed = JSON.parse(value);
    if (typeof parsed === "string") return parsed;
  } catch {}
  return value;
}

function clipDiffLines(lines: string[], maxLines = 80, maxChars = 4000): string {
  const out: string[] = [];
  let chars = 0;
  for (const line of lines) {
    if (out.length >= maxLines || chars + line.length + 1 > maxChars) {
      out.push(`… 其余 ${lines.length - out.length} 行已省略`);
      break;
    }
    out.push(line);
    chars += line.length + 1;
  }
  return out.join("\n");
}

function formatEditDiff(target: string, replacement: string): string {
  if (!target && !replacement) return "";
  const lines: string[] = ["@@ 变更内容 @@"];
  if (target) {
    for (const line of target.split("\n")) lines.push(`-${line}`);
  }
  if (replacement) {
    for (const line of replacement.split("\n")) lines.push(`+${line}`);
  }
  return clipDiffLines(lines);
}

function formatWriteDiff(content: string): string {
  if (!content) return "";
  const lines = ["@@ 新增内容 @@", ...content.split("\n").map((line) => `+${line}`)];
  return clipDiffLines(lines);
}

export function formatAntigravityTool(
  name: string,
  params: Record<string, unknown> | undefined,
): { kind: "command" | "file" | "tool"; text: string; filePath?: string; change?: "新增" | "修改" } {
  const str = (key: string) => unquoteArg(params?.[key]).trim();
  const raw = (key: string) => unquoteArg(params?.[key]);
  const base = (p: string) => (p ? basename(p) || p : "");
  if (name === "run_command") {
    return { kind: "command", text: str("CommandLine") || "run_command" };
  }
  if (name === "write_file" || name === "write_to_file") {
    const filePath = str("Path") || str("TargetFile");
    const diff = formatWriteDiff(raw("Content") || raw("CodeContent"));
    const header = filePath ? `新增 · ${filePath}` : name;
    return {
      kind: "file",
      text: diff ? `${header}\n${diff}` : header,
      filePath: filePath || undefined,
      change: "新增",
    };
  }
  if (name === "edit_file" || name === "replace_file_content") {
    const filePath = str("Path") || str("TargetFile");
    const diff = formatEditDiff(raw("Target") || raw("TargetContent"), raw("Replacement") || raw("ReplacementContent"));
    const header = filePath ? `修改 · ${filePath}` : name;
    return {
      kind: "file",
      text: diff ? `${header}\n${diff}` : header,
      filePath: filePath || undefined,
      change: "修改",
    };
  }
  if (name === "multi_replace_file_content") {
    const filePath = str("TargetFile") || str("Path");
    const chunks = Array.isArray(params?.ReplacementChunks)
      ? (params.ReplacementChunks as Record<string, unknown>[])
      : [];
    const lines: string[] = [];
    for (const chunk of chunks) {
      const target = typeof chunk?.TargetContent === "string" ? chunk.TargetContent : "";
      const replacement = typeof chunk?.ReplacementContent === "string" ? chunk.ReplacementContent : "";
      if (!target && !replacement) continue;
      lines.push("@@ 变更片段 @@");
      if (target) lines.push(...target.split("\n").map((line) => `-${line}`));
      if (replacement) lines.push(...replacement.split("\n").map((line) => `+${line}`));
    }
    const diff = lines.length ? clipDiffLines(lines) : "";
    const header = filePath ? `修改 · ${filePath}` : name;
    return {
      kind: "file",
      text: diff ? `${header}\n${diff}` : header,
      filePath: filePath || undefined,
      change: "修改",
    };
  }
  if (name === "read_file") {
    const target = base(str("Path"));
    return { kind: "tool", text: target ? `Explored ${target}` : "read_file" };
  }
  if (name === "list_dir") {
    const target = base(str("DirectoryPath"));
    return { kind: "tool", text: target ? `Listed ${target}` : "list_dir" };
  }
  if (name === "find_by_name") {
    const dir = base(str("SearchDirectory"));
    const pattern = str("Pattern") || "*";
    return { kind: "tool", text: dir ? `Found ${pattern} in ${dir}` : "find_by_name" };
  }
  if (name === "grep_search") {
    const dir = base(str("SearchPath"));
    const query = str("Query");
    return {
      kind: "tool",
      text: query && dir ? `Searched ${query} in ${dir}` : query ? `Searched ${query}` : "grep_search",
    };
  }
  if (name === "search_web") {
    const query = str("query");
    return { kind: "tool", text: query ? `Searched web · ${query}` : "search_web" };
  }
  if (name === "read_url_content") {
    const url = str("Url");
    return { kind: "tool", text: url ? `Read URL · ${url}` : "read_url_content" };
  }
  if (name === "call_mcp_tool") {
    const label = [str("ServerName"), str("ToolName")].filter(Boolean).join(" / ");
    return { kind: "tool", text: label ? `MCP · ${label}` : "call_mcp_tool" };
  }
  return { kind: "tool", text: name };
}

function finishText(message: string): string {
  try {
    const value = JSON.parse(message);
    if (typeof value === "string") return value;
    if (typeof value?.message === "string") return value.message;
  } catch {}
  return message;
}

function summarizeList(items: string[], maxItems = 3, maxItemLen = 40): string {
  const clip = (s: string) => (s.length > maxItemLen ? `${s.slice(0, maxItemLen)}…` : s);
  const head = items.slice(0, maxItems).map(clip).join(", ");
  return items.length > maxItems ? `${head} +${items.length - maxItems}` : head;
}

export function parseAntigravityTranscript(lines: Iterable<string>): SessionActivity {
  const entries: SessionActivity["entries"] = [];
  let total = 0;
  const add = (kind: SessionActivity["entries"][number]["kind"], text: unknown, at?: string) => {
    if (typeof text !== "string" || !text.trim()) return;
    entries[total % maxEntries] = {
      kind,
      text: text.length > maxText ? `${text.slice(0, maxText)}…` : text,
      source: "CLI",
      ...(at && { at }),
    };
    total++;
  };
  let pending: { group: "explore" | "command"; items: string[]; labels: string[]; at?: string } | null = null;
  const flush = () => {
    if (!pending) return;
    if (pending.items.length === 1) {
      add(pending.group === "command" ? "command" : "tool", pending.items[0], pending.at);
    } else if (pending.group === "command") {
      const header = `Ran ${pending.items.length} commands (${summarizeList(pending.items, 2, 36)})`;
      add("command", `${header}\n${pending.items.join("\n")}`, pending.at);
    } else {
      const allExplored = pending.items.every((text) => text.startsWith("Explored "));
      const header = allExplored
        ? `Explored ${pending.items.length} files (${summarizeList(pending.labels, 3, 36)})`
        : `Explored ${pending.items.length} items (${summarizeList(pending.labels, 3, 36)})`;
      add("tool", `${header}\n${pending.items.join("\n")}`, pending.at);
    }
    pending = null;
  };
  for (const line of lines) {
    let step;
    try {
      step = JSON.parse(line);
    } catch {
      continue;
    }
    const at = typeof step?.created_at === "string" ? step.created_at : undefined;
    if (step?.type === "USER_INPUT") {
      flush();
      add("user", step.content, at);
    }
    if (step?.type !== "PLANNER_RESPONSE") continue;
    if (typeof step.content === "string" && step.content.trim()) {
      flush();
      add("assistant", step.content, at);
    }
    for (const call of Array.isArray(step.tool_calls) ? step.tool_calls : []) {
      const name = call?.name;
      if (name === "finish") {
        if (typeof call.args?.message === "string" && call.args.message.trim()) {
          flush();
          add("assistant", finishText(call.args.message), at);
        }
      } else if (typeof name === "string" && /^[a-zA-Z0-9_.-]{1,128}$/.test(name)) {
        const formatted = formatAntigravityTool(name, call.args as Record<string, unknown> | undefined);
        const isExplore = formatted.kind === "tool" && /^(?:Explored|Listed|Found|Searched)\s/.test(formatted.text);
        if (formatted.kind === "command") {
          if (pending?.group !== "command") flush();
          pending ??= { group: "command", items: [], labels: [], at };
          pending.items.push(formatted.text);
        } else if (isExplore) {
          if (pending?.group !== "explore") flush();
          pending ??= { group: "explore", items: [], labels: [], at };
          pending.items.push(formatted.text);
          pending.labels.push(formatted.text.replace(/^Explored\s+/, ""));
        } else {
          flush();
          add(formatted.kind, formatted.text, at);
        }
      }
    }
  }
  flush();
  const start = total > maxEntries ? total % maxEntries : 0;
  return { entries: [...entries.slice(start), ...entries.slice(0, start)], omitted: total - entries.length };
}

export async function readAntigravitySessionActivity(id: string): Promise<SessionActivity | null> {
  if (!antigravitySessionId.test(id)) return null;
  try {
    const brain = await realpath(join(homedir(), ".gemini", "antigravity-cli", "brain"));
    const transcript = join(brain, id, ".system_generated", "logs", "transcript.jsonl");
    if ((await realpath(transcript)) !== transcript) return null;
    const file = await open(transcript, "r");
    try {
      const { size } = await file.stat();
      if (size > maxBytes) throw new RangeError("会话记录超过读取上限");
      const data = Buffer.alloc(size);
      let offset = 0;
      while (offset < size) {
        const { bytesRead } = await file.read(data, offset, size - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      return parseAntigravityTranscript(data.toString("utf8", 0, offset).split("\n"));
    } finally {
      await file.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
