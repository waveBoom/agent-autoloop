// What the kernel reads in rules: their shape and which events a rule takes. The rules file is checked before it gets
// here, in protocol/rules.ts.
export type Access = "read" | "edit" | "full";
export type Source = { name: string; adapter?: string };
type AgentOptions = { model?: string; effort?: string; command?: string[]; timeout?: number; planApproval?: boolean };
export type Agent = AgentOptions & { name: string; worker: string; use: string; access: Access };
export type Channel = { name: string; answerers?: string[]; links?: boolean; planApprovals?: boolean };
export type Tell = "always" | "needed" | "never";
type EventFilter = { source: string; types: string[] };
type When = EventFilter | { cron: string };
export type Repository = { path: string; baseBranch: string };
export type Worktree = { path: string; branch: string; baseCommit: string; baseRef?: string };
type RuleOptions = {
  skill?: string;
  prompt?: string;
  parallel?: number;
  emits?: EventFilter;
  repositories?: Record<string, Repository>;
  issueWorktrees?: Record<string, Record<string, Worktree>>;
  prepareWorktrees?: boolean;
  aliases?: string[];
  keywords?: string[];
  planApproval?: boolean;
  resumeOn?: string[];
};
export const PLAN_KEY = "development-plan";
export const PLAN_OPTIONS = ["确认方案和范围", "退回修改"];
/** Without parallel a rule's group runs one at a time; with it, each subject is its own thread, that many at once. */
export type Rule = RuleOptions & { name: string; when: When; to: string; cwd: string; group: string; tell: Tell };
/** A scheduled task that runs elsewhere (say, in the Claude app): the hub neither starts nor records it. */
export type Elsewhere = { name: string; source: string; to: string; cron: string; where: string };
type Registered = { sources: Record<string, Source>; agents: Record<string, Agent>; channels: Record<string, Channel> };
export type Rules = Registered & { timezone: string; askFirst: string[]; rules: Rule[]; elsewhere: Elsewhere[] };

/** The source of what the clock makes happen. */
export const SCHEDULE = "schedule";
export const FREE_TIMER_RULE = "定时任务";

export function freeTimerRule(to: string, cwd?: string | null): Rule {
  return {
    name: FREE_TIMER_RULE,
    when: { cron: "0 0 1 1 *" },
    to,
    cwd: cwd?.trim() || "~",
    group: FREE_TIMER_RULE,
    parallel: 4,
    tell: "needed",
    prompt:
      "按本人设定的定时任务说明直接执行检查或操作，并简明汇报结果；仅在遇到阻塞（如锁屏、缺凭据）或超出本次明确指令的高风险操作时提问确认。",
  };
}

export function resolveRule(rules: Rules, name: string, agent?: string | null, cwd?: string | null): Rule | undefined {
  const matched = rules.rules.find((rule) => rule.name === name);
  if (matched) return matched;
  if (name === FREE_TIMER_RULE && agent && rules.agents[agent]) return freeTimerRule(agent, cwd);
  return undefined;
}

function typeMatch(pattern: string, type: string) {
  return pattern === "*" || pattern === type || (pattern.endsWith(".*") && type.startsWith(pattern.slice(0, -1)));
}
export const typeMatches = (patterns: string[], type: string) => patterns.some((pattern) => typeMatch(pattern, type));
export const eventRule = (rule: Rule): rule is Rule & { when: EventFilter } => "source" in rule.when;
export const cronOf = (rule: Rule) => (rule.when as { cron: string }).cron;
export const worktreesOf = (rule: Rule, subject: string) =>
  rule.issueWorktrees && Object.hasOwn(rule.issueWorktrees, subject) ? rule.issueWorktrees[subject] : undefined;
