// An agent is a process: give it a prompt, read its last message from what it prints. An adapter is what's different
// about one: its command line and how to read its output. `plugins/<use>/agent.ts`, in this install's folder first,
// then the ones that ship. Anything with a print mode needs no file at all: `use: "command"` with a command line in
// rules.json.
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { loadPlugin } from "../host/plugins.ts";
import { isSessionLink } from "../protocol/job.ts";
import type { Usage } from "../protocol/validate.ts";

export type { Usage } from "../protocol/validate.ts";
export type Access = "read" | "edit" | "full";
/** One launch of an agent. `resume` is the session to go on in, if any; otherwise `session` is a new id it may use. */
export type Turn = {
  prompt: string;
  session: string;
  resume: string | null;
  cwd: string;
  model?: string;
  effort?: string;
  access: Access;
  command?: string[];
  contextFile: string;
  folder: string;
  writableRoots?: string[];
};
export type Reading = {
  text?: string;
  session?: string;
  model?: string;
  /** What this launch used. */
  usage?: Usage;
  /** What the session has used so far, for amounts the program only gives that way. */
  sessionUsage?: Usage;
  error?: string;
  /** Its turn is over, though it may not have exited. */
  finished?: boolean;
  /** It has this turn's prompt, in a conversation that's there. From here on the work may be half done. */
  started?: boolean;
  /** The CLI selected another conversation when asked to resume the original. */
  resumeMismatch?: boolean;
};

export type AgentLogEntry =
  | { kind: "status" | "message" | "tool" | "file" | "error"; text: string }
  | {
      kind: "command";
      id?: string;
      command?: string;
      output?: string;
      outputClipped?: boolean;
      running: boolean;
      failed: boolean;
      exitCode: number | null;
    };
export type AgentLogDecoder = (line: string, files: Map<string, Set<string>>) => AgentLogEntry | undefined;
export type SessionActivity = {
  entries: { at?: string; source?: string; kind: "user" | "assistant" | "command" | "file" | "tool"; text: string }[];
  omitted: number;
};

export type Adapter = {
  /** Its command line for this turn. */
  command(turn: Turn): string[];
  /** What its output says so far. `code` is null while it's still running or when it died without saying. */
  read(stdout: string, code: number | null, stderr: string): Reading;
  /** Where a person can open this session. */
  link?(session: string): string;
  /** Read local conversation history for the sessions supplied by the hub. */
  history?(sessions: string[]): unknown;
  /** Allow the two approval phases only after the adapter can enforce both access levels. */
  planApproval?: boolean;
  /** Display capabilities are independent. Omitted and null return values are supported by the owner UI. */
  presentation?: {
    name: string;
    icon?: URL;
    resume?: boolean;
    desktopHandoff?: boolean;
    terminalCommand?(session: string): string | null;
    sessionActivity?(session: string): Promise<SessionActivity | null>;
    logDecoder?(): AgentLogDecoder;
    /** Validate the executable of a retained log written by an older Worker. */
    legacyLog?(command: string): boolean;
  };
  /** Whether it's installed and signed in: what's wrong, in words a person can act on, or nothing. */
  check?(): string | null;
};

export function describeAdapter(adapter?: Adapter, session?: string | null) {
  const presentation = adapter?.presentation;
  const appLink = session && adapter?.link?.(session);
  const safeAppLink = isSessionLink(appLink) ? appLink : null;
  return {
    name: presentation?.name ?? null,
    hasIcon: presentation?.icon?.protocol === "file:",
    sessionActivity: Boolean(presentation?.sessionActivity),
    structuredLog: Boolean(presentation?.logDecoder),
    canResume: Boolean(presentation?.resume),
    canOpenApp: Boolean(adapter?.link),
    desktopHandoff: Boolean(presentation?.desktopHandoff),
    canCopyTerminal: Boolean(presentation?.terminalCommand),
    canHandoff: Boolean(presentation?.desktopHandoff && safeAppLink),
    appLink: safeAppLink,
    terminalCommand: session ? (presentation?.terminalCommand?.(session) ?? null) : null,
  };
}

const adapters = new Map<string, Adapter>();

export async function adapterFor(use: string): Promise<Adapter> {
  const known = adapters.get(use);
  if (known) return known;
  const adapter = (await loadPlugin(use, "agent")) as Adapter;
  adapters.set(use, adapter);
  return adapter;
}

const found = new Map<string, string | null>();

/** Where a program is: on the login shell's PATH (launchd and systemd start with a bare one), or in one of these. */
export function findProgram(name: string, elsewhere: () => string[] = () => []) {
  if (!found.has(name)) {
    const shell = process.env.SHELL ?? "/bin/sh";
    let onPath: string | null = null;
    try {
      const printed = execFileSync(shell, ["-lc", `command -v ${name}`], {
        encoding: "utf8",
        timeout: 15_000,
        stdio: ["ignore", "pipe", "ignore"],
      });
      onPath = printed.trim().split("\n").at(-1) || null;
    } catch {}
    found.set(name, onPath ?? elsewhere().find(existsSync) ?? null);
  }
  const program = found.get(name);
  if (!program) throw new Error(`找不到 ${name}：先装好并登录`);
  return program;
}

/** The end of some output, for saying why something failed. */
export const tail = (text: string, length = 300) => text.trim().slice(-length);
