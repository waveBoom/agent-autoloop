// DeepSeek Harness: the user's own, using the bundled `dsh` CLI in DeepSeek Harness.app or on PATH.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { findProgram, tail, type Adapter, type AgentLogEntry } from "../../worker/agents.ts";

const PERMISSIONS = {
  read: "read-only",
  edit: "workspace-write",
  full: "danger-full-access",
} as const;

const IN_THE_APP = [
  "/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh",
  path.join(homedir(), "Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh"),
];

const SESSION_ID = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,127}$/;
const CREDENTIALS_PATCH = fileURLToPath(new URL("./credentials-patch.yml", import.meta.url));

function eventOf(line: string) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function patchArgs(): string[] {
  const args: string[] = [];
  if (existsSync(CREDENTIALS_PATCH)) args.push("--patch", CREDENTIALS_PATCH);
  const desktopPatch = path.join(homedir(), ".dsh", "profiles", "desktop", "cordis.patch.yml");
  if (existsSync(desktopPatch)) args.push("--patch", desktopPatch);
  return args;
}

function addDirArgs(turn: Parameters<Adapter["command"]>[0]): string[] {
  if (turn.access === "read") return [];
  const dirs = [...new Set([turn.folder, ...(turn.writableRoots ?? [])].filter(Boolean))];
  return dirs.flatMap((dir) => ["--add-dir", dir]);
}

function usageOf(raw: any) {
  if (!raw || typeof raw !== "object") return undefined;
  const input = raw.inputTokens ?? raw.input_tokens ?? 0;
  const output = raw.outputTokens ?? raw.output_tokens ?? 0;
  const cached =
    raw.cacheReadTokens ?? raw.cachedInputTokens ?? raw.cached_input_tokens ?? raw.cacheReadInputTokens ?? 0;
  if (typeof input !== "number" || typeof output !== "number") return undefined;
  return { input, output, ...(typeof cached === "number" && cached > 0 ? { cached } : {}) };
}

export default {
  planApproval: true,
  presentation: {
    name: "DeepSeek Harness",
    icon: new URL("./icon.png", import.meta.url),
    resume: true,
    terminalCommand: (session) => (SESSION_ID.test(session) ? `dsh tui --resume ${session}` : null),
    logDecoder() {
      return (line, _files): AgentLogEntry | undefined => {
        const event = eventOf(line);
        if (!event || typeof event !== "object") return undefined;
        if (event.type === "status") {
          if (event.phase === "turn_start") return { kind: "status", text: "DeepSeek Harness 开始执行" };
          return undefined;
        }
        if (event.type === "final") {
          if (event.reason?.kind === "error") {
            const msg = String(event.reason?.error?.message ?? "DeepSeek Harness 执行失败");
            return { kind: "error", text: msg };
          }
          const text = typeof event.text === "string" ? event.text.trim() : "";
          return text
            ? { kind: "message", text: text.slice(0, 16000) }
            : { kind: "status", text: "DeepSeek Harness 执行完成" };
        }
        return undefined;
      };
    },
  },
  command: (turn) => {
    if (turn.resume && !SESSION_ID.test(turn.resume)) throw new Error("DeepSeek Harness 会话 ID 无效");
    return [
      findProgram("dsh", () => IN_THE_APP),
      "headless",
      ...patchArgs(),
      "--json",
      "--approval-policy",
      "never",
      "--permission-mode",
      PERMISSIONS[turn.access],
      ...addDirArgs(turn),
      ...(turn.resume ? ["--session-id", turn.resume] : []),
      turn.prompt,
    ];
  },
  read(stdout, code, stderr) {
    let session: string | undefined;
    let model: string | undefined;
    let started = false;
    let finalEvent: any;
    let usage: { input: number; output: number; cached?: number } | undefined;

    for (const line of stdout.split("\n")) {
      const event = eventOf(line);
      if (!event || typeof event !== "object") continue;
      if (typeof event.sessionId === "string" && SESSION_ID.test(event.sessionId)) session = event.sessionId;
      if (typeof event.model === "string" && event.model.trim()) model = event.model.trim();
      if (event.type === "status" && event.phase === "turn_start") started = true;
      if (event.type === "status" && event.phase === "step_end") {
        const stepUsage = usageOf(event.usage);
        if (stepUsage) {
          usage = usage
            ? {
                input: usage.input + stepUsage.input,
                output: usage.output + stepUsage.output,
                ...((usage.cached ?? 0) + (stepUsage.cached ?? 0) > 0
                  ? { cached: (usage.cached ?? 0) + (stepUsage.cached ?? 0) }
                  : {}),
              }
            : stepUsage;
        }
      }
      if (event.type === "final") {
        finalEvent = event;
        usage = usageOf(event.usage) ?? usage;
      }
    }

    const observed = {
      ...(session && { session }),
      ...(model && { model }),
      ...(started && { started }),
    };

    if (!finalEvent) {
      return code === null ? observed : { ...observed, error: tail(stderr) || "DeepSeek Harness 未返回本轮结果" };
    }
    if (finalEvent.reason?.kind === "error" || (code !== null && code !== 0)) {
      const error =
        String(finalEvent.reason?.error?.message ?? "").split("\n")[0] || tail(stderr) || "DeepSeek Harness 执行失败";
      return { ...observed, finished: true, error };
    }
    const text = String(finalEvent.text ?? "");
    return {
      ...observed,
      started: true,
      finished: true,
      text,
      ...(usage && { usage }),
    };
  },
  check() {
    try {
      findProgram("dsh", () => IN_THE_APP);
      return null;
    } catch (error) {
      return `DeepSeek Harness 用不了：${(error as Error).message.split("\n")[0]}`;
    }
  },
} satisfies Adapter;
