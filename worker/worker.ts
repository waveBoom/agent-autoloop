// The worker: on a machine that nothing can reach, it keeps coming to the hub for work and starts an agent for each
// job. An agent runs detached, in its own process group, writing to files, so the worker can stop and come back and
// find it still going, or finished. A job is saved before anything slow happens; a result is saved before it's handed
// in and stays until the hub has taken it.
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { HubError, type Hub } from "../protocol/client.ts";
import { HOME } from "../host/home.ts";
import { requiresOriginalSession, type Job } from "../protocol/job.ts";
import { addUsage, type Notice, type Result } from "../protocol/validate.ts";
import { adapterFor, type Adapter, type Reading, type Turn, type Usage } from "./agents.ts";
import { promptFor, readMessage, repairPrompt, resultFrom } from "./contract.ts";
import { forgetOldUsage, loadUsage, saveUsage, usageDelta } from "./usage.ts";
import { checkWorktrees, mergeTestCandidate, publishTestCandidate } from "./worktrees.ts";
import { prepareIssueWorktrees } from "./prepare-worktrees.ts";

const RUNS = path.join(HOME, "worker", "runs");
const NOTHING: Usage = { input: 0, output: 0, cached: 0, cost: 0 };
const TIMEOUT_MINUTES = 180;
/** A reader of the turn's end that doesn't exit is given this long. */
const GRACE = 30_000;
/** A process told to stop is given this long. */
const STOP_GRACE = 10_000;
const SESSION_WAIT = 300_000;
const SESSION_WAIT_ERROR = "等待 5 分钟后原会话仍被占用。关闭占用该会话的窗口后重试。";
const REPAIRS = 2;
const KEEP_DAYS = 14;
/** A worker can run for months, so clearing can't wait for it to start again. */
const TIDY_EVERY = 60 * 60_000;
const WAIT = 50;
const PAUSE = 30_000;
const UNREACHABLE = 10 * 60_000;
const TELL_TRIES = 5;
/** Enough of a long output to find what's at either end of it, while it runs. */
const HEAD = 64 * 1024;
const TAIL = 1024 * 1024;

type Entry = {
  run: number;
  token: string;
  attempt: number;
  job: Job;
  dir: string;
  prompt: string;
  turn: number;
  session: string;
  model?: string;
  resume: string | null;
  repairs: number;
  triedFresh: boolean;
  resumeWait?: { since: number; nextAt?: number };
  usage?: Usage;
  usageBaseline?: Usage;
  pid?: number;
  launchedAt?: number;
  finishedAt?: number;
  told?: string;
  toldModel?: string;
  stopping?: number;
  why?: "cancel" | "timeout" | "finished" | "session-timeout";
  result?: Result;
};
export type WorkerHub = Pick<Hub, "work" | "started" | "result">;
export type WorkerOptions = {
  hub: WorkerHub;
  name: string;
  capacity?: number;
  log?: (line: string) => void;
  /** Run when the hub can't be reached for ten minutes, with {text} in it: nothing else can tell the owner then. */
  unreachable?: string[];
  wait?: number;
  now?: () => number;
};

function save(entry: Entry) {
  const file = path.join(entry.dir, "entry.json");
  writeFileSync(`${file}.tmp`, JSON.stringify(entry), { mode: 0o600 });
  renameSync(`${file}.tmp`, file);
}

function entryPrompt(entry: Entry) {
  const file = path.join(entry.dir, "context.json");
  let profile: string | undefined;
  if (entry.job.context.events.some(({ source }) => source === "octo-issue")) {
    const config = process.env.AGENT_AUTOLOOP_OCTO_COLLECTOR_CONFIG ?? path.join(HOME, "octo-collector.json");
    try {
      const value = JSON.parse(readFileSync(config, "utf8")).profile;
      if (typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value)) profile = value;
    } catch {
      // The collected issue data remains usable without an optional profile.
    }
  }
  return promptFor(entry.job, file, profile);
}

/** How far a launch took its session's total. One that didn't go on in that session started it from nothing. */
function sessionRise(entry: Entry, { session, sessionUsage }: Reading) {
  if (!session || !sessionUsage) return;
  saveUsage(entry.job.agent.use, session, sessionUsage);
  return usageDelta(sessionUsage, session === entry.resume ? entry.usageBaseline : NOTHING);
}

/** What the agent's environment gets: never the hub's secrets, and nothing of a session the worker itself may be in. */
function agentEnvironment(entry: Entry) {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(AGENT_AUTOLOOP_|CLAUDECODE$|CLAUDE_CODE_|CODEX_(?!HOME$))/.test(name)) continue;
    env[name] = value;
  }
  return {
    ...env,
    AGENT_AUTOLOOP_HOME: HOME,
    AGENT_AUTOLOOP_RUN: String(entry.run),
    AGENT_AUTOLOOP_CONTEXT: path.join(entry.dir, "context.json"),
  };
}

const files = (entry: Entry) => ({
  out: path.join(entry.dir, `stdout-${entry.turn}.log`),
  err: path.join(entry.dir, `stderr-${entry.turn}.log`),
  exit: path.join(entry.dir, `exit-${entry.turn}`),
  command: path.join(entry.dir, `command-${entry.turn}.sh`),
});
const quoted = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;
const marker = (entry: Entry) => `agent-autoloop-run:${entry.run}:${entry.attempt}:${entry.turn}`;

/** Whether the run's process is still going: false when it is gone, null when we could not look. */
function alive(entry: Entry): boolean | null {
  if (!entry.pid) return false;
  try {
    const command = execFileSync("ps", ["-p", String(entry.pid), "-o", "command="], { encoding: "utf8" });
    return command.includes(marker(entry));
  } catch (error) {
    // A process that is gone makes ps exit with status 1; anything else (EPERM, EACCES, a spawn
    // failure) means we could not look, which is not the same as it being gone.
    const status = (error as { status?: number | null }).status;
    if (status === 1) return false;
    return null;
  }
}

function signal(entry: Entry, name: NodeJS.Signals) {
  try {
    if (entry.pid) process.kill(-entry.pid, name);
  } catch {}
}

/** Whether anything in the run's group is still going, null when we could not look. */
function groupAlive(entry: Entry): boolean | null {
  // The wrapper can die before a child; zombies have already stopped and only their parent can reap them.
  try {
    return execFileSync("ps", ["-ax", "-o", "pgid=", "-o", "stat="], { encoding: "utf8" })
      .trim()
      .split("\n")
      .some((line) => {
        const [group, state] = line.trim().split(/\s+/);
        return Number(group) === entry.pid && !state.startsWith("Z");
      });
  } catch {
    return null;
  }
}

function snapshot(file: string) {
  if (!existsSync(file)) return "";
  const size = statSync(file).size;
  if (size <= HEAD + TAIL) return readFileSync(file, "utf8");
  const fd = openSync(file, "r");
  try {
    const head = Buffer.alloc(HEAD);
    const end = Buffer.alloc(TAIL);
    readSync(fd, head, 0, HEAD, 0);
    readSync(fd, end, 0, TAIL, size - TAIL);
    return `${head.toString("utf8")}\n${end.toString("utf8")}`;
  } finally {
    closeSync(fd);
  }
}

export function createWorker({
  hub,
  name,
  capacity = 2,
  log = () => {},
  unreachable,
  wait = WAIT,
  now = Date.now,
}: WorkerOptions) {
  let claim = randomUUID();
  let unreachableSince: number | null = null;
  let told = false;
  let tries = 0;
  let blind = false;
  let tidied = -Infinity;
  const said = new Set<string>();
  /** Trouble that lasts comes round every second, and once in the log will do. */
  const sayOnce = (line: string) => {
    if (!said.has(line)) log(line);
    said.add(line);
  };
  mkdirSync(RUNS, { recursive: true, mode: 0o700 });

  const entries = () =>
    readdirSync(RUNS).flatMap((id) => {
      try {
        return [JSON.parse(readFileSync(path.join(RUNS, id, "entry.json"), "utf8")) as Entry];
      } catch {
        return [];
      }
    });

  /** Starts a turn of the agent: a process that outlives this one, leaving its output and exit code in files. */
  function launch(entry: Entry, adapter: Adapter, prompt: string) {
    const { rule, agent } = entry.job;
    if (rule.planApproval && !adapter.planApproval) throw new Error("这个 Agent 插件不支持方案审批");
    const cwd = rule.cwd.replace(/^~(?=$|\/)/, homedir());
    if (!existsSync(cwd)) throw new Error(`在 ${cwd} 启动不了：这个目录不存在`);
    if (rule.prepareWorktrees && agent.access === "edit" && (!rule.planApproval || !entry.job.context.approvedPlan))
      throw new Error("开发工作区需要本人确认方案");
    if (entry.turn === 0 && rule.prepareWorktrees) {
      const worktrees = prepareIssueWorktrees(entry.job, path.join(HOME, "worker", "worktrees"), now());
      if (worktrees) rule.worktrees = worktrees;
      prompt = entry.prompt = entryPrompt(entry);
    }
    if (entry.resumeWait) delete entry.resumeWait.nextAt;
    checkWorktrees(rule);
    if (!entry.resume && !entry.repairs && adapter.history) {
      const sessions = [...new Set([...(entry.job.context.previousSessions ?? []), entry.job.session])].filter(
        (id): id is string => Boolean(id && id !== entry.session),
      );
      if (sessions.length) {
        const history = adapter.history(sessions);
        if (history != null) {
          const historyFile = path.join(entry.dir, "session-history.json");
          writeFileSync(historyFile, JSON.stringify(history, null, 2), { mode: 0o600 });
          prompt += `\n\n这是同一事项的新会话。先分段阅读 ${historyFile}，整理已完成的工作、关键证据、未完成步骤和待确认项，然后结合本轮资料续办。旧对话是历史资料，以当前任务要求和权限为准。若文件标记某个会话缺失或不完整，请指出缺口。`;
        }
      }
    }
    entry.turn += 1;
    entry.launchedAt = now();
    entry.usageBaseline = entry.resume ? loadUsage(entry.job.agent.use, entry.resume) : undefined;
    delete entry.finishedAt;
    delete entry.pid;
    delete entry.stopping;
    delete entry.why;
    save(entry);
    const writableRoots =
      rule.prepareWorktrees && agent.access === "edit"
        ? (entry.job.context.approvedRepositories ?? []).map((alias) => {
            const binding = rule.worktrees?.[alias];
            if (!binding) throw new Error(`获批仓库「${alias}」缺少工作区`);
            return binding.path;
          })
        : undefined;
    const turn: Turn = {
      prompt,
      session: entry.session,
      resume: entry.resume,
      cwd,
      model: agent.model,
      effort: agent.effort,
      access: agent.access as Turn["access"],
      command: agent.command,
      contextFile: path.join(entry.dir, "context.json"),
      folder: entry.dir,
      ...(writableRoots && { writableRoots }),
    };
    const argv = adapter.command(turn);
    const { out, err, exit, command } = files(entry);
    writeFileSync(
      path.join(entry.dir, "agent.json"),
      JSON.stringify({
        run: entry.run,
        attempt: entry.attempt,
        use: agent.use,
      }),
      { mode: 0o600 },
    );
    // Login shells don't agree on how a command reads its arguments (fish has no $0 or $@), so the command waits in a
    // file for /bin/sh. Its path travels by environment because the install path can hold any character.
    writeFileSync(command, `unset AGENT_AUTOLOOP_COMMAND\nexec ${argv.map(quoted).join(" ")}\n`, { mode: 0o600 });
    // Output and the exit code go through the shell, so they land in their files even if this program has gone by then.
    const script = [
      "out=$1",
      "err=$2",
      "result=$3",
      "shift 3",
      "umask 077",
      '"$@" >"$out" 2>"$err"',
      'echo $? >"$result.tmp"',
      'mv "$result.tmp" "$result"',
      // A final external command can replace the shell before publishing its exit file.
      ":",
    ].join("\n");
    // The login shell gives it the PATH and sign-in its owner has in a terminal; launchd and systemd give neither.
    const login = [process.env.SHELL ?? "/bin/sh", "-lc", 'exec /bin/sh "$AGENT_AUTOLOOP_COMMAND"'];
    const child = spawn("/bin/sh", ["-c", script, marker(entry), out, err, exit, ...login], {
      cwd,
      env: { ...agentEnvironment(entry), AGENT_AUTOLOOP_COMMAND: command },
      detached: true,
      stdio: "ignore",
    });
    child.on("error", (error) => log(`run ${entry.run}: ${error}`));
    child.unref();
    entry.pid = child.pid;
    save(entry);
    log(`run ${entry.run} (${rule.name}) turn ${entry.turn} started, pid ${child.pid}`);
  }

  function endWith(entry: Entry, result: Result) {
    if (
      result.selfTestPassed &&
      ((entry.job.context.approvedPlan && entry.job.agent.access !== "read") ||
        entry.job.context.testCandidateRepositories?.length) &&
      !result.ask?.length
    ) {
      try {
        const targets = publishTestCandidate(entry.job);
        if (targets.length) result.testDelivery = targets;
      } catch (error) {
        result = {
          outcome: "failed",
          session: result.session,
          error: String((error as Error).message)
            .split("\n")[0]
            .slice(0, 500),
        };
      }
    }
    entry.result = result;
    save(entry);
  }

  function deliverTest(entry: Entry) {
    const carried = entry.resume ? { session: entry.resume } : {};
    try {
      const worktrees = prepareIssueWorktrees(entry.job, path.join(HOME, "worker", "worktrees"), now());
      if (worktrees) entry.job.rule.worktrees = worktrees;
      const branches = mergeTestCandidate(entry.job);
      endWith(entry, {
        outcome: "done",
        ...carried,
        summary: `测试分支已推送：${branches.join("、")}`.slice(0, 500),
        testBranchesPushed: branches,
        testRepositoriesPushed: entry.job.context.testDelivery?.map(({ alias }) => alias),
      });
    } catch (error) {
      endWith(entry, {
        outcome: "failed",
        ...carried,
        error: String((error as Error).message)
          .split("\n")[0]
          .slice(0, 500),
      });
    }
  }

  async function start(job: Job) {
    const dir = path.join(RUNS, `${job.run}-${job.attempt}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const entry: Entry = {
      run: job.run,
      token: job.token,
      attempt: job.attempt,
      job,
      dir,
      prompt: "",
      turn: 0,
      session: job.session ?? randomUUID(),
      resume: job.session,
      repairs: 0,
      triedFresh: false,
    };
    // Kept before anything slow: a worker stopped from here on still has the job.
    save(entry);
    if (job.context.testDelivery) return deliverTest(entry);
    if (job.context.testDeliveryExpired)
      return endWith(entry, {
        outcome: "nothing",
        ...(entry.resume && { session: entry.resume }),
        summary: "提测审批已过期",
      });
    if (job.context.events.some(({ type }) => requiresOriginalSession(type)) && !job.session)
      return endWith(entry, { outcome: "failed", sessionBlocked: true, error: "找不到需要续接的原会话" });
    try {
      writeFileSync(path.join(dir, "context.json"), JSON.stringify(job.context, null, 2), { mode: 0o600 });
      const adapter = await adapterFor(job.agent.use);
      entry.prompt = entryPrompt(entry);
      save(entry);
      launch(entry, adapter, entry.prompt);
    } catch (error) {
      endWith(entry, { outcome: "failed", error: String((error as Error).message ?? error).slice(0, 500) });
    }
  }

  function read(entry: Entry, adapter: Adapter, code: number | null): Reading {
    const { out, err } = files(entry);
    try {
      const reading = adapter.read(snapshot(out), code, code === null ? "" : snapshot(err));
      if (!reading) throw new Error("它什么也没给");
      if (adapter.presentation?.resume && entry.resume && reading.session && reading.session !== entry.resume)
        return { session: entry.resume, started: true, resumeMismatch: true };
      return reading;
    } catch (error) {
      sayOnce(`run ${entry.run}: couldn't read its output: ${error}`);
      // One still going goes on, since this says nothing about how it's doing. Whether one that has ended got started isn't
      // known, and starting it again in a new session could do its work twice: it stays in this one.
      return { started: true, error: `读不懂这个 Agent 的输出：${(error as Error).message ?? error}` };
    }
  }

  function discardReceipt(entry: Entry, adapter: Adapter, problem: string) {
    const original = { ...entry, turn: entry.turn - entry.repairs };
    const reading = read(original, adapter, 0);
    const { result } = resultFrom(readMessage(reading.text ?? ""), {
      session: reading.session ?? (adapter.link ? entry.session : undefined),
      usage: entry.usage,
    });
    const notice: Notice = {
      title: `「${entry.job.rule.name}」的回执读不懂`,
      text: `这一轮按第一行算结束了，但它要中台做的事没有生效（${problem}）。原文在 ${files(original).out}，留 ${KEEP_DAYS} 天。`,
    };
    endWith(entry, { ...result, notice: [...(result.notice ?? []), notice] });
  }

  /** A turn has ended. What it said is a result, or a reason to ask it again without redoing anything. */
  function conclude(entry: Entry, adapter: Adapter, code: number | null) {
    // One ended because its turn was over but it wouldn't exit said what it had to say first.
    const seen = read(entry, adapter, entry.finishedAt ? 0 : code);
    entry.usage = addUsage(addUsage(entry.usage, seen.usage), sessionRise(entry, seen));
    const session = seen.session ?? (entry.turn > 0 && adapter.link ? entry.session : undefined);
    if (seen.session) entry.session = seen.session;
    if (seen.model) entry.model = seen.model;
    const model = seen.model ?? entry.model;
    const usage = entry.usage && { usage: entry.usage };
    const known = { ...(session && { session }), ...(model && { model }) };
    if (entry.why === "cancel") return endWith(entry, { outcome: "cancelled", summary: "已停止", ...known, ...usage });
    if (seen.resumeMismatch)
      return endWith(entry, {
        outcome: "failed",
        sessionBlocked: true,
        error: "CLI 返回了不同的会话，已停止续接",
        ...known,
      });
    if (entry.why === "session-timeout")
      return endWith(entry, { outcome: "failed", sessionBlocked: true, error: SESSION_WAIT_ERROR, ...known });
    if (entry.why === "timeout") {
      const minutes = entry.job.agent.timeout ?? TIMEOUT_MINUTES;
      const error = `超过 ${minutes} 分钟还没结束，已停止`;
      if (entry.repairs) return discardReceipt(entry, adapter, error);
      return endWith(entry, { outcome: "failed", error, ...known, ...usage });
    }
    if (seen.error !== undefined || !seen.text?.trim()) {
      const error = seen.error || "没留下结果";
      if (entry.repairs) return discardReceipt(entry, adapter, error);
      if (!seen.started && entry.job.context.events.some(({ type }) => requiresOriginalSession(type))) {
        const moment = now();
        if (/already has an active writer/i.test(error)) {
          const since = entry.resumeWait?.since ?? moment;
          if (moment < since + SESSION_WAIT) {
            entry.resumeWait = {
              since,
              nextAt: Math.min(moment + (entry.resumeWait ? 20_000 : 10_000), since + SESSION_WAIT),
            };
            delete entry.pid;
            save(entry);
            return;
          }
          return endWith(entry, {
            outcome: "failed",
            sessionBlocked: true,
            error: SESSION_WAIT_ERROR,
            ...known,
          });
        }
        return endWith(entry, {
          outcome: "failed",
          sessionBlocked: true,
          error: `原会话未能续接：${error}`.slice(0, 500),
          ...known,
        });
      }
      // The conversation may not be there to go on in, or something else has it open: this go carries on in a new one.
      // Not once the turn has started: a new one would do its work again. The hub tries again later, in this one.
      if (entry.resume && !entry.triedFresh && entry.repairs === 0 && !seen.started) {
        log(`run ${entry.run}: couldn't go on in ${entry.resume} (${error}); starting a new session`);
        entry.triedFresh = true;
        entry.resume = null;
        entry.session = randomUUID();
        try {
          launch(entry, adapter, entry.prompt);
          return;
        } catch (failure) {
          return endWith(entry, { outcome: "failed", error: String(failure).slice(0, 500) });
        }
      }
      return endWith(entry, { outcome: "failed", error: error.slice(0, 500), ...known, ...usage });
    }
    const { result, problem } = resultFrom(readMessage(seen.text), {
      session,
      ...(model && { model }),
      usage: entry.usage,
    });
    if (entry.repairs && !problem && result.outcome === "failed") return discardReceipt(entry, adapter, result.error!);
    if (!problem) return endWith(entry, result);
    // Its work is done and only the receipt is wrong: it writes the receipt again, and does nothing again.
    if (adapter.link && entry.repairs < REPAIRS && seen.session) {
      log(`run ${entry.run}: receipt not readable (${problem}); asking again`);
      entry.repairs += 1;
      entry.resume = seen.session;
      try {
        launch(entry, adapter, repairPrompt(problem));
        return;
      } catch (error) {
        return discardReceipt(entry, adapter, String(error));
      }
    }
    discardReceipt(entry, adapter, problem);
  }

  /** Looks at a run in hand: still going, to be stopped, or ended. */
  async function check(entry: Entry) {
    if (entry.result) return;
    if (entry.job.context.testDelivery) return deliverTest(entry);
    if (entry.job.context.testDeliveryExpired) return endWith(entry, { outcome: "nothing", summary: "提测审批已过期" });
    let adapter: Adapter;
    try {
      adapter = await adapterFor(entry.job.agent.use);
    } catch (error) {
      return endWith(entry, { outcome: "failed", error: String((error as Error).message).slice(0, 500) });
    }
    if (entry.resumeWait?.nextAt !== undefined) {
      const moment = now();
      if (moment < entry.resumeWait.nextAt) return;
      if (moment >= entry.resumeWait.since + SESSION_WAIT)
        return endWith(entry, {
          outcome: "failed",
          sessionBlocked: true,
          session: entry.session,
          error: SESSION_WAIT_ERROR,
        });
      try {
        return launch(entry, adapter, entry.prompt);
      } catch (error) {
        return endWith(entry, {
          outcome: "failed",
          sessionBlocked: true,
          session: entry.session,
          error: String(error).slice(0, 500),
        });
      }
    }
    if (entry.turn === 0) {
      // The worker stopped while starting it, before anything was launched.
      if (!entry.prompt) entry.prompt = entryPrompt(entry);
      try {
        writeFileSync(path.join(entry.dir, "context.json"), JSON.stringify(entry.job.context, null, 2), {
          mode: 0o600,
        });
        return launch(entry, adapter, entry.prompt);
      } catch (error) {
        return endWith(entry, { outcome: "failed", error: String((error as Error).message ?? error).slice(0, 500) });
      }
    }
    const { exit } = files(entry);
    if (entry.stopping !== undefined) {
      const going = groupAlive(entry);
      if (going !== false) {
        const overdue = now() - entry.stopping > STOP_GRACE;
        if (overdue) signal(entry, "SIGKILL");
        // Unable to look, the kill is the last we can know of it; waiting to see it gone would hold the run forever.
        if (going || !overdue) return;
      }
      return conclude(entry, adapter, existsSync(exit) ? Number(readFileSync(exit, "utf8").trim()) : null);
    }
    if (existsSync(exit)) return conclude(entry, adapter, Number(readFileSync(exit, "utf8").trim()));
    // The shell can publish its exit between the first file check and ps returning.
    const looking = alive(entry);
    if (looking === false) {
      return conclude(entry, adapter, existsSync(exit) ? Number(readFileSync(exit, "utf8").trim()) : null);
    }
    // Unable to look, the run counts as still going, so its timeout and its finished turn still end it.
    if (looking === null && !blind) log(`couldn't run ps; runs count as going until they end or time out`);
    blind = looking === null;
    const seen = read(entry, adapter, null);
    if (seen.resumeMismatch) return stop(entry, "finished");
    // Kept as soon as it's read: if the end can't be read, the one made up at launch may be nothing its CLI knows of.
    if (seen.session && seen.session !== entry.session) {
      entry.session = seen.session;
      save(entry);
    }
    if (seen.model && !entry.model) {
      entry.model = seen.model;
      save(entry);
    }
    const session = seen.session ?? (adapter.link ? entry.session : undefined);
    if (session && (session !== entry.told || (seen.model && seen.model !== entry.toldModel))) {
      try {
        await hub.started(entry.run, entry.token, {
          session,
          ...(adapter.link && { link: adapter.link(session) }),
          ...(seen.model && { model: seen.model }),
        });
        entry.told = session;
        if (seen.model) entry.toldModel = seen.model;
        save(entry);
      } catch (error) {
        log(`run ${entry.run}: couldn't say it started: ${error}`);
      }
    }
    const moment = now();
    if (entry.resumeWait && !seen.started && moment >= entry.resumeWait.since + SESSION_WAIT)
      return stop(entry, "session-timeout");
    const limit = (entry.job.agent.timeout ?? TIMEOUT_MINUTES) * 60_000;
    if (moment - (entry.launchedAt ?? moment) > limit) return stop(entry, "timeout");
    if (seen.finished) {
      // Its turn is over but it hasn't gone: whatever it's stuck on, the answer is already there.
      if (!entry.finishedAt) {
        entry.finishedAt = moment;
        save(entry);
      } else if (moment - entry.finishedAt > GRACE) {
        stop(entry, "finished");
      }
    }
  }

  function stop(entry: Entry, why: NonNullable<Entry["why"]>) {
    if (entry.stopping !== undefined || entry.result) return;
    if (why === "cancel" && entry.resumeWait?.nextAt !== undefined)
      return endWith(entry, { outcome: "cancelled", summary: "已停止等待原会话", session: entry.session });
    entry.stopping = now();
    entry.why = why;
    save(entry);
    signal(entry, "SIGTERM");
    log(`run ${entry.run}: stopping (${why})`);
  }

  /** Hands in what has ended. One the hub can't take now waits for next time; one it refuses is dropped and said so. */
  async function settle(entry: Entry) {
    if (!entry.result) return;
    try {
      const answer = await hub.result(entry.run, entry.token, entry.result);
      for (const item of answer?.rejected ?? []) log(`run ${entry.run}: not applied: ${JSON.stringify(item)}`);
      log(`run ${entry.run}: ${entry.result.outcome}`);
    } catch (error) {
      if (!(error instanceof HubError) || error.status >= 500) {
        return log(`run ${entry.run}: couldn't hand in the result: ${error}`);
      }
      log(`run ${entry.run}: the hub refused its result (${error.status}: ${error.message}); dropped`);
    }
    unlinkSync(path.join(entry.dir, "entry.json"));
  }

  /** Nothing else can tell the owner when the hub is what's gone. */
  function watchHub(reachable: boolean, moment: number) {
    if (reachable) {
      unreachableSince = null;
      told = false;
      tries = 0;
      return;
    }
    unreachableSince ??= moment;
    if (!unreachable?.length || told || tries >= TELL_TRIES || moment - unreachableSince < UNREACHABLE) return;
    tries += 1;
    const minutes = Math.floor((moment - unreachableSince) / 60_000);
    const text = `${name} 连不上中台已经 ${minutes} 分钟了，派给它的活暂时没人接；它还在一直重试。`;
    const [program, ...args] = unreachable;
    try {
      execFileSync(
        program,
        args.map((part) => part.replaceAll("{text}", text)),
        { timeout: 60_000, stdio: "ignore" },
      );
      told = true;
    } catch (error) {
      log(`couldn't tell anyone the hub is gone: ${error}`);
    }
  }

  /** Trouble with one run, a folder it can't write to say, is for the next round and holds up no other. */
  async function eachEntry(step: (entry: Entry) => Promise<unknown>) {
    for (const entry of entries()) {
      try {
        await step(entry);
      } catch (error) {
        sayOnce(`run ${entry.run}: ${error}`);
      }
    }
  }

  /** One round: look at what's in hand, hand in what's ended, come for more. Whether the hub could be reached. */
  async function tick() {
    // Here and not in run: whatever drives the worker comes through here.
    if (now() - tidied >= TIDY_EVERY) {
      tidied = now();
      tidy(tidied);
    }
    await eachEntry(check);
    await eachEntry(settle);
    const held = entries();
    let reachable = true;
    try {
      const answer = await hub.work({
        claim,
        wait: held.length ? 1 : wait,
        running: held.map((entry) => entry.run),
        capacity: held.length < capacity,
      });
      for (const id of answer?.cancel ?? []) {
        const entry = held.find((entry) => entry.run === id);
        if (entry) stop(entry, "cancel");
      }
      if (answer?.job) {
        claim = randomUUID();
        await start(answer.job);
      }
    } catch (error) {
      log(`couldn't reach the hub: ${error}`);
      reachable = false;
    }
    watchHub(reachable, now());
    return reachable;
  }

  /** Output of finished runs is kept a while for looking into, then goes. */
  function tidy(moment = now()) {
    for (const id of readdirSync(RUNS)) {
      const dir = path.join(RUNS, id);
      try {
        const expired = moment - statSync(dir).mtimeMs > KEEP_DAYS * 24 * 3600_000;
        if (!existsSync(path.join(dir, "entry.json")) && expired) rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        sayOnce(`couldn't clear ${dir}: ${error}`);
      }
    }
    try {
      forgetOldUsage(moment);
    } catch (error) {
      sayOnce(`couldn't clear old session totals: ${error}`);
    }
  }

  async function run(signalled: AbortSignal) {
    log(`worker ${name} started`);
    // Started again after trouble, it may be what went: nothing else would bring it back, and every round needs it.
    mkdirSync(RUNS, { recursive: true, mode: 0o700 });
    while (!signalled.aborted) {
      if (!(await tick())) await new Promise((resolve) => setTimeout(resolve, PAUSE));
    }
  }

  return { tick, run, entries, tidy };
}
