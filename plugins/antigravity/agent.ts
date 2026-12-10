import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { findProgram, tail, type Adapter, type AgentLogEntry } from "../../worker/agents.ts";
import {
  antigravitySessionId as sessionId,
  formatAntigravityTool,
  readAntigravitySessionActivity,
} from "./session-activity.ts";

const executable = () => findProgram("agy", () => [join(homedir(), ".local", "bin", "agy")]);
const schema = JSON.stringify({ type: "object", properties: { message: { type: "string" } }, required: ["message"] });

function eventOf(line: string) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function readOnlySettings(contextFile: string) {
  if (/[()*]/.test(contextFile)) throw new Error("Antigravity 的轮次资料路径含权限规则特殊字符");
  return JSON.stringify({
    allowNonWorkspaceAccess: false,
    toolPermission: "request-review",
    permissions: {
      allow: [`read_file(${contextFile})`],
      deny: [
        "write_file(*)",
        "command(*)",
        "unsandboxed(*)",
        "mcp(*)",
        "read_url(*)",
        "execute_url(*)",
        "download_url(*)",
      ],
    },
  });
}

function addDirArgs(turn: Parameters<Adapter["command"]>[0]) {
  const dirs = [...new Set([turn.folder, ...(turn.writableRoots ?? [])].filter(Boolean))];
  return dirs.flatMap((dir) => ["--add-dir", dir]);
}

function accessArgs(turn: Parameters<Adapter["command"]>[0]) {
  if (turn.access === "read") {
    return ["--sandbox", "--disable-slash-commands", "--settings", readOnlySettings(turn.contextFile)];
  }
  if (turn.access === "edit") {
    return ["--mode", "accept-edits", ...addDirArgs(turn)];
  }
  return ["--dangerously-skip-permissions", ...addDirArgs(turn)];
}

export default {
  planApproval: true,
  presentation: {
    name: "Antigravity",
    icon: new URL("./icon.png", import.meta.url),
    resume: true,
    sessionActivity: readAntigravitySessionActivity,
    terminalCommand: (id) => (sessionId.test(id) ? `agy --conversation ${id}` : null),
    logDecoder() {
      const messages = new Map<number, Extract<AgentLogEntry, { text: string }>>();
      const commands = new Map<number, Extract<AgentLogEntry, { kind: "command" }>>();
      return (line, files) => {
        const event = eventOf(line);
        if (event?.event === "init") return { kind: "status", text: "Antigravity 开始执行" };
        if (event?.event === "result")
          return event.result?.status === "SUCCESS"
            ? { kind: "status", text: "Antigravity 执行完成" }
            : { kind: "error", text: "Antigravity 报告执行错误，详情见轮次结果" };
        const step = event?.event === "step_update" && event.step_update;
        if (!step || !Number.isSafeInteger(step.step_index)) return;
        const index = step.step_index as number;
        if (step.step_type === "agent_response") {
          if (typeof step.text_delta === "string") {
            const known = messages.get(index);
            if (known) {
              known.text = (known.text + step.text_delta).slice(0, 16000);
              if (step.state === "DONE") {
                const parsed = eventOf(known.text.trim());
                if (typeof parsed?.message === "string") known.text = parsed.message.slice(0, 16000);
              }
              return;
            }
            let text = step.text_delta.slice(0, 16000);
            if (step.state === "DONE") {
              const parsed = eventOf(text.trim());
              if (typeof parsed?.message === "string") text = parsed.message.slice(0, 16000);
            }
            const entry = { kind: "message" as const, text };
            messages.set(index, entry);
            return entry;
          }
          if (step.state === "DONE" && !messages.has(index) && typeof step.duration_seconds === "number") {
            const seconds =
              step.duration_seconds >= 10 ? Math.round(step.duration_seconds) : step.duration_seconds.toFixed(1);
            const tokens =
              typeof step.usage?.thinking_tokens === "number" && step.usage.thinking_tokens > 0
                ? `, ${step.usage.thinking_tokens} tokens`
                : "";
            return { kind: "status", text: `Thought for ${seconds}s${tokens}` };
          }
          return;
        }
        if (step.step_type !== "tool") return;
        const tool = step.tool_info?.name ?? step.tool_name;
        if (tool !== "run_command") {
          if (step.state !== "DONE") return;
          const formatted = formatAntigravityTool(
            typeof tool === "string" ? tool : "未知工具",
            step.tool_info?.parameters as Record<string, unknown> | undefined,
          );
          if (formatted.filePath && formatted.change && !step.tool_info?.error) {
            if (!files.has(formatted.filePath)) files.set(formatted.filePath, new Set());
            files.get(formatted.filePath)!.add(formatted.change);
          }
          const suffix = step.tool_info?.error ? " · 失败" : "";
          const kind = formatted.kind === "command" ? "tool" : formatted.kind;
          return { kind, text: `${formatted.text}${suffix}` };
        }
        const previous = commands.get(index);
        const entry: Extract<AgentLogEntry, { kind: "command" }> = previous ?? {
          kind: "command",
          id: String(index),
          running: true,
          failed: false,
          exitCode: null,
        };
        if (typeof step.tool_info?.parameters?.CommandLine === "string")
          entry.command = step.tool_info.parameters.CommandLine;
        if (typeof step.tool_info?.output === "string") {
          const output = step.tool_info.output as string;
          entry.output = output.slice(0, 16000);
          entry.outputClipped = output.length > entry.output.length;
        }
        entry.running = step.state === "ACTIVE";
        entry.failed = Boolean(step.tool_info?.error);
        commands.set(index, entry);
        return previous ? undefined : entry;
      };
    },
  },
  command(turn) {
    if (turn.resume && !sessionId.test(turn.resume)) throw new Error("Antigravity 会话 ID 无效");
    const prompt =
      turn.access === "read"
        ? "本轮仅做只读核对。命令行已经包含完整提示。只读取完成本轮目标所需的资料，跳过提测、分支和交付相关步骤。遇到无关资料或读权限不足时，按已有证据给出结论。把最终回复写入结构化结果的 message 字段。\n\n" +
          turn.prompt
        : turn.prompt;
    return [
      executable(),
      ...accessArgs(turn),
      ...(turn.resume ? ["--conversation", turn.resume] : []),
      ...(turn.model ? ["--model", turn.model] : []),
      ...(turn.effort ? ["--effort", turn.effort] : []),
      "--output-format",
      "stream-json",
      "--json-schema",
      schema,
      "--print",
      prompt,
    ];
  },
  read(stdout, code, stderr) {
    let session: string | undefined;
    let model: string | undefined;
    let started = false;
    let result;
    for (const line of stdout.split("\n")) {
      const event = eventOf(line);
      if (event?.event === "init") {
        if (sessionId.test(event.conversation_id ?? "")) session = event.conversation_id;
        if (typeof event.init?.model === "string" && event.init.model.trim()) model = event.init.model.trim();
      }
      if (event?.event === "step_update" && event.step_update) started = true;
      if (event?.event === "result") result = event.result;
    }
    if (result && sessionId.test(result.conversation_id ?? "")) session = result.conversation_id;
    const observed = { session, ...(model && { model }), started };
    if (!result) return code === null ? observed : { ...observed, error: tail(stderr) || "Antigravity 未返回本轮结果" };
    if (result.status !== "SUCCESS" || (code !== null && code !== 0)) {
      return {
        ...observed,
        finished: true,
        error:
          tail(typeof result.error === "string" ? result.error : stderr) ||
          `Antigravity 执行失败（${result.status ?? "未知状态"}）`,
      };
    }
    const usage = result.usage;
    const message =
      result.structured_output?.message ??
      (typeof result.response === "string" ? eventOf(result.response)?.message : undefined);
    const denied = Array.isArray(result.denied_actions) && result.denied_actions.length > 0;
    return {
      ...observed,
      started: true,
      finished: true,
      ...(typeof message === "string" && message.trim()
        ? { text: message }
        : {
            error: denied ? "Antigravity 工具请求被拒绝，未完成本轮" : "Antigravity 没有留下结构化回复",
          }),
      ...(usage && {
        sessionUsage: { input: usage.input_tokens, output: usage.output_tokens, cached: usage.cache_read_tokens },
      }),
    };
  },
  check() {
    try {
      execFileSync(executable(), ["--version"], { timeout: 8000, stdio: "ignore" });
      return null;
    } catch {
      return "Antigravity CLI 不可用，请检查 agy 安装";
    }
  },
} satisfies Adapter;
