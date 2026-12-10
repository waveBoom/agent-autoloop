import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hubClient } from "../../protocol/client.ts";
import { answerCodeQuestion, codeAccessError, codeRules, issueMaterials } from "./code-answer.ts";
import { credentialRefusal, isCredentialQuery } from "./credential-policy.ts";
import { dispatcherSettings, handleGatewayCommand, type GatewayBot } from "./gateway-command.ts";
import type { Settings } from "./intake-gateway.ts";
import type { ChatTurn } from "./intake.ts";
import { quotedIssueCommand, runIssueModel } from "./issue-language.ts";

const name = { type: "string", maxLength: 100 };
const issueField = { type: "string", description: "Issue identifier, for example ADM-269 or T-16" };
const projectsField = { type: "array", items: name, maxItems: 8 };
const noArgs = {};
const specifications = [
  [
    "list_projects",
    "Read the configured project names, aliases, repositories, test environment URLs (testUrl), and test branches (testBranch) from Hub rules.",
    noArgs,
    [],
  ],
  [
    "read_issue",
    "Check whether Hub accepted an Issue and read its collected requirements and comments.",
    { issue: issueField },
    ["issue"],
  ],
  [
    "read_progress",
    "Read the current Hub progress for an Issue, or its timeline if requested.",
    { issue: issueField, timeline: { type: "boolean" } },
    ["issue"],
  ],
  [
    "inspect_code",
    "Investigate implementation using native, read-only Codex tools in verified task worktrees or branches. Omit issue only for general project baseline questions. Pass every requested project as a separate array item.",
    {
      issue: issueField,
      projects: projectsField,
      question: { type: "string", maxLength: 4000 },
      terms: projectsField,
    },
    ["question"],
  ],
  [
    "create_timer",
    "Create a scheduled Hub timer (e.g. for an upcoming release, reminder, or follow-up check). Convert relative times like '今天下午6点' into an ISO-8601 timestamp with +08:00 timezone (e.g. 2026-12-08T18:00:00+08:00). Pass 'about' describing what to check or remind when the timer fires, and optional 'issues' (e.g. ['ADM-292']), 'rule', or 'agent'.",
    {
      at: { type: "string", maxLength: 64 },
      about: { type: "string", maxLength: 2000 },
      issues: projectsField,
      rule: name,
      agent: name,
    },
    ["at", "about"],
  ],
  ["list_timers", "List currently pending scheduled Hub timers.", noArgs, []],
  [
    "cancel_timer",
    "Cancel a pending scheduled Hub timer by its numeric timer ID.",
    { id: { type: "integer", minimum: 1 } },
    ["id"],
  ],
  [
    "run_current_workflow_request",
    "ALWAYS call this tool when the user asks in natural language to create/draft an issue (including when quoting a message or forwarded chat history), add a comment, collect, approve, notify, close, or confirm a pending draft (e.g. '确认', '可以，提吧', '没问题'). Do NOT ask the user to type /提需求 or /确认提需求 manually.",
    noArgs,
    [],
  ],
] as const;

const tools = specifications.map(([name, description, properties, required]) => ({
  type: "function" as const,
  name,
  description,
  inputSchema: { type: "object", properties, required, additionalProperties: false },
}));

const instructions = readFileSync(new URL("./skills/agent-loop/SKILL.md", import.meta.url), "utf8");

type DispatcherSettings = Settings & { requesterChannelId?: string };
type InvokeWorkflow = (command?: string) => Promise<string | undefined>;
type TimerHub = {
  createTimer(body: {
    at: string;
    about: string;
    rule?: string;
    subject?: string;
    agent?: string;
    cwd?: string;
    related?: { rule: string; subject: string; taskId?: string; title?: string; link?: string }[];
  }): Promise<unknown>;
  cancelTimer(id: number): Promise<unknown>;
  state(): Promise<unknown>;
};

function timerHubFromDb(hubDb: string): TimerHub {
  const raw = JSON.parse(readFileSync(join(dirname(hubDb), "config.json"), "utf8")) as {
    url?: string;
    owner?: string;
  };
  if (typeof raw.url !== "string" || !raw.url || typeof raw.owner !== "string" || !raw.owner) {
    throw new Error("本机 Hub 配置缺少地址或负责人密钥");
  }
  return hubClient(raw.url, raw.owner);
}

function resolveTimerRelated(hubDb: string, workspace: string, issueIds: string[]) {
  if (!issueIds.length) return [];
  using db = new DatabaseSync(hubDb, { readOnly: true });
  const prefix = `loop:${workspace}:`;
  const related: { rule: string; subject: string; taskId?: string; title?: string; link?: string }[] = [];
  const seen = new Set<string>();
  const stmt = db.prepare(`
    SELECT DISTINCT json_extract(r.data,'$.rule') AS rule,
      json_extract(e.data,'$.subject') AS subject,
      json_extract(e.data,'$.summary') AS summary,
      json_extract(e.data,'$.link') AS link
    FROM projections e JOIN projections r ON r.collection='runs'
      AND json_extract(r.data,'$.lane')=json_extract(e.data,'$.subject')
    WHERE e.collection='events' AND json_extract(e.data,'$.source')='octo-issue'
      AND json_extract(e.data,'$.type') LIKE '%.created'
      AND instr(json_extract(e.data,'$.subject'),?)=1
      AND substr(json_extract(e.data,'$.summary') || ' ',1,length(?) + 1)=? COLLATE NOCASE
    ORDER BY rule LIMIT 12
  `);
  for (const rawId of issueIds) {
    const label = rawId.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_-]{0,69}-\d{1,9}$/.test(label)) continue;
    const rows = stmt.all(prefix, label, `${label} `) as {
      rule?: string;
      subject?: string;
      summary?: string;
      link?: string;
    }[];
    for (const row of rows) {
      if (!row.rule || !row.subject) continue;
      const key = `${row.rule}\0${row.subject}`;
      if (seen.has(key)) continue;
      seen.add(key);
      related.push({
        rule: row.rule,
        subject: row.subject,
        taskId: label,
        ...(typeof row.summary === "string" && row.summary.trim() ? { title: row.summary.trim().slice(0, 300) } : {}),
        ...(typeof row.link === "string" && row.link.trim() ? { link: row.link.trim().slice(0, 500) } : {}),
      });
    }
  }
  return related;
}

export function dispatcherTools(
  settings: DispatcherSettings,
  turn: ChatTurn,
  codexHome: string,
  signal: AbortSignal,
  invoke?: InvokeWorkflow,
  injectedHub?: TimerHub,
) {
  let operation: Promise<string | undefined> | undefined;
  async function call(tool: string, args: unknown): Promise<string> {
    signal.throwIfAborted();
    const spec = tools.find(({ name }) => name === tool);
    if (!spec) return "此工具不可用。";
    if (!args || typeof args !== "object" || Array.isArray(args)) return "工具参数无效。";
    const {
      issue,
      timeline,
      projects,
      terms,
      question,
      at,
      about,
      issues,
      rule: requestedRule,
      agent,
      id: timerId,
    } = args as Record<string, unknown>;
    const keys = Object.keys(args);
    if (keys.some((key) => !Object.hasOwn(spec.inputSchema.properties, key))) return "工具参数无效。";
    if (isCredentialQuery(turn.text)) return credentialRefusal;
    const id =
      typeof issue === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,69}-\d{1,9}$/.test(issue) ? issue.toUpperCase() : "";
    if ((issue !== undefined || tool === "read_issue" || tool === "read_progress") && !id)
      return "请提供有效的 Issue 编号。";
    if (tool === "read_progress")
      return (await invoke?.(`/${timeline === true ? "查时间线" : "查进度"} ${id}`)) ?? "当前会话无法查询进度。";
    if (tool === "run_current_workflow_request") {
      operation ??= Promise.resolve().then(() => {
        signal.throwIfAborted();
        return invoke?.();
      });
      return (await operation) ?? "当前会话无法执行这项操作。";
    }
    if (tool === "inspect_code") {
      if (typeof question !== "string" || !question.trim() || question.length > 4000)
        return "请说明需要查看的代码问题。";
      const names = (input: unknown) =>
        Array.isArray(input)
          ? input
              .filter((item): item is string => typeof item === "string" && !!item.trim() && item.length <= 100)
              .slice(0, 8)
          : [];
      return answerCodeQuestion(
        settings,
        { ...turn, text: question },
        { lookup: id ? "implementation" : "project", target: id, terms: names(terms), projects: names(projects) },
        codexHome,
        (prompt, home, scopes) => {
          signal.throwIfAborted();
          return runIssueModel(prompt, home, scopes, signal);
        },
      );
    }
    const refusal = await codeAccessError(settings, turn);
    if (refusal) return refusal;
    signal.throwIfAborted();
    if (tool === "create_timer" || tool === "list_timers" || tool === "cancel_timer") {
      let hub: TimerHub;
      try {
        hub = injectedHub ?? timerHubFromDb(settings.hubDb!);
      } catch (error) {
        return error instanceof Error ? error.message : "无法连接本机 Hub。";
      }
      if (tool === "list_timers") {
        try {
          const data = (await hub.state()) as {
            timers?: { id: number; at: string; rule?: string; about?: string }[];
          };
          const timers = Array.isArray(data?.timers) ? data.timers : [];
          if (!timers.length) return "当前没有待触发的定时任务。";
          return timers
            .slice(0, 20)
            .map((item) => `#${item.id} · ${item.at} · ${item.rule || "定时任务"} · ${item.about ?? ""}`)
            .join("\n");
        } catch (error) {
          return error instanceof Error ? `读取定时任务失败：${error.message}` : "读取定时任务失败。";
        }
      }
      if (tool === "cancel_timer") {
        if (!Number.isSafeInteger(timerId) || (timerId as number) < 1) return "请提供有效的定时任务编号。";
        try {
          await hub.cancelTimer(timerId as number);
          return `已取消定时任务 #${timerId}。`;
        } catch (error) {
          return error instanceof Error ? `取消定时任务失败：${error.message}` : "取消定时任务失败。";
        }
      }
      if (typeof at !== "string" || !Number.isFinite(Date.parse(at))) {
        return "请提供有效的 ISO-8601 触发时间（例如 2026-12-08T18:00:00+08:00）。";
      }
      if (typeof about !== "string" || !about.trim() || [...about.trim()].length > 2000) {
        return "请提供定时任务要检查或提醒的内容（最多 2000 字）。";
      }
      const issueList = Array.isArray(issues)
        ? issues.filter((item): item is string => typeof item === "string" && !!item.trim()).slice(0, 20)
        : [];
      const related = resolveTimerRelated(settings.hubDb!, settings.workspaceId, issueList);
      let resolvedRule = "";
      if (typeof requestedRule === "string" && requestedRule.trim()) {
        const rules = await codeRules(settings.hubDb!, settings.rulesFile);
        const target = requestedRule.trim().toLowerCase();
        const found = rules.find((entry) =>
          [entry.name, ...(entry.aliases ?? [])].some((alias) => alias.toLowerCase() === target),
        );
        if (!found) return `未找到匹配的规则：${requestedRule.trim()}`;
        resolvedRule = found.name;
      }
      const rawConfig = JSON.parse(
        readFileSync(settings.rulesFile ?? join(dirname(settings.hubDb!), "rules.json"), "utf8"),
      ) as {
        agents?: Record<string, unknown>;
      };
      const agentNames = Object.keys(rawConfig.agents ?? {});
      let resolvedAgent = typeof agent === "string" && agent.trim() ? agent.trim() : "";
      if (resolvedAgent.toLowerCase() === "agy" && !agentNames.includes("agy")) {
        resolvedAgent = agentNames.find((item) => /agy/i.test(item)) ?? resolvedAgent;
      }
      if (!resolvedRule && !resolvedAgent) {
        const isRelease = /(?:上线|发版|发布|\brelease\b|merge.*(?:master|main)|pipeline|流水线)/i.test(about);
        resolvedAgent = isRelease
          ? (agentNames.find((item) => item === "agy-pilot" || /agy/i.test(item)) ??
            agentNames.find((item) => item === "codex") ??
            agentNames[0] ??
            "")
          : (agentNames.find((item) => item === "codex") ?? agentNames[0] ?? "");
      }
      try {
        const res = (await hub.createTimer({
          at,
          about: about.trim(),
          ...(resolvedRule && { rule: resolvedRule }),
          ...(resolvedAgent && { agent: resolvedAgent }),
          ...(related.length ? { related } : {}),
        })) as { timer?: number; id?: number; at?: string; rule?: string };
        const createdId = res.timer ?? res.id;
        const relText = related.length
          ? `，关联 ${[...new Set(related.map((item) => item.taskId).filter(Boolean))].join("、")}`
          : "";
        return `已创建 Hub 定时任务${createdId ? ` #${createdId}` : ""}（触发时间：${res.at ?? at}，归属：${res.rule || resolvedRule || "定时任务"}${relText}）。看板「定时任务中心」已同步。`;
      } catch (error) {
        return error instanceof Error ? `创建定时任务失败：${error.message}` : "创建定时任务失败。";
      }
    }
    if (tool === "read_issue") return JSON.stringify(issueMaterials(settings.hubDb!, settings.workspaceId, id));
    const rules = await codeRules(settings.hubDb!, settings.rulesFile);
    const readTestDelivery = (cwd?: string) => {
      if (!cwd) return undefined;
      try {
        return JSON.parse(readFileSync(join(cwd, "test-delivery.json"), "utf8")) as {
          testUrl?: string;
          repositories?: Record<string, { testBranch?: string }>;
        };
      } catch {
        return undefined;
      }
    };
    const platformRoot = process.env.AGENT_AUTOLOOP_DIR || resolve(import.meta.dirname, "../..");
    const dashboardRoot = process.env.AUTOLOOP_DASHBOARD_DIR || resolve(platformRoot, "../autoloop-dashboard");
    const platformProjects = [
      {
        project: "agent-autoloop",
        aliases: ["autoloop", "中台"],
        path: platformRoot,
        baseBranch: "main",
      },
      {
        project: "autoloop-dashboard",
        aliases: ["dashboard", "看板", "面板"],
        path: dashboardRoot,
        baseBranch: "main",
      },
    ].filter(({ path }) => existsSync(join(path, ".git")));
    return JSON.stringify([
      ...rules.map((rule) => {
        const delivery = readTestDelivery(rule.cwd);
        return {
          project: rule.name,
          aliases: rule.aliases ?? [],
          ...(rule.keywords?.length ? { keywords: rule.keywords } : {}),
          when: rule.when,
          to: rule.to,
          ...(rule.parallel !== undefined ? { parallel: rule.parallel } : {}),
          ...(rule.tell !== undefined ? { tell: rule.tell } : {}),
          ...(rule.planApproval !== undefined ? { planApproval: rule.planApproval } : {}),
          ...(rule.prepareWorktrees !== undefined ? { prepareWorktrees: rule.prepareWorktrees } : {}),
          ...(typeof delivery?.testUrl === "string" && delivery.testUrl.trim() ? { testUrl: delivery.testUrl } : {}),
          repositories: Object.entries(rule.repositories ?? {}).map(([name, repo]) => ({
            name,
            baseBranch: repo.baseBranch,
            ...(typeof delivery?.repositories?.[name]?.testBranch === "string"
              ? { testBranch: delivery.repositories[name].testBranch }
              : {}),
          })),
        };
      }),
      ...platformProjects.map(({ project, aliases, baseBranch }) => ({
        project,
        aliases,
        repositories: [{ name: project, baseBranch }],
      })),
    ]);
  }
  return { tools, instructions, codexHome, call };
}

export function quotedCreateCommand(text: string, quoted: unknown, defaultAssignee: string) {
  if (!quoted || typeof quoted !== "object") return;
  const quote = quoted as { resolvedText?: unknown; payload?: { content?: unknown } };
  const body =
    typeof quote.resolvedText === "string" && quote.resolvedText.trim()
      ? quote.resolvedText.trim()
      : typeof quote.payload?.content === "string" && quote.payload.content.trim()
        ? quote.payload.content.trim()
        : "";
  if (!body) return;
  const input = text.trim();
  if (
    !/(?:提(?:个|一个|一下)?(?:需求|单)?|(?:创建|新建|转成|生成)(?:个|一个)?(?:需求|Issue|工单)|建(?:个|一个)?单|按(?:照)?(?:这个|这句|这段|引用).{0,10}提|看看能不能提|提给)/i.test(
      input,
    )
  )
    return;
  const named = /(?:指派给|提给)[ \t]*([^\s,，。:：\r\n]{1,100})/.exec(input)?.[1]?.trim();
  const assignee = named || defaultAssignee;
  if (!assignee) return;
  return `/提需求 指派给 ${assignee}\n${body}`;
}

export function prepareDispatcherTools(bot: GatewayBot, turn: ChatTurn, signal: AbortSignal, quoted?: unknown) {
  const config = dispatcherSettings(bot);
  if (!config) throw new Error("Octo dispatcher configuration does not match the gateway");
  return dispatcherTools({ ...config.local, ...bot }, turn, join(config.dir, "codex-home"), signal, (command) => {
    const text =
      command ??
      quotedIssueCommand(turn.text, quoted, bot.botId, turn.channel) ??
      quotedCreateCommand(turn.text, quoted, config.local.assigneeUid) ??
      turn.text;
    return handleGatewayCommand(bot, { ...turn, text }, { tool: command ? "read" : "operation", signal });
  });
}
