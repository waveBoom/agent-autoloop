// What's going on, for the owner's own clients, read from what's there: rules, cards, runs and who has been seen.
import type { SQLInputValue } from "node:sqlite";
import { describeCron, dayStart, nextRun, parseCron } from "./cron.ts";
import { SEEN_EVERY } from "./due.ts";
import { iso, type Row } from "./evolve.ts";
import { issueProgress, manualStatusLabels } from "./issue-progress.ts";
import { localRecordsOf } from "./local-records.ts";
import type { cardView } from "./query.ts";
import { cronOf, eventRule, SCHEDULE, type Rules } from "./rules.ts";

/** Seen this recently counts as online: two minutes of quiet, by a stamp that can be behind by SEEN_EVERY. */
const ONLINE = 120_000 + SEEN_EVERY;
const PAGE = 60;
const WEEK = 7 * 86400_000;

export type Spending = { rounds: number; tokens: number; cost: number; missingTokens: number; missingCost: number };
const SPENDING = `SELECT COUNT(*) AS rounds,
  COALESCE(SUM(COALESCE(json_extract(usage, '$.input'), 0) + COALESCE(json_extract(usage, '$.output'), 0)), 0) AS tokens,
  COALESCE(SUM(json_extract(usage, '$.cost')), 0) AS cost,
  COUNT(*) - COUNT(COALESCE(json_extract(usage, '$.input'), json_extract(usage, '$.output'))) AS missingTokens,
  COUNT(*) - COUNT(json_extract(usage, '$.cost')) AS missingCost
  FROM runs WHERE finished_at >= ? AND (claimed_at IS NOT NULL OR usage IS NOT NULL)`;

const COUNTS = `
  SELECT rule, agent, state, COUNT(*) AS count,
    SUM(CASE WHEN state = 'queued' AND attempts > 0 THEN 1 ELSE 0 END) AS retrying,
    SUM(CASE WHEN state = 'done' AND finished_at >= ? THEN 1 ELSE 0 END) AS today,
    COALESCE(SUM(json_extract(usage, '$.input')), 0) AS input,
    COALESCE(SUM(json_extract(usage, '$.output')), 0) AS output,
    COALESCE(SUM(json_extract(usage, '$.cost')), 0) AS cost
  FROM runs GROUP BY rule, agent, state`;

// Start from this run's links; scanning events in ID order would revisit the whole history for each run.
const EVENTS_OF_RUN = `
  SELECT source, type, subject, summary, link FROM run_events CROSS JOIN events ON events.id = run_events.event_id
  WHERE run_events.run_id = ? ORDER BY events.id DESC LIMIT 20`;

type Reads = {
  all: <T>(sql: string, params?: SQLInputValue[]) => T[];
  view: (card: Row) => ReturnType<typeof cardView>;
  unrouted: () => Row[];
  agentUse?: (run: Row) => string | null;
  agentModel?: (run: Row) => string | null;
};

const sum = (counted: Row[], field: string): number => counted.reduce((total, row) => total + row[field], 0);

export function spendingOf(all: Reads["all"], now: number, timezone: string) {
  const since = (time: number) => all<Spending>(SPENDING, [iso(time)])[0];
  return { today: since(dayStart(now, timezone)), week: since(now - WEEK) };
}

function tally(counted: Row[]) {
  const inState = (state: string) => counted.reduce((total, row) => total + (row.state === state ? row.count : 0), 0);
  return {
    running: inState("claimed"),
    queued: inState("queued"),
    retrying: sum(counted, "retrying"),
    unknown: inState("unknown"),
    done: inState("done"),
    doneToday: sum(counted, "today"),
    nothing: inState("nothing"),
    usage: { input: sum(counted, "input"), output: sum(counted, "output"), cost: sum(counted, "cost") },
  };
}

export function stateOf(
  now: number,
  before: number | undefined,
  rules: Rules,
  { all, view, unrouted, agentUse, agentModel }: Reads,
) {
  const seen = new Map(
    all<Row>("SELECT kind, name, seen_at FROM seen").map((row) => [`${row.kind}:${row.name}`, row.seen_at as string]),
  );
  const presence = (who: string) => {
    const seenAt = seen.get(who) ?? null;
    return { seenAt, online: seenAt !== null && now - Date.parse(seenAt) <= ONLINE };
  };
  const counts = all<Row>(COUNTS, [iso(dayStart(now, rules.timezone))]);
  const openCards = all<Row>("SELECT * FROM cards WHERE state = 'open' ORDER BY id DESC");
  const recentCards = all<Row>("SELECT * FROM cards WHERE state <> 'open' ORDER BY id DESC LIMIT 20");
  const older = before ? "WHERE id < ?" : "";
  const page = all<Row>(
    `SELECT * FROM runs ${older} ORDER BY id DESC LIMIT ?`,
    before ? [before, PAGE + 1] : [PAGE + 1],
  );
  const active = before ? [] : all<Row>("SELECT * FROM runs WHERE state IN ('queued', 'claimed', 'unknown')");
  const hasMore = page.length > PAGE;
  const byId = new Map([...page.slice(0, PAGE), ...active].map((run) => [run.id, run]));
  const visible = [...byId.values()].sort((a, b) => b.id - a.id);
  const issueDispositions = before
    ? []
    : all<{ data: string }>("SELECT data FROM projections WHERE collection='config' AND key GLOB 'issue:*'").map(
        ({ data }) => {
          const disposition = JSON.parse(data);
          return { ...disposition, localRecords: localRecordsOf(disposition) };
        },
      );
  const issueStatuses: Record<
    string,
    { status: string; label: string; progress?: ReturnType<typeof issueProgress>["progress"]; cycleConfirmed?: boolean }
  > = {};
  for (const { rule, lane } of [
    ...visible,
    ...openCards,
    ...issueDispositions.map(({ rule, subject }) => ({ rule, lane: subject })),
  ]) {
    if (!rule || !lane) continue;
    const key = JSON.stringify([rule, lane]);
    if (Object.hasOwn(issueStatuses, key)) continue;
    const { status, displayLabel: label, progress, cycleConfirmed } = issueProgress(all, lane, rule);
    issueStatuses[key] = { status, label, ...(progress && { progress }), ...(cycleConfirmed && { cycleConfirmed }) };
  }
  const firstRuns = new Map<string, number | undefined>();
  const taskId = (rule: string, lane: string, runId?: number | null, cardId?: number) => {
    if (rule && lane) {
      const key = JSON.stringify([rule, lane]);
      if (!firstRuns.has(key)) {
        const first = all<{ id: number }>("SELECT id FROM runs WHERE rule=? AND lane=? ORDER BY id LIMIT 1", [
          rule,
          lane,
        ])[0]?.id;
        firstRuns.set(key, first);
      }
      const first = firstRuns.get(key);
      return first ? `T-${first}` : undefined;
    }
    return runId ? `T-${runId}` : cardId ? `C-${cardId}` : undefined;
  };
  const ownerCard = (card: Row) => ({
    ...view(card),
    runId: card.run_id ?? null,
    subject: card.lane ?? "",
    taskId: taskId(card.rule, card.lane, card.run_id, card.id),
  });
  return {
    now: iso(now),
    timezone: rules.timezone,
    spending: spendingOf(all, now, rules.timezone),
    totals: { ...tally(counts), attention: openCards.length },
    cards: openCards.map(ownerCard),
    supportsStandaloneTasks: true,
    supportsBusinessStages: true,
    supportsAppHandoff: true,
    supportsLatestSessionRetry: true,
    supportsLocalRecords: true,
    issueDispositions,
    issueStatuses,
    manualStatusLabels,
    recentCards: recentCards.map(ownerCard),
    sources: Object.entries(rules.sources).map(([id, { name }]) => {
      const events = all<Row>("SELECT COUNT(*) AS n FROM events WHERE source = ?", [id])[0].n as number;
      return { id, name, events };
    }),
    lines: rules.rules.map((rule) => ({
      id: rule.name,
      name: rule.name,
      group: rule.group,
      agent: rule.to,
      source: eventRule(rule) ? rule.when.source : SCHEDULE,
      types: eventRule(rule) ? rule.when.types : [],
      every: eventRule(rule) ? null : describeCron(cronOf(rule)),
      next: eventRule(rule) ? null : iso(nextRun(parseCron(cronOf(rule))!, now, rules.timezone)!),
      totals: tally(counts.filter((row) => row.rule === rule.name)),
    })),
    elsewhere: rules.elsewhere.map(({ name, source, to, cron, where }) => {
      const next = iso(nextRun(parseCron(cron)!, now, rules.timezone) ?? now);
      return { id: name, name, source, agent: to, cron, every: describeCron(cron), next, where };
    }),
    agents: Object.entries(rules.agents).map(([id, { name, use, worker }]) => {
      const totals = tally(counts.filter((row) => row.agent === id));
      return { id, name, use, worker, ...presence(`worker:${worker}`), totals };
    }),
    channels: Object.entries(rules.channels).map(([id, { name }]) => ({ id, name, ...presence(`channel:${id}`) })),
    runs: visible.map((run) => ({
      id: run.id as number,
      taskId: taskId(run.rule, run.lane, run.id),
      number: run.lane
        ? (all<{ n: number }>("SELECT COUNT(*) AS n FROM runs WHERE rule=? AND lane=? AND id<=?", [
            run.rule,
            run.lane,
            run.id,
          ])[0]?.n ?? 1)
        : 1,
      rule: run.rule,
      subject: run.lane,
      agent: run.agent,
      agentUse: agentUse ? agentUse(run) : (rules.agents[run.agent]?.use ?? null),
      agentModel:
        (run.model as string | null | undefined) ??
        (agentModel ? agentModel(run) : (rules.agents[run.agent]?.model ?? null)),
      state: run.state,
      sessionBlocked: Boolean(run.session_blocked),
      attempts: run.attempts,
      createdAt: run.created_at,
      claimedAt: run.claimed_at,
      finishedAt: run.finished_at,
      notBefore: run.not_before,
      summary: run.summary ?? "",
      error: run.error ?? "",
      link: run.link ?? "",
      session: run.session,
      usage: run.usage ? JSON.parse(run.usage) : null,
      stopping: run.cancel_at !== null,
      events: all<Row>(EVENTS_OF_RUN, [run.id]),
    })),
    hasMore,
    nextBefore: hasMore ? page[PAGE - 1].id : null,
    timers: all<Row>(
      "SELECT id, rule, lane, key, agent, cwd, related, at, about, created_at FROM timers WHERE event_id IS NULL ORDER BY at ASC, id ASC",
    ).map((timer) => ({
      id: timer.id as number,
      rule: timer.rule as string,
      subject: timer.lane as string,
      key: timer.key as string,
      agent: (timer.agent as string | null) ?? rules.rules.find((item) => item.name === timer.rule)?.to ?? null,
      cwd: (timer.cwd as string | null) ?? null,
      related: timer.related ? JSON.parse(timer.related as string) : [],
      at: timer.at as string,
      about: (timer.about as string) ?? "",
      createdAt: timer.created_at as string,
    })),
    recentTimers: all<Row>(
      "SELECT id, rule, lane, key, agent, cwd, related, at, about, created_at, event_id FROM timers WHERE event_id IS NOT NULL ORDER BY at DESC, id DESC LIMIT 30",
    ).map((timer) => ({
      id: timer.id as number,
      rule: timer.rule as string,
      subject: timer.lane as string,
      key: timer.key as string,
      agent: (timer.agent as string | null) ?? rules.rules.find((item) => item.name === timer.rule)?.to ?? null,
      cwd: (timer.cwd as string | null) ?? null,
      related: timer.related ? JSON.parse(timer.related as string) : [],
      at: timer.at as string,
      about: (timer.about as string) ?? "",
      createdAt: timer.created_at as string,
      eventId: timer.event_id as number,
    })),
    unrouted: unrouted(),
  };
}
