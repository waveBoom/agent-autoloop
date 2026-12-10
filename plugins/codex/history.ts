import { globSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { zstdDecompressSync } from "node:zlib";

type Message = { role: "user" | "assistant"; text: string };

function readCodexLines(id: string) {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return null;
  const cwd = process.env.CODEX_HOME || path.join(homedir(), ".codex");
  const pattern = `rollout-*-${id}.jsonl`;
  const file = globSync(
    [
      `sessions/**/${pattern}`,
      `archived_sessions/${pattern}`,
      `sessions/**/${pattern}.zst`,
      `archived_sessions/${pattern}.zst`,
    ],
    { cwd },
  )[0];
  if (!file) return null;
  const data = readFileSync(path.join(cwd, file));
  return (file.endsWith(".zst") ? zstdDecompressSync(data) : data).toString("utf8").trimEnd().split("\n");
}

export function codexModel(id: string): string | undefined {
  try {
    const lines = readCodexLines(id);
    if (!lines) return undefined;
    let model: string | undefined;
    for (const line of lines.slice(1)) {
      if (!line.trim()) continue;
      try {
        const { type, payload } = JSON.parse(line);
        if (type === "turn_context" && typeof payload?.model === "string" && payload.model.trim()) {
          model = payload.model.trim();
        }
      } catch {}
    }
    return model;
  } catch {
    return undefined;
  }
}

export function codexHistory(sessions: string[]) {
  return sessions.map((id) => {
    const messages: Message[] = [];
    try {
      const lines = readCodexLines(id);
      if (!lines) return { id, status: "missing", messages };
      const meta = JSON.parse(lines[0]);
      if (meta.type !== "session_meta" || meta.payload?.id !== id) return { id, status: "missing", messages };
      let incomplete = false;
      for (const line of lines.slice(1)) {
        if (!line.trim()) continue;
        try {
          const { type, payload } = JSON.parse(line);
          if (type !== "response_item" || payload?.type !== "message") continue;
          const { role, content } = payload;
          if ((role !== "user" && role !== "assistant") || !Array.isArray(content)) continue;
          const text = content
            .map((part) => (typeof part?.text === "string" ? part.text : ""))
            .filter(Boolean)
            .join("\n");
          if (text) messages.push({ role, text });
        } catch {
          incomplete = true;
        }
      }
      return { id, status: incomplete ? "incomplete" : messages.length ? "available" : "missing", messages };
    } catch {
      return { id, status: "unreadable", messages };
    }
  });
}
