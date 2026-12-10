import { open, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, sep } from "node:path";
import type { SessionActivity } from "../../worker/agents.ts";

const maxBytes = 64 * 1024 * 1024;
const maxEntries = 500;
const maxText = 4000;
export const claudeSessionId = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/;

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

function formatEditDiff(oldText: string, newText: string): string {
  if (!oldText && !newText) return "";
  const lines: string[] = ["@@ 变更内容 @@"];
  if (oldText) {
    for (const line of oldText.split("\n")) lines.push(`-${line}`);
  }
  if (newText) {
    for (const line of newText.split("\n")) lines.push(`+${line}`);
  }
  return clipDiffLines(lines);
}

function formatWriteDiff(content: string): string {
  if (!content) return "";
  const lines = ["@@ 新增内容 @@", ...content.split("\n").map((line) => `+${line}`)];
  return clipDiffLines(lines);
}

export function formatClaudeTool(
  name: string,
  input: Record<string, unknown> | undefined,
): { kind: "command" | "file" | "tool"; text: string; filePath?: string; change?: "新增" | "修改" } {
  const str = (key: string) => (typeof input?.[key] === "string" ? (input[key] as string).trim() : "");
  const raw = (key: string) => (typeof input?.[key] === "string" ? (input[key] as string) : "");
  const base = (p: string) => (p ? basename(p) || p : "");

  if (name === "Bash") {
    return { kind: "command", text: str("command") || "Bash" };
  }
  if (name === "Read") {
    const file = str("file_path") || str("path");
    return { kind: "tool", text: file ? `Explored ${base(file)}` : "Explored file" };
  }
  if (name === "Glob") {
    const pattern = str("pattern");
    return { kind: "tool", text: pattern ? `Found ${pattern}` : "Found files" };
  }
  if (name === "Grep") {
    const pattern = str("pattern");
    return { kind: "tool", text: pattern ? `Searched ${pattern}` : "Searched files" };
  }
  if (name === "Edit" || name === "NotebookEdit") {
    const filePath = str("file_path") || str("notebook_path");
    const diff = formatEditDiff(raw("old_string"), raw("new_string") || raw("new_source"));
    const header = filePath ? `修改 · ${filePath}` : "修改文件";
    return {
      kind: "file",
      text: diff ? `${header}\n${diff}` : header,
      filePath: filePath || undefined,
      change: "修改",
    };
  }
  if (name === "MultiEdit") {
    const filePath = str("file_path");
    const edits = Array.isArray(input?.edits) ? input.edits : [];
    const lines: string[] = [];
    for (const item of edits) {
      if (!item || typeof item !== "object") continue;
      const oldStr =
        typeof (item as Record<string, unknown>).old_string === "string"
          ? ((item as Record<string, unknown>).old_string as string)
          : "";
      const newStr =
        typeof (item as Record<string, unknown>).new_string === "string"
          ? ((item as Record<string, unknown>).new_string as string)
          : "";
      if (!oldStr && !newStr) continue;
      lines.push("@@ 变更内容 @@");
      if (oldStr) for (const l of oldStr.split("\n")) lines.push(`-${l}`);
      if (newStr) for (const l of newStr.split("\n")) lines.push(`+${l}`);
    }
    const diff = lines.length ? clipDiffLines(lines) : "";
    const header = filePath ? `修改 · ${filePath}` : "修改文件";
    return {
      kind: "file",
      text: diff ? `${header}\n${diff}` : header,
      filePath: filePath || undefined,
      change: "修改",
    };
  }
  if (name === "Write") {
    const filePath = str("file_path");
    const diff = formatWriteDiff(raw("content"));
    const header = filePath ? `新增 · ${filePath}` : "写入文件";
    return {
      kind: "file",
      text: diff ? `${header}\n${diff}` : header,
      filePath: filePath || undefined,
      change: "新增",
    };
  }
  if (name === "WebSearch") {
    const query = str("query");
    return { kind: "tool", text: query ? `网页搜索 · ${query}` : "网页搜索" };
  }
  if (name === "WebFetch") {
    const url = str("url");
    return { kind: "tool", text: url ? `读取网页 · ${url}` : "读取网页" };
  }
  return { kind: "tool", text: name };
}

function summarizeList(items: string[], maxItems = 3, maxItemLen = 40): string {
  const clip = (s: string) => (s.length > maxItemLen ? `${s.slice(0, maxItemLen)}…` : s);
  const head = items.slice(0, maxItems).map(clip).join(", ");
  return items.length > maxItems ? `${head} +${items.length - maxItems}` : head;
}

function userTextOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block && typeof block === "object" && (block as { type?: unknown }).type === "text")
    .map((block) => (typeof (block as { text?: unknown }).text === "string" ? (block as { text: string }).text : ""))
    .filter(Boolean)
    .join("\n");
}

export function parseClaudeTranscript(lines: Iterable<string>): SessionActivity {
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
    let record: any;
    try {
      record = JSON.parse(line);
    } catch {
      continue;
    }
    if (!record || typeof record !== "object") continue;
    const at = typeof record.timestamp === "string" ? record.timestamp : undefined;

    if (record.type === "user" && !record.isMeta) {
      const text = userTextOf(record.message?.content);
      if (text.trim()) {
        flush();
        add("user", text, at);
      }
      continue;
    }

    if (record.type !== "assistant") continue;
    const blocks = Array.isArray(record.message?.content) ? record.message.content : [];
    for (const block of blocks) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
        flush();
        add("assistant", block.text, at);
      } else if (
        block.type === "tool_use" &&
        typeof block.name === "string" &&
        /^[a-zA-Z0-9_.:-]{1,128}$/.test(block.name)
      ) {
        const formatted = formatClaudeTool(block.name, block.input as Record<string, unknown> | undefined);
        const isExplore = formatted.kind === "tool" && /^(?:Explored|Found|Searched)\s/.test(formatted.text);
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

export async function readClaudeSessionActivity(id: string): Promise<SessionActivity | null> {
  if (!claudeSessionId.test(id)) return null;
  const configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  let projectsRoot: string;
  try {
    projectsRoot = await realpath(join(configDir, "projects"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  let projectDirs;
  try {
    projectDirs = await readdir(projectsRoot, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }

  const rootPrefix = projectsRoot.endsWith(sep) ? projectsRoot : `${projectsRoot}${sep}`;
  for (const dir of projectDirs) {
    if (!dir.isDirectory()) continue;
    const candidate = join(projectsRoot, dir.name, `${id}.jsonl`);
    let resolved: string;
    try {
      resolved = await realpath(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (!resolved.startsWith(rootPrefix) || resolved !== candidate) return null;

    const file = await open(resolved, "r");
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
      return parseClaudeTranscript(data.toString("utf8", 0, offset).split("\n"));
    } finally {
      await file.close();
    }
  }
  return null;
}
