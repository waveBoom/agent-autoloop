import { setTimeout as pause } from "node:timers/promises";

type Route = { endpoint: string; token: string; channelId: string; channelType: number };
type Scope = Route & { approver: string };
type Question = {
  id: number;
  title: string;
  text: string;
  options: string[];
  state?: string;
  choice?: number | null;
  result?: string | null;
  testReview?: true;
  sourceLink?: string;
  rule?: string | null;
  agent?: string | null;
  agentName?: string;
  taskId?: string;
  round?: number;
  trigger?: string;
};
type Click = { card: number; choice?: number; followup?: true; ref: string; by: string; text?: string };
const decimal = /^[1-9]\d*$/;
const noteId = "approval-note";
const maxNoteLength = 1_000;
const shortChoices: Record<string, string> = {
  确认方案和范围: "确认方案",
  退回修改: "退回",
  "已登录，继续自测": "已登录",
  暂缓自测: "暂缓",
  "已连接飞连网络，继续本地自测": "继续自测",
  跳过完整自测并确认提测: "跳过自测并提测",
};

export function cardOriginLine(
  card: Pick<Question, "taskId" | "rule" | "agent" | "agentName" | "round" | "trigger">,
): string | undefined {
  const parts = [
    card.taskId,
    card.rule || undefined,
    card.agentName || card.agent || undefined,
    card.round ? `第 ${card.round} 轮` : undefined,
    card.trigger ? `触发：${card.trigger}` : undefined,
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : undefined;
}

export function approvalPayload(card: Question, ordinaryReply = false) {
  const open = card.state === undefined || card.state === "open";
  const delivery = card.testReview || card.options[0] === "确认交付测试";
  const sourceLink = approvalSourceLink(card.sourceLink);
  const status = ordinaryReply
    ? open
      ? { label: "待补资料或回复", color: "accent" }
      : card.state === "closed"
        ? { label: "已关闭" }
        : card.choice == null
          ? { label: "已追加指令继续对话", color: "accent" }
          : { label: "已记录回复" }
    : open
      ? { label: "待你审批", color: "accent" }
      : card.state === "closed"
        ? { label: "审批已关闭" }
        : card.choice == null
          ? { label: "已追加指令继续对话", color: "accent" }
          : card.choice === 0
            ? { label: delivery ? "已确认提测" : "已确认方案", color: "good" }
            : card.choice === 1
              ? { label: delivery ? "已退回，暂不通知" : "已退回修改", color: "warning" }
              : { label: "已记录决定" };
  const origin = cardOriginLine(card);
  const replyHint = [
    `卡片 #${card.id} · ${card.options.map((option, index) => `${index + 1}. ${option}`).join(" / ")}`,
    `备用回复：@issue-dispatcher /回复卡 ${card.id} 选项序号 [说明]，或 /回复卡 ${card.id} 追加 <指令>`,
  ].join("\n");
  const footer = open ? replyHint : card.state === "closed" && card.result ? card.result : undefined;
  const details = `autoloop-${card.id}-details`;
  const issueAction = sourceLink && { type: "Action.OpenUrl", title: "查看 Issue", url: sourceLink };
  const body = [
    ...(!open ? [[{ type: "TextRun", text: status.label, weight: "Bolder", color: status.color }]] : []),
    ...(origin ? [[{ type: "TextRun", text: origin, color: "Default", size: "Small" }]] : []),
    [{ type: "TextRun", text: card.title, weight: "Bolder" }],
    [{ type: "TextRun", text: card.text }],
    ...(!open && footer ? [[{ type: "TextRun", text: footer }]] : []),
  ].map((inlines) => ({
    type: "RichTextBlock",
    inlines,
  }));
  return {
    type: 17,
    profile: "octo/v2",
    card_version: "1.5",
    card: {
      type: "AdaptiveCard",
      version: "1.5",
      body: open
        ? [
            ...body,
            {
              type: "Input.Text",
              id: noteId,
              label: "给 Agent 的指令",
              placeholder: "给 Agent 发指令…",
              maxLength: maxNoteLength,
              inlineAction: {
                type: "Action.Submit",
                id: `autoloop-${card.id}-followup`,
                title: "发指令",
                data: {},
              },
            },
            {
              type: "Container",
              id: details,
              isVisible: false,
              items: [
                {
                  type: "RichTextBlock",
                  inlines: [{ type: "TextRun", text: [origin, replyHint].filter(Boolean).join("\n") }],
                },
                ...(issueAction ? [{ type: "ActionSet", actions: [issueAction] }] : []),
              ],
            },
          ]
        : body,
      actions: [
        ...(open
          ? [
              ...card.options.map((title, choice) => ({
                type: "Action.Submit",
                id: `autoloop-${card.id}-${choice}`,
                title: Object.hasOwn(shortChoices, title) ? shortChoices[title] : title,
                ...(choice === 0 && { style: "positive" }),
                data: {},
              })),
              {
                type: "Action.ToggleVisibility",
                title: "详情",
                targetElements: [details],
              },
            ]
          : []),
        ...(!open && issueAction ? [issueAction] : []),
      ],
    },
    plain: [status.label, ...(origin ? [origin] : []), card.title, card.text, ...(footer ? [footer] : [])].join("\n"),
  };
}

export function approvalSourceLink(value?: string) {
  if (!value) return;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {}
}

export function readClick(event: unknown, scope: Pick<Scope, "approver" | "channelId" | "channelType">): Click | null {
  if (!event || typeof event !== "object") return null;
  const { event_type, event_data } = event as { event_type: unknown; event_data?: Record<string, unknown> };
  if (event_type !== "card_action" || !event_data) return null;
  const { operator_uid, channel_id, channel_type, message_id, action_id, inputs } = event_data;
  if (
    operator_uid !== scope.approver ||
    channel_id !== scope.channelId ||
    channel_type !== scope.channelType ||
    typeof message_id !== "string" ||
    !decimal.test(message_id) ||
    typeof action_id !== "string"
  )
    return null;
  const match = /^autoloop-([1-9]\d*)-([0-4]|followup)$/.exec(action_id);
  if (!match || !Number.isSafeInteger(Number(match[1]))) return null;
  if (inputs != null && (typeof inputs !== "object" || Array.isArray(inputs))) return null;
  const note = (inputs as Record<string, unknown> | null | undefined)?.[noteId];
  if (note !== undefined && (typeof note !== "string" || note.length > maxNoteLength)) return null;
  const text = note?.trim();
  if (match[2] === "followup") {
    return {
      card: Number(match[1]),
      followup: true,
      ref: message_id,
      by: scope.approver,
      ...(text && { text }),
    };
  }
  return {
    card: Number(match[1]),
    choice: Number(match[2]),
    ref: message_id,
    by: scope.approver,
    ...(text && { text }),
  };
}

async function post(route: Route, path: string, body: string, signal: AbortSignal) {
  const endpoint = route.endpoint.replace(/\/sendMessage$/, path);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { authorization: `Bearer ${route.token}`, "content-type": "application/json" },
    body,
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(25_000)]),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Octo 事件接口返回 HTTP ${response.status}`);
  }
  return response;
}

export async function listenForApprovals(
  scope: Scope,
  handle: (click: Click) => Promise<boolean>,
  log: (line: string) => void,
  signal: AbortSignal,
  handleOther?: (event: unknown) => Promise<boolean>,
) {
  let cursor = "0";
  while (!signal.aborted) {
    try {
      const response = await post(scope, "/events", `{"event_id":${cursor},"limit":20,"wait":15}`, signal);
      // Keep int64 identifiers exact while preserving the numeric wire cursor.
      const text = (await response.text()).replace(/"(event_id|message_id)"\s*:\s*(\d+)(?=\s*[,}])/g, '"$1":"$2"');
      const { results } = JSON.parse(text);
      if (!Array.isArray(results)) throw new Error("Octo 事件列表格式无效");
      for (const event of results) {
        const id = event?.event_id;
        if (typeof id !== "string" || !decimal.test(id) || BigInt(id) <= BigInt(cursor)) continue;
        const click = readClick(event, scope);
        if (click ? await handle(click) : await handleOther?.(event)) {
          const ack = await post(scope, `/events/${id}/ack`, "{}", signal);
          await ack.body?.cancel();
        }
        cursor = id;
      }
    } catch {
      if (!signal.aborted) log("Octo 卡片事件暂未处理，将重试。");
    }
    await pause(1_000, undefined, { signal }).catch(() => {});
  }
}
