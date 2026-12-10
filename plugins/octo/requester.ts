import { createHash } from "node:crypto";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { formatProgressBar, issueProgress, type StageProgress } from "../../kernel/issue-progress.ts";
import { issueTitleLine, issueUrl } from "./intake.ts";

export const stages = {
  materials: "需要补充材料",
  review: "可以开始验收",
  delivered: "已有交付结论",
};
type Stage = keyof typeof stages;
type Issue = { issue: string; url: string | null; sender: string; identifier?: string | null };
const shortId = /^[A-Za-z][A-Za-z0-9_-]*-\d+$/;

function intakeFields(db: DatabaseSync, fields: string[]) {
  const columns = new Set(
    db
      .prepare("PRAGMA table_info(octo_intake)")
      .all()
      .map((row) => row.name),
  );
  return fields.map((field) => (columns.has(field) ? field : `NULL AS ${field}`)).join(", ");
}

async function deliverOnce(db: DatabaseSync, id: string, stage: string, deliver: () => Promise<string>) {
  db.exec(`CREATE TABLE IF NOT EXISTS octo_requester_notice (
    issue TEXT NOT NULL, stage TEXT NOT NULL, ref TEXT, PRIMARY KEY (issue,stage)
  )`);
  const claim = db.prepare("INSERT OR IGNORE INTO octo_requester_notice (issue,stage) VALUES (?,?)").run(id, stage);
  if (!claim.changes) {
    const prior = db.prepare("SELECT ref FROM octo_requester_notice WHERE issue=? AND stage=?").get(id, stage);
    if (typeof prior?.ref === "string") return prior.ref;
    throw new Error("此前发送结果待人工核对");
  }
  try {
    const ref = await deliver();
    db.prepare("UPDATE octo_requester_notice SET ref=? WHERE issue=? AND stage=?").run(ref, id, stage);
    return ref;
  } catch {
    throw new Error("发送结果待人工核对");
  }
}

export function clarificationNotification(
  db: DatabaseSync,
  issue: string,
  label: string,
  sender: string,
  title?: string,
  url?: string,
) {
  const text = [
    `Issue ${label} · 待补充资料`,
    ...issueTitleLine(title),
    "目前无法确认项目归属，暂未安排 Agent。",
    "请为原 Issue 设置对应的项目标签，或在正文加一行「项目：规则别名」。标签和正文都有填写时，请保持一致。",
    "补齐后，下一轮定时采集会重新核对。",
    ...(issueUrl(url) ? [url] : []),
  ].join("\n");
  return { sender, text, send: (deliver: () => Promise<string>) => deliverOnce(db, issue, "clarification", deliver) };
}

type NoticeRoute = { intakeChannel: string; requesterChannel: string };
type ObservedRequester = { workspace: string; issue: string; sender: string; identifier?: string; url?: string };

export function rememberObservedRequester(db: DatabaseSync, entry: ObservedRequester) {
  db.exec(`CREATE TABLE IF NOT EXISTS octo_observed_requester (
    workspace TEXT NOT NULL, issue TEXT NOT NULL, sender TEXT NOT NULL, identifier TEXT, url TEXT,
    PRIMARY KEY (workspace,issue)
  )`);
  db.prepare("INSERT OR IGNORE INTO octo_observed_requester VALUES (?,?,?,?,?)").run(
    entry.workspace,
    entry.issue,
    entry.sender,
    entry.identifier ?? null,
    issueUrl(entry.url) ?? null,
  );
  const row = db
    .prepare("SELECT sender FROM octo_observed_requester WHERE workspace=? AND issue=?")
    .get(entry.workspace, entry.issue);
  if (row?.sender !== entry.sender) throw new Error("Issue 创建人与此前核对的记录不符");
}

function tableExists(db: DatabaseSync, table: string) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table));
}

export function confirmedRequester(db: DatabaseSync, id: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='octo_intake'").get()) return;
  const matches = db
    .prepare(`SELECT sender, url, ${intakeFields(db, ["title"])} FROM octo_intake WHERE issue=? AND state='created'`)
    .all(id);
  const sender = matches[0]?.sender;
  if (matches.length !== 1 || typeof sender !== "string" || !sender) return;
  return { sender, url: issueUrl(matches[0].url), title: matches[0].title };
}

export function declaredRequesterName(description: string) {
  const field =
    /^[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?(?:(?:提需人|需求方)|\*\*(?:提需人|需求方)\*\*)[ \t]*[：:][ \t]*([^\r\n]*)/gm;
  const heading =
    /^[ \t]*#{1,6}[ \t]*(?:提需人|需求方)[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*(?:(?:[-*+]|\d+[.)])[ \t]+)?([^\r\n#][^\r\n]*)/gm;
  const names = [...description.matchAll(field)].map((match) => match[1].split(/[ \t]+通知渠道[：:]/, 1)[0].trim());
  for (const match of description.matchAll(heading)) {
    const value = match[1].split(/[ \t]+通知渠道[：:]/, 1)[0].trim();
    if (value && !/^(?:提需人|需求方|\*\*(?:提需人|需求方)\*\*)[ \t]*[：:]/.test(value)) names.push(value);
  }
  if (!names.length) return;
  const unique = [...new Set(names)];
  return { name: unique.length === 1 && unique[0].length <= 100 ? unique[0] : "" };
}

export function rememberDeclaredRequester(db: DatabaseSync, workspace: string, issue: string, sender: string | null) {
  db.exec(`CREATE TABLE IF NOT EXISTS octo_declared_requester (
    workspace TEXT NOT NULL, issue TEXT NOT NULL, sender TEXT, PRIMARY KEY (workspace, issue)
  )`);
  db.prepare("INSERT INTO octo_declared_requester VALUES (?,?,?) ON CONFLICT DO UPDATE SET sender=excluded.sender").run(
    workspace,
    issue,
    sender,
  );
}

function declaredSender(db: DatabaseSync, issue: string, workspace?: string) {
  if (!tableExists(db, "octo_declared_requester")) return;
  const matches = workspace
    ? db.prepare("SELECT sender FROM octo_declared_requester WHERE workspace=? AND issue=?").all(workspace, issue)
    : db.prepare("SELECT sender FROM octo_declared_requester WHERE issue=?").all(issue);
  if (!matches.length) return;
  if (matches.length !== 1 || typeof matches[0].sender !== "string") throw new Error("无法唯一核实正文中的提需人");
  return matches[0].sender;
}

function observedSender(db: DatabaseSync, workspace: string, issue: string) {
  if (!tableExists(db, "octo_observed_requester")) return;
  return db.prepare("SELECT sender FROM octo_observed_requester WHERE workspace=? AND issue=?").get(workspace, issue)
    ?.sender;
}

export function businessClarificationNotice(
  db: DatabaseSync,
  issue: { id: string; workspace: string; summary: string; link: string },
  clarification: string,
) {
  const requester = confirmedRequester(db, issue.id);
  const sender =
    declaredSender(db, issue.id, issue.workspace) ?? requester?.sender ?? observedSender(db, issue.workspace, issue.id);
  if (typeof sender !== "string" || !sender) throw new Error("找不到已核验的需求方");
  const label = /^[A-Z][A-Z0-9_-]*-\d+(?=\s|$)/.exec(issue.summary)?.[0] ?? issue.id;
  const url = issueUrl(issue.link);
  const details = clarification.replace(/\s*\r?\n\s*/g, " ").trim();
  const text = [
    `Issue ${label} · 待补充资料`,
    ...issueTitleLine(label === issue.id ? issue.summary : issue.summary.slice(label.length).trim()),
    `请在原 Issue 评论补充：${details}`,
    ...(url ? [url] : []),
  ].join("\n");
  const key = `business-clarification:${createHash("sha256").update(details).digest("hex")}`;
  return { sender, text, send: (deliver: () => Promise<string>) => deliverOnce(db, issue.id, key, deliver) };
}

function parseNoticeStage(
  stage: string,
): { kind: "test" | "conclusion"; cycle?: number; project?: string } | undefined {
  const base = stage.replace(/:[a-f0-9]{64}$/, "");
  if (base.startsWith("[")) {
    try {
      const parsed = JSON.parse(base);
      const cycle = typeof parsed[1] === "number" && Number.isFinite(parsed[1]) ? parsed[1] : undefined;
      if (Array.isArray(parsed) && parsed[0] === "test") {
        return { kind: "test", cycle, project: typeof parsed[3] === "string" ? parsed[3] : undefined };
      }
      if (Array.isArray(parsed) && parsed[0] === "conclusion") {
        return { kind: "conclusion", cycle, project: typeof parsed[2] === "string" ? parsed[2] : undefined };
      }
    } catch {}
    return;
  }
  if (base.startsWith("test:")) {
    const cycle = Number(base.slice("test:".length));
    return { kind: "test", ...(Number.isFinite(cycle) && { cycle }) };
  }
  if (base.startsWith("conclusion:")) {
    const cycle = Number(base.split(":")[1]);
    return { kind: "conclusion", ...(Number.isFinite(cycle) && { cycle }) };
  }
}

function priorNoticeCount(
  db: DatabaseSync,
  issueId: string,
  kind: "test" | "conclusion",
  project: string | undefined,
  currentCycle: number,
  currentKey: string,
) {
  if (!tableExists(db, "octo_requester_notice")) return 0;
  const rows = db
    .prepare("SELECT stage FROM octo_requester_notice WHERE issue=? AND ref IS NOT NULL AND stage!=?")
    .all(issueId, currentKey) as { stage: string }[];
  const cycles = new Set<number>();
  for (const { stage } of rows) {
    const parsed = parseNoticeStage(stage);
    if (
      parsed?.kind === kind &&
      parsed.project === project &&
      parsed.cycle !== undefined &&
      parsed.cycle < currentCycle
    ) {
      cycles.add(parsed.cycle);
    }
  }
  return cycles.size;
}

export function findCycleConclusionNotice(
  db: DatabaseSync,
  issueId: string,
  cycle: number,
  currentProject?: string,
): { project?: string; ref: string } | undefined {
  if (!tableExists(db, "octo_requester_notice")) return;
  const rows = db
    .prepare("SELECT stage, ref FROM octo_requester_notice WHERE issue=? AND ref IS NOT NULL")
    .all(issueId) as { stage: string; ref: string }[];
  for (const { stage, ref } of rows) {
    const parsed = parseNoticeStage(stage);
    if (parsed?.kind === "conclusion" && parsed.cycle === cycle && parsed.project !== currentProject) {
      return { project: parsed.project, ref };
    }
  }
}

export function conclusionNotification(
  db: DatabaseSync,
  issue: {
    id: string;
    workspace: string;
    label: string;
    title?: string;
    url?: string;
    cycle: number;
    project?: string;
    requester?: string;
    kind?: "conclusion" | "reply";
  },
  summary: string,
) {
  const requester = confirmedRequester(db, issue.id);
  const sender =
    issue.requester?.trim() ||
    (declaredSender(db, issue.id, issue.workspace) ??
      requester?.sender ??
      observedSender(db, issue.workspace, issue.id));
  if (typeof sender !== "string" || !sender) throw new Error("找不到已核验的需求方");
  const details = summary.replace(/\s*\r?\n\s*/g, " ").trim();
  const clipped = [...details].length > 120 ? `${[...details].slice(0, 100).join("")}…` : details;
  const hash = createHash("sha256")
    .update(details || "default")
    .digest("hex");
  const key = issue.project
    ? JSON.stringify(["conclusion", issue.cycle, issue.project, hash])
    : `conclusion:${issue.cycle}:${hash}`;
  const round = priorNoticeCount(db, issue.id, "conclusion", issue.project, issue.cycle, key) + 1;
  const followup = round >= 2;
  const isReply = issue.kind === "reply";
  const label = isReply ? (followup ? "本轮回复" : "回复摘要") : followup ? "本轮解决/答复" : "结论摘要";
  const headingStatus = isReply
    ? followup
      ? `第 ${round} 轮回复`
      : "已有新回复"
    : followup
      ? `第 ${round} 轮追问已有结论`
      : "已有排查/确认结论";
  const bodyLine = !clipped
    ? isReply
      ? followup
        ? "本轮已有新回复，详情请查看原 Issue 评论。"
        : "已有新回复，详情请查看原 Issue 评论。"
      : followup
        ? "本轮追问已有新结论，详细结论请查看原 Issue 评论。"
        : "已有排查/确认结论，详细结论请查看原 Issue 评论。"
    : clipped === details
      ? `${label}：${clipped}（详情见原 Issue 评论）`
      : `${label}：${clipped}（${isReply ? "详细内容" : "详细结论"}较长，请查看原 Issue 评论）`;
  const url = issueUrl(issue.url) ?? requester?.url;
  const text = [
    `Issue ${issue.label} · ${issue.project ? `${issue.project} · ` : ""}${headingStatus}`,
    ...issueTitleLine(issue.title || requester?.title),
    bodyLine,
    ...(url ? [url] : []),
  ].join("\n");
  return { sender, text, send: (deliver: () => Promise<string>) => deliverOnce(db, issue.id, key, deliver) };
}

export function milestoneNotification(
  db: DatabaseSync,
  issue: {
    id: string;
    workspace: string;
    label: string;
    title?: string;
    url?: string;
    cycle: number;
    version?: string;
    project?: string;
    changeSummary?: string;
    requester?: string;
  },
  stage: "test" | "release",
  route: NoticeRoute,
  testAddress?: string,
  testNote?: string,
) {
  const requester = confirmedRequester(db, issue.id);
  const sender =
    issue.requester?.trim() ||
    (declaredSender(db, issue.id, issue.workspace) ??
      requester?.sender ??
      observedSender(db, issue.workspace, issue.id));
  if (typeof sender !== "string" || !sender) throw new Error("找不到已核验的需求方");
  const note = stage === "test" ? testNote?.trim().replace(/\s*\r?\n\s*/g, " ") : undefined;
  const deliveryKey = issue.project
    ? JSON.stringify([stage, issue.cycle, issue.version, issue.project])
    : issue.version
      ? JSON.stringify([stage, issue.cycle, issue.version])
      : `${stage}:${issue.cycle}`;
  const variant = note
    ? createHash("sha256")
        .update(JSON.stringify([testAddress, note]))
        .digest("hex")
    : undefined;
  const noticeKey = variant ? `${deliveryKey}:${variant}` : deliveryKey;
  const round =
    stage === "test" ? priorNoticeCount(db, issue.id, "test", issue.project, issue.cycle, noticeKey) + 1 : 1;
  const followup = stage === "test" && round >= 2;
  const rawChange = followup ? (issue.changeSummary?.replace(/\s*\r?\n\s*/g, " ").trim() ?? "") : "";
  const clippedChange =
    [...rawChange].length > 120 ? `${[...rawChange].slice(0, 100).join("")}…（详情见原 Issue 评论）` : rawChange;
  const headingStage =
    stage === "release" ? "需求已上线" : followup ? `第 ${round} 轮可测（问题已修复）` : "可以开始测试";
  const text = [
    `Issue ${issue.label} · ${issue.project ? `${issue.project} · ` : ""}${headingStage}`,
    ...issueTitleLine(issue.title || requester?.title),
    ...(clippedChange ? [`本轮修复/解决：${clippedChange}`] : []),
    stage === "test"
      ? followup
        ? "请按最新反馈复测。如有其他问题，请在原 Issue 评论反馈。"
        : "请验证需求。如有问题，请在原 Issue 评论反馈。"
      : "需求已上线，请查看原 Issue 了解交付内容。",
    ...(stage === "test" && testAddress ? [`测试地址：${testAddress}`] : []),
    ...(note ? [`测试说明：${note}`] : []),
    ...(issue.url ? [issue.url] : []),
  ].join("\n");
  return {
    sender,
    text,
    send: (deliver: () => Promise<string>) => deliverOnce(db, issue.id, noticeKey, deliver),
  };
}

export function startNotification(
  db: DatabaseSync,
  id: string,
  route: NoticeRoute,
  identifier?: string,
  link?: string,
  verifiedCreator?: string,
  title?: string,
  workspace?: string,
) {
  const requester = confirmedRequester(db, id);
  const sender = declaredSender(db, id, workspace) ?? requester?.sender ?? verifiedCreator;
  if (!sender) return;
  const label = identifier && /^[A-Za-z0-9_-]{1,80}$/.test(identifier) ? identifier : id;
  const url = issueUrl(link) ?? requester?.url;
  const text = [
    `Issue ${label} · 已入队`,
    ...issueTitleLine(title || requester?.title),
    "Hub 已接收 Issue。当前状态请以查进度结果为准。",
    ...(url ? [url] : []),
    `查进度命令：/查进度 ${label}`,
  ].join("\n");
  return {
    sender,
    pending() {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='octo_requester_notice'").get())
        return true;
      const row = db.prepare("SELECT ref FROM octo_requester_notice WHERE issue=? AND stage='started'").get(id);
      if (!row) return true;
      if (typeof row.ref === "string") return false;
      throw new Error("此前发送结果待人工核对");
    },
    send(deliver: (channel: string, text: string, uid: string) => Promise<string>) {
      return deliverOnce(db, id, "started", () => deliver(route.requesterChannel, text, sender));
    },
  };
}

function prepareReturnChannel(db: DatabaseSync) {
  db.exec("CREATE TABLE IF NOT EXISTS octo_requester_dm (sender TEXT PRIMARY KEY, channel TEXT NOT NULL)");
}

export function requesterProgress(
  db: DatabaseSync | undefined,
  hub: DatabaseSync,
  workspace: string,
  sender: string,
  label: string,
  dm?: string,
  includeTimeline = false,
  groupAccess = false,
):
  | {
      label: string;
      state: string;
      publicState: string;
      progress?: StageProgress;
      latestProgress?: string;
      projects?: { rule: string; state: string; latestProgress?: string; progress?: StageProgress | null }[];
      receivedAt?: string;
      url?: string;
      timeline?: { state: string; at: string | undefined }[];
    }
  | undefined {
  if (!sender) return;
  const prefix = `loop:${workspace}:`;
  const candidates = (
    groupAccess
      ? hub
          .prepare(
            `SELECT DISTINCT substr(subject, length(?) + 1) AS issue, NULL AS url
        FROM (SELECT json_extract(data,'$.subject') AS subject, json_extract(data,'$.summary') AS summary
          FROM projections
          WHERE collection='events' AND json_extract(data,'$.source')='octo-issue'
          AND json_extract(data,'$.type') LIKE '%.created')
        WHERE substr(subject, 1, length(?))=?
        AND (substr(subject, length(?) + 1)=? OR upper(substr(summary, 1, instr(summary || ' ', ' ') - 1))=?)`,
          )
          .all(prefix, prefix, prefix, prefix, label, label.toUpperCase())
      : db && tableExists(db, "octo_intake")
        ? db
            .prepare(
              `SELECT issue, url, ${intakeFields(db, ["identifier"])} FROM octo_intake WHERE state='created' AND sender=?`,
            )
            .all(sender)
        : []
  ) as Issue[];
  if (!groupAccess && db && tableExists(db, "octo_observed_requester")) {
    const extra = db
      .prepare("SELECT issue,url,identifier FROM octo_observed_requester WHERE workspace=? AND sender=?")
      .all(workspace, sender) as Issue[];
    const hasIntake = tableExists(db, "octo_intake");
    const botOwned = hasIntake ? db.prepare("SELECT 1 FROM octo_intake WHERE issue=? AND state='created'") : undefined;
    candidates.push(...extra.filter((entry) => !botOwned?.get(entry.issue)));
  }
  if (!candidates.length) return;
  const latestEvent =
    hub.prepare(`SELECT json_extract(data,'$.summary') AS summary, json_extract(data,'$.link') AS link,
    json_extract(data,'$.received_at') AS receivedAt, json_extract(data,'$.routed') AS routed
    FROM projections WHERE collection='events' AND json_extract(data,'$.source')='octo-issue'
    AND json_extract(data,'$.subject')=? AND json_extract(data,'$.type') LIKE '%.created'
    ORDER BY json_extract(data,'$.id')`);
  const match = candidates.flatMap((issue) => {
    const subject = prefix + issue.issue;
    const events = latestEvent.all(subject);
    const event = events.at(-1);
    const identifier = typeof event?.summary === "string" ? event.summary.split(" ", 1)[0] : "";
    return issue.issue === label ||
      [identifier, issue.identifier].some((value) => value?.toUpperCase() === label.toUpperCase())
      ? [{ issue, subject, event, events }]
      : [];
  });
  if (match.length !== 1) return;
  const [{ issue, subject, event, events }] = match;
  const routed = [
    ...new Set<string>(events.flatMap(({ routed }) => (typeof routed === "string" ? JSON.parse(routed) : []))),
  ];
  const read = <T>(sql: string, params: SQLInputValue[] = []) => hub.prepare(sql).all(...params) as T[];
  const projects =
    routed.length > 1
      ? routed.map((rule) => {
          const progress = issueProgress(read, subject, rule, true);
          return {
            rule,
            state: progress.displayLabel,
            latestProgress: progress.latestProgress,
            progress: progress.progress,
          };
        })
      : undefined;
  const {
    runs,
    active,
    waiting,
    displayLabel: publicState,
    latestProgress,
    progress: singleProgress,
  } = issueProgress(read, subject, routed.length === 1 ? routed[0] : undefined, Boolean(event));
  const summaryProgress = (() => {
    if (!projects?.length) return singleProgress;
    const valid = projects
      .map((item) => item.progress)
      .filter((item): item is NonNullable<typeof item> => Boolean(item));
    if (!valid.length) return singleProgress;
    const avg = Math.round(valid.reduce((sum, item) => sum + item.percent, 0) / valid.length);
    const total = valid.reduce((sum, item) => sum + item.total, 0);
    const step = valid.reduce((sum, item) => sum + item.step, 0);
    return {
      kind: valid.every((item) => item.kind === "investigation") ? ("investigation" as const) : ("dev" as const),
      kindLabel: valid.every((item) => item.kind === "investigation") ? ("排查" as const) : ("开发" as const),
      step,
      total,
      percent: avg,
      bar: formatProgressBar(avg),
    };
  })();
  const states: Record<string, string> = {
    queued: "排队中",
    claimed: "运行中",
    running: "运行中",
    done: "最近一轮已完成",
    failed: "最近一轮执行失败",
    cancelled: "最近一轮已取消",
    unknown: "执行状态待核对",
  };
  const state = active
    ? "运行中"
    : waiting
      ? "等待负责人确认"
      : (states[String(runs[0]?.state)] ?? (event ? "已采集，等待安排" : "尚未进入 Hub"));
  const timelineLabel = (text: string, rule?: string) => (projects && rule ? `${rule} · ${text}` : text);
  const timeline = includeTimeline
    ? [
        ...hub
          .prepare(
            `SELECT json_extract(data,'$.type') AS type, json_extract(data,'$.received_at') AS at,
              json_extract(data,'$.routed[0]') AS rule
      FROM projections WHERE collection='events' AND json_extract(data,'$.source')='octo-issue'
      AND json_extract(data,'$.subject')=? ORDER BY json_extract(data,'$.id') DESC LIMIT 12`,
          )
          .all(subject)
          .flatMap(({ type, at, rule }) =>
            typeof type === "string" && typeof at === "string"
              ? [
                  {
                    state: timelineLabel(
                      type.endsWith(".created")
                        ? "Issue 已采集"
                        : type.endsWith(".comment")
                          ? "收到 Issue 评论"
                          : type === "card.answered"
                            ? "收到负责人回复"
                            : "收到后续事件",
                      typeof rule === "string" ? rule : undefined,
                    ),
                    at,
                  },
                ]
              : [],
          ),
        ...runs
          .slice(0, 5)
          .reverse()
          .flatMap<{ state: string; at: string | undefined }>((run) => {
            const created = typeof run.createdAt === "string" ? run.createdAt : undefined;
            const claimed = typeof run.claimedAt === "string" ? run.claimedAt : undefined;
            const finished = typeof run.finishedAt === "string" ? run.finishedAt : undefined;
            const name = (states[String(run.state)] ?? "状态待核对").replace(/^最近一轮/, "执行轮次");
            const labelled = (text: string) => timelineLabel(text, run.rule);
            if (!created && !claimed && !finished) return [{ state: labelled(name), at: undefined }];
            return [
              ...(created ? [{ state: labelled("已入队"), at: created }] : []),
              ...(claimed ? [{ state: labelled("运行中"), at: claimed }] : []),
              ...(finished ? [{ state: labelled(name), at: finished }] : []),
            ];
          }),
      ]
        .sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""))
        .slice(-12)
    : undefined;
  if (dm && db && !groupAccess) {
    prepareReturnChannel(db);
    db.prepare(
      `INSERT INTO octo_requester_dm VALUES (?,?)
    ON CONFLICT(sender) DO UPDATE SET channel=excluded.channel`,
    ).run(sender, dm);
  }
  return {
    label,
    state,
    publicState: projects ? `${projects.length} 个项目` : publicState,
    ...(summaryProgress && { progress: summaryProgress }),
    ...(projects ? { projects } : latestProgress && { latestProgress }),
    receivedAt: typeof event?.receivedAt === "string" ? event.receivedAt : undefined,
    url: issueUrl(issue.url) ?? issueUrl(event?.link),
    ...(timeline && { timeline }),
  };
}

export function requesterIssues(
  db: DatabaseSync,
  hub: DatabaseSync,
  workspace: string,
  sender: string,
  trackedUid?: string,
) {
  if (!tableExists(db, "octo_intake")) return [];
  const recent = db
    .prepare(
      `SELECT issue, ${intakeFields(db, ["identifier", "assignee_uid", "assignee_name"])}
      FROM octo_intake WHERE state='created' AND sender=? ORDER BY rowid DESC LIMIT 10`,
    )
    .all(sender);
  return recent.flatMap(({ issue, identifier, assignee_uid, assignee_name }) => {
    if (typeof issue !== "string") return [];
    const progress = requesterProgress(db, hub, workspace, sender, issue);
    if (!progress) return [];
    const event = hub
      .prepare(
        `SELECT json_extract(data,'$.summary') AS summary FROM projections
      WHERE collection='events' AND json_extract(data,'$.source')='octo-issue'
      AND json_extract(data,'$.subject')=? AND json_extract(data,'$.type') LIKE '%.created'
      ORDER BY json_extract(data,'$.id') DESC LIMIT 1`,
      )
      .get(`loop:${workspace}:${issue}`);
    const short = typeof event?.summary === "string" ? event.summary.split(" ", 1)[0] : "";
    const label = shortId.test(short)
      ? short
      : typeof identifier === "string" && shortId.test(identifier)
        ? identifier
        : issue;
    const state =
      trackedUid && assignee_uid && assignee_uid !== trackedUid && progress.state === "尚未进入 Hub"
        ? "暂无 Hub 进度（提交时指派给其他人）"
        : progress.state === "尚未进入 Hub"
          ? progress.state
          : (progress.projects?.map(({ rule, state }) => `${rule} · ${state}`).join(" / ") ?? progress.publicState);
    return [{ label, state, ...(typeof assignee_name === "string" && { assignee: assignee_name }) }];
  });
}

export function notification(db: DatabaseSync, id: string, stage: Stage, route?: NoticeRoute) {
  if (!Object.hasOwn(stages, stage)) throw new Error("未知通知节点");
  if (route) {
    const requester = confirmedRequester(db, id);
    const sender = declaredSender(db, id) ?? requester?.sender;
    if (!sender) throw new Error("找不到唯一的建单人");
    const { url, title } = requester ?? {};
    const channel = route.requesterChannel;
    const text = [
      `Issue ${id}：${stages[stage]}。请查看原 Issue。`,
      ...issueTitleLine(title),
      ...(url ? [url] : []),
    ].join("\n");
    return {
      channel,
      sender,
      text,
      send(deliver: (channel: string, text: string) => Promise<string>) {
        return deliverOnce(db, id, stage, () => deliver(channel, text));
      },
    };
  }
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='octo_requester_dm'").get()) {
    throw new Error("需求方需先在机器人私聊查询一次该 Issue");
  }
  const row = db
    .prepare(
      `SELECT i.url,i.sender,d.channel FROM octo_intake i
    LEFT JOIN octo_requester_dm d ON d.sender=i.sender WHERE i.issue=? AND i.state='created'`,
    )
    .all(id);
  if (row.length !== 1) throw new Error("找不到唯一的建单人");
  const { channel, url, sender } = row[0];
  if (typeof channel !== "string" || !channel) throw new Error("需求方需先在机器人私聊查询一次该 Issue");
  const text = `Issue ${id}：${stages[stage]}。请查看原 Issue。${issueUrl(url) ? `\n${issueUrl(url)}` : ""}`;
  return {
    channel,
    sender: String(sender),
    text,
    send(deliver: (channel: string, text: string) => Promise<string>) {
      return deliverOnce(db, id, stage, () => deliver(channel, text));
    },
  };
}
