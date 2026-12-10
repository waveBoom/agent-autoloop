import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { HOME } from "../host/home.ts";
import type { Config } from "../host/config.ts";
import { readConfig } from "../host/config.ts";
import { cardReplyCommand, replyToCard } from "../plugins/octo/card-reply.ts";
import { issueActionCommand, octoIssueAction } from "./octo-issue-actions.ts";
import { handleGatewayIntake } from "../plugins/octo/intake-gateway.ts";
import { DraftRequired, type ChatTurn, type Draft } from "../plugins/octo/intake.ts";
import { collectOctoCommand } from "./collect-octo.ts";

export function canCollectFromChat(config: Config, dir: string, turn: ChatTurn) {
  const channel = config.channels?.octo;
  return !!(
    config.hub &&
    config.owner &&
    channel &&
    channel.botConfig === join(dir, "config.json") &&
    channel.approver === turn.sender &&
    channel.channelId === turn.channel &&
    channel.channelType === turn.channelType &&
    [2, 5].includes(turn.channelType ?? 0)
  );
}

async function collectFromChat(dir: string, turn: ChatTurn) {
  if (!canCollectFromChat(readConfig(), dir, turn)) return "仅限指定审批人在审批群或子区触发采集。";
  const issue = /^\/采集\s+([A-Z][A-Z0-9_-]{0,69}-\d{1,9})$/i.exec(turn.text.trim())?.[1]?.toUpperCase();
  if (!issue) return "请提供一个 Issue 编号，例如 /采集 ADM-269。";
  const dashboard = "http://127.0.0.1:3351";
  try {
    const response = await fetch(`${dashboard}/api/issues/collect`, {
      method: "POST",
      headers: { origin: dashboard, "content-type": "application/json" },
      body: JSON.stringify({ issue, dryRun: false }),
      redirect: "error",
      signal: AbortSignal.timeout(125_000),
    });
    if (response.status === 409) return "采集暂未完成，请查看 Hub 看板上的采集记录。";
    if (!response.ok) return "无法完成采集，请检查本机 Hub 看板和采集状态。";
    const { message } = await response.json();
    const { created, comments, pending } = JSON.parse(String(message).trim().split("\n").at(-1) ?? "");
    if (Array.isArray(pending) && pending.length) return `${issue} 采集待核对，请查看 Hub 看板上的采集记录。`;
    if (!Number.isSafeInteger(created) || !Number.isSafeInteger(comments)) throw new Error("Invalid collection result");
    return `${issue} 采集完成，新增任务 ${created} 条，新增评论 ${comments} 条。`;
  } catch {
    return "未能确认采集结果，请先查看 Hub 看板。";
  }
}

export async function octoCommand(args: string[]) {
  const [action, ...rest] = args;
  if (action === "notify" || action === "complete") {
    let rule: string | undefined;
    let requester: string | undefined;
    let force = false;
    let index = 0;
    while (index < rest.length) {
      if (rest[index] === "--rule") {
        if (!rest[index + 1]?.trim()) throw new Error("请指定规则名称");
        rule = rest[index + 1];
        index += 2;
      } else if (action === "notify" && rest[index] === "--requester") {
        if (!rest[index + 1]?.trim()) throw new Error("请指定需求方姓名或 UID");
        requester = rest[index + 1].trim();
        index += 2;
      } else if (action === "notify" && rest[index] === "--force") {
        force = true;
        index += 1;
      } else break;
    }
    console.log(await octoIssueAction(action, rest.slice(index), undefined, undefined, rule, requester, force));
    return;
  }
  if (action === "deliver") return (await import("./deliver-octo-branch.ts")).deliverOctoBranch(rest);
  if (action === "collect") {
    const hasConfig = rest.some((part) => part === "--config" || part.startsWith("--config="));
    const config = process.env.AGENT_AUTOLOOP_OCTO_COLLECTOR_CONFIG ?? join(HOME, "octo-collector.json");
    const env = config.replace(/\.json$/, ".env");
    const hasEnv = rest.some((part) => part === "--env-file" || part.startsWith("--env-file="));
    return collectOctoCommand(
      hasConfig
        ? rest
        : ["--config", config, ...(!hasEnv && env !== config && existsSync(env) ? ["--env-file", env] : []), ...rest],
    );
  }
  if (action !== "request") throw new Error("用法：agent-autoloop octo collect [--config 文件] [--issue 编号]");
  const { values } = parseArgs({ args: rest, options: { "bot-dir": { type: "string" } } });
  const dir = values["bot-dir"];
  if (!dir || !isAbsolute(dir)) throw new Error("缺少机器人目录");
  const local = JSON.parse(readFileSync(join(dir, "intake.json"), "utf8"));
  const { apiUrl, botToken } = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
  const input = readFileSync(0, "utf8");
  if (input.length > 50_000) throw new Error("机器人命令过长");
  const { turn, draft } = JSON.parse(input) as { turn: ChatTurn; draft?: Draft };
  if (
    ![turn?.channel, turn?.sender, turn?.message, turn?.text].every(
      (value) => typeof value === "string" && value.trim(),
    ) ||
    ![1, 2, 5].includes(turn.channelType ?? 0)
  )
    throw new Error("机器人命令缺少会话或发送者");
  try {
    if (/^\/采集(?:\s|$)/.test(turn.text.trim())) {
      if (new URL(apiUrl).origin !== local.apiOrigin) throw new Error("Octo 网关与配置不符");
      console.log(JSON.stringify({ reply: await collectFromChat(dir, turn) }));
      return;
    }
    const issueAction = issueActionCommand.exec(turn.text.trim());
    if (issueAction) {
      if (new URL(apiUrl).origin !== local.apiOrigin) throw new Error("Octo 网关与配置不符");
      let reply: string;
      try {
        reply = await octoIssueAction(
          issueAction[1] === "通知" ? "notify" : "complete",
          turn.text.trim().split(/\s+/).slice(1),
          { dir, turn },
        );
      } catch (error) {
        reply = error instanceof Error && !("code" in error) ? error.message : "操作未确认，请在 Hub 查看状态。";
      }
      console.log(JSON.stringify({ reply }));
      return;
    }
    if (cardReplyCommand.test(turn.text.trim())) {
      if (new URL(apiUrl).origin !== local.apiOrigin) throw new Error("Octo 网关与配置不符");
      console.log(JSON.stringify({ reply: await replyToCard(turn, dir, local.hubDb, HOME, readConfig()) }));
      return;
    }
    const reply = await handleGatewayIntake(
      { botId: local.botId, apiUrl, botToken, dataDir: join(dir, "data") },
      turn,
      async () => {
        if (draft === undefined) throw new DraftRequired();
        if (
          !draft ||
          typeof draft.title !== "string" ||
          typeof draft.description !== "string" ||
          !Array.isArray(draft.questions) ||
          draft.questions.length > 5 ||
          !draft.questions.every(
            (question) => typeof question === "string" && question.trim() && question.length <= 200,
          )
        ) {
          throw new Error("暂时无法生成需求草稿");
        }
        return draft;
      },
    );
    console.log(JSON.stringify({ reply }));
  } catch (error) {
    if (!(error instanceof DraftRequired)) throw error;
    console.log(JSON.stringify({ needsDraft: true }));
  }
}
