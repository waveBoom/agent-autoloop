import type { SQLInputValue } from "node:sqlite";

type Read = <T>(sql: string, params?: SQLInputValue[]) => T[];
type Round = { rule?: string; state: string; createdAt?: string; claimedAt?: string; finishedAt?: string };
type Disposition = {
  stage?: string;
  stageLabel?: string;
  closed?: number;
  manualStatus?: string;
  manualLabel?: string;
  latestProgress?: string;
};
type CreatedEvent = { summary?: string; detail?: string };

export const manualStatusLabels: Record<string, string> = {
  accepted: "已受理",
  investigating: "排查中",
  conclusion_review: "待确认结论",
  planning: "方案中",
  plan_review: "待确认方案",
  coding: "编码中",
  coded: "编码完成",
  test_branch_pushed: "测试分支已推送",
  delivered: "分支已交付 · 待人工测试",
  testing: "已提测",
  released: "已上线",
  followup: "待跟进",
};

export type StageProgress = {
  kind: "dev" | "investigation";
  kindLabel: "开发" | "排查";
  step: number;
  total: number;
  percent: number;
  bar: string;
};

const DEV_STAGES: string[][] = [
  ["accepted"],
  ["planning"],
  ["plan_review"],
  ["coding"],
  ["coded"],
  ["test_branch_pushed", "test_merge_review", "test_merging"],
  ["deployed", "test_approved", "delivered"],
  ["testing"],
  ["released", "closed"],
];

const DEV_ONLY_STAGES = new Set([
  "coding",
  "coded",
  "test_branch_pushed",
  "test_merge_review",
  "test_merging",
  "deployed",
  "test_approved",
  "delivered",
  "testing",
  "released",
]);

export function formatProgressBar(percent: number, width = 10): string {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const filled = Math.round((clamped / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

export function asksForInvestigation(summary: string, detail: string) {
  const title = summary.replace(/^[A-Z][A-Z0-9_-]*-\d+\s+/i, "");
  const tagPrefix = /^(?:[ \t]*\[[^\]]+\])+[ \t]*/.exec(title)?.[0] ?? "";
  const titleTags = [...tagPrefix.matchAll(/\[([^\]]+)\]/g)].map((match) => match[1]);
  const titleText = title.slice(tagPrefix.length);
  const heading =
    /^(?:bug[ \t]*(?:问题)?排查|问题排查|故障排查|异常排查|原因排查|逻辑确认|问题确认|影响确认|影响评估|逻辑核对|问题咨询|咨询)(?:[ \t]*[：:｜|]|[ \t]*$)/iu;
  const requestsCodeChange = /(?:新增|增加|修改|修复|调整|改造|实现|开发|支持|优化)/u.test(titleText);
  const titleQuestion =
    !requestsCodeChange &&
    /(?:是否(?:会)?影响|受不受影响|(?:逻辑|口径|计算方式|方式|规则|影响)(?:确认|核对)[？?]?$)/u.test(titleText);
  if (titleTags.some((tag) => heading.test(tag.trim())) || heading.test(titleText) || titleQuestion) return true;
  return detail.split(/\r?\n/).some((line) => {
    const text = line
      .trim()
      .replace(/^(?:#{1,6}|[-*+]|\d+[.)、])[ \t]+/u, "")
      .replaceAll("**", "")
      .replace(/^(?:任务|需求|Issue)类型[：:][ \t]*/iu, "");
    return (
      heading.test(text) ||
      /^(?:请|需要|本单仅需|本单只需)[ \t]*(?:先[ \t]*)?(?:排查|只读排查|定位(?:问题|原因)|核实|核对)/u.test(text) ||
      /^请[^\n，,。；;]{0,12}(?:帮忙|协助)?(?:确认|核实|核对|排查|评估)(?:[，,：:]|.*(?:是否(?:会)?影响|受影响|逻辑|口径|原因))/u.test(
        text,
      )
    );
  });
}

export function computeStageProgress(input: {
  status: string;
  closed?: boolean;
  isInvestigation?: boolean;
  waiting?: boolean;
  active?: boolean;
  queued?: boolean;
  cycleConfirmed?: boolean;
  hasRuns?: boolean;
  accepted?: boolean;
}): StageProgress | null {
  const { status, closed, isInvestigation, waiting, active, queued, cycleConfirmed, hasRuns, accepted } = input;
  if (!closed && status === "unaccepted" && !hasRuns && !accepted) return null;
  const investigation =
    (Boolean(isInvestigation) || status === "investigating" || status === "conclusion_review") &&
    !DEV_ONLY_STAGES.has(status);
  if (investigation) {
    const total = 4;
    let step = 1;
    if (closed || status === "closed") step = 4;
    else if (cycleConfirmed && !waiting && !active && !queued) step = 4;
    else if (waiting || status === "waiting" || status === "plan_review" || status === "conclusion_review") step = 3;
    else if (
      active ||
      status === "running" ||
      status === "planning" ||
      status === "investigating" ||
      status === "followup"
    )
      step = 2;
    else if (queued || status === "queued" || status === "accepted") step = 1;
    const percent = Math.round((step / total) * 100);
    return { kind: "investigation", kindLabel: "排查", step, total, percent, bar: formatProgressBar(percent) };
  }
  const total = DEV_STAGES.length;
  let step: number;
  if (closed || status === "closed") {
    step = total;
  } else {
    const idx = DEV_STAGES.findIndex((group) => group.includes(status));
    if (idx >= 0) step = idx + 1;
    else if (waiting || status === "waiting") step = 3;
    else if (active || status === "running") step = 2;
    else step = 1;
  }
  const percent = Math.round((step / total) * 100);
  return { kind: "dev", kindLabel: "开发", step, total, percent, bar: formatProgressBar(percent) };
}

export function issueProgress(all: Read, subject: string, rule?: string, accepted = false) {
  const scope = rule === undefined ? "" : " AND json_extract(data,'$.rule')=?";
  const params = rule === undefined ? [subject] : [subject, rule];
  const runs = all<Round>(
    `SELECT json_extract(data,'$.rule') AS rule, json_extract(data,'$.state') AS state, json_extract(data,'$.created_at') AS createdAt,
      json_extract(data,'$.claimed_at') AS claimedAt, json_extract(data,'$.finished_at') AS finishedAt
    FROM projections WHERE collection='runs' AND json_extract(data,'$.lane')=?${scope}
    ORDER BY json_extract(data,'$.id') DESC`,
    params,
  );
  const waiting =
    all(
      `SELECT 1 FROM projections WHERE collection='cards' AND json_extract(data,'$.lane')=?${scope}
    AND json_extract(data,'$.state')='open' AND json_extract(data,'$.kind')='ask' LIMIT 1`,
      params,
    ).length > 0;
  const dispositions = all<Disposition>(
    `SELECT json_extract(data,'$.stage') AS stage, json_extract(data,'$.stageLabel') AS stageLabel,
      json_extract(data,'$.closed') AS closed,
      json_extract(data,'$.manualStatus.status') AS manualStatus,
      json_extract(data,'$.manualStatus.label') AS manualLabel,
      json_extract(data,'$.progressNotes[#-1].text') AS latestProgress
    FROM projections WHERE collection='config' AND json_extract(data,'$.subject')=?${scope} LIMIT 2`,
    params,
  );
  const created = all<CreatedEvent>(
    `SELECT json_extract(data,'$.summary') AS summary, json_extract(data,'$.detail') AS detail
    FROM projections WHERE collection='events' AND json_extract(data,'$.source')='octo-issue'
      AND json_extract(data,'$.subject')=? AND json_extract(data,'$.type') LIKE '%.created'
    ORDER BY json_extract(data,'$.id') DESC LIMIT 1`,
    [subject],
  )[0];
  const latestCycleAt = all<{ receivedAt?: string }>(
    `SELECT json_extract(data,'$.received_at') AS receivedAt
    FROM projections WHERE collection='events' AND json_extract(data,'$.source')='octo-issue'
      AND json_extract(data,'$.subject')=? AND (json_extract(data,'$.type') LIKE '%.created' OR json_extract(data,'$.type') LIKE '%.comment')
    ORDER BY json_extract(data,'$.id') DESC LIMIT 1`,
    [subject],
  )[0]?.receivedAt;
  const latestConfirmedAt = all<{ completedAt?: string }>(
    `SELECT coalesce(json_extract(data,'$.closed_at'), json_extract(data,'$.decided_at')) AS completedAt
    FROM projections WHERE collection='cards' AND json_extract(data,'$.lane')=?${scope}
      AND json_extract(data,'$.kind')='ask' AND json_extract(data,'$.state') IN ('decided','done')
      AND json_extract(data,'$.choice')=0
    ORDER BY json_extract(data,'$.id') DESC LIMIT 1`,
    params,
  )[0]?.completedAt;
  const disposition = dispositions.length === 1 ? dispositions[0] : undefined;
  const active = runs.some(({ state }) => state === "claimed" || state === "running");
  const queued = runs.some(({ state }) => state === "queued");
  const cycleConfirmed = Boolean(latestConfirmedAt && (!latestCycleAt || latestConfirmedAt >= latestCycleAt));
  let status = "unaccepted";
  let label = "尚未受理";
  if (disposition?.closed === 1) [status, label] = ["closed", "已结案"];
  else if (disposition?.stage && disposition.stageLabel) [status, label] = [disposition.stage, disposition.stageLabel];
  else if (runs.some(({ state }) => state === "unknown")) [status, label] = ["unknown", "状态待核对"];
  else if (active) [status, label] = ["running", "进行中"];
  else if (queued) [status, label] = ["queued", "排队中"];
  else if (waiting) [status, label] = ["waiting", "待确认或回复"];
  else if (disposition?.stage === "testing") [status, label] = ["testing", "提测中"];
  else if (runs.length) [status, label] = ["followup", "待跟进"];
  else if (accepted) [status, label] = ["accepted", "已受理，等待处理"];
  const effectiveStatus = status === "closed" ? "closed" : (disposition?.manualStatus ?? status);
  const isInvestigation = created
    ? asksForInvestigation(String(created.summary ?? ""), String(created.detail ?? ""))
    : false;
  const progress = computeStageProgress({
    status: effectiveStatus,
    closed: disposition?.closed === 1,
    isInvestigation,
    waiting,
    active,
    queued,
    cycleConfirmed,
    hasRuns: runs.length > 0,
    accepted,
  });
  let displayLabel = status === "closed" ? label : (disposition?.manualLabel ?? label);
  if (progress?.kind === "investigation" && status !== "closed" && !disposition?.manualLabel) {
    displayLabel =
      progress.step === 4
        ? "已回复结论"
        : progress.step === 3
          ? "待确认结论"
          : progress.step === 2
            ? "排查中"
            : "已受理";
  }
  return {
    status,
    label,
    displayLabel,
    latestProgress: disposition?.latestProgress,
    runs,
    active,
    waiting,
    progress,
    cycleConfirmed,
  };
}
