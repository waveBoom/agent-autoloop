import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sendPayload, withOctoTyping, type Route } from "./channel.ts";
import { draftFromSelection, type ChatTurn, type Draft } from "./intake.ts";
import type { Settings } from "./intake-gateway.ts";
import { requesterCard } from "./requester-delivery.ts";
import { classifyIssueMessage, issueCommand, runIssueModel } from "./issue-language.ts";
import { answerCodeQuestion } from "./code-answer.ts";
import { redactCredentials } from "./credential-policy.ts";

export type GatewayBot = Pick<Settings, "apiUrl" | "botToken" | "botId"> & { dataDir: string };
type LocalIntake = Omit<Settings, "apiUrl" | "botToken"> & { apiOrigin: string; requesterChannelId?: string };
type GatewayConversation = {
  history?: string;
  recordDeliveredReply?: (reply: string) => void;
  tool?: "read" | "operation";
  signal?: AbortSignal;
};

export function dispatcherSettings(bot: GatewayBot) {
  const dir = dirname(bot.dataDir);
  const local = JSON.parse(readFileSync(join(dir, "intake.json"), "utf8")) as LocalIntake;
  const url = new URL(bot.apiUrl);
  if (local.botId !== bot.botId || url.origin !== local.apiOrigin) return;
  return { local, dir, url };
}

export async function handleGatewayCommand(bot: GatewayBot, turn: ChatTurn, conversation: GatewayConversation = {}) {
  const config = dispatcherSettings(bot);
  if (!config) return;
  const { local, dir, url } = config;
  conversation.signal?.throwIfAborted();
  const route =
    url.protocol === "https:" &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    turn.channel &&
    (turn.channelType === 1 || turn.channelType === 2 || turn.channelType === 5)
      ? {
          endpoint: `${url.href.replace(/\/+$/, "")}/v1/bot/sendMessage`,
          token: bot.botToken,
          channelId: turn.channel,
          channelType: turn.channelType,
        }
      : undefined;
  const work = () => runGatewayCommand(bot, turn, local, dir, conversation, route);
  return !conversation.tool && route && turn.text.trim() ? withOctoTyping(route, work) : work();
}

async function runGatewayCommand(
  bot: GatewayBot,
  turn: ChatTurn,
  local: LocalIntake,
  dir: string,
  conversation: GatewayConversation,
  route?: Route,
) {
  const history = conversation.history?.slice(-12000);
  const command =
    issueCommand(turn.text) ??
    (await classifyIssueMessage(turn.text, join(dir, "codex-home"), history, (prompt, home) =>
      runIssueModel(prompt, home, undefined, conversation.signal),
    ));
  conversation.signal?.throwIfAborted();
  if (
    conversation.tool === "operation" &&
    (typeof command !== "string" ||
      !/^\/(?:提需求|直接提需求|确认提需求|补充内容|预览补充|确认待提交|回复卡|通知|完成|采集)(?:\s|$)/.test(command))
  )
    return "请在当前消息中明确要执行的业务操作，并提供目标和必要内容。";
  if (typeof command === "object") {
    if ("reply" in command) return command.reply;
    try {
      return await answerCodeQuestion({ ...local, ...bot }, { ...turn, history }, command, join(dir, "codex-home"));
    } catch {
      return "暂时无法核实工作区权限或读取项目代码，请稍后再试。";
    }
  }
  if (!command) return "消息没有可处理的内容，或太长了。请发一段具体的问题。";
  if (
    !/^\/(?:提需求|直接提需求|确认提需求|补充内容|预览补充|确认待提交|查进度|进度|查时间线|我的需求|回复卡|通知|完成|采集|流程帮助|help)(?:\s|$)/.test(
      command,
    )
  )
    return "这个斜杠命令未识别。可以直接说明要做什么，或发送 /流程帮助 查看命令。";
  const entry = fileURLToPath(new URL("../../bin/agent-autoloop.ts", import.meta.url));
  const timeout = /^\/采集(?:\s|$)/.test(command) ? 130_000 : 30_000;
  function runCommand(draft?: Draft) {
    return new Promise<{ reply?: string; needsDraft?: true }>((resolve, reject) => {
      conversation.signal?.throwIfAborted();
      const child = spawn(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", entry, "octo", "request", "--bot-dir", dir],
        {
          stdio: ["pipe", "pipe", "ignore"],
          timeout,
          signal: conversation.signal,
        },
      );
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        output += chunk;
        if (output.length > 50_000) child.kill();
      });
      child.stdin.on("error", () => {});
      child.on("error", reject);
      child.on("close", (code) => {
        try {
          const result = JSON.parse(output);
          if (code === 0 && (result.reply === undefined || typeof result.reply === "string")) return resolve(result);
        } catch {}
        reject(new Error("Octo 请求 CLI 未返回结果"));
      });
      child.stdin.end(JSON.stringify({ turn: { ...turn, text: command }, draft }));
    });
  }
  let reply: string | undefined;
  try {
    let result = await runCommand();
    if (result.needsDraft) {
      const selection = /^\/(?:直接)?提需求\s+指派给[^\r\n]*\r?\n([\s\S]{1,12000})$/.exec(command)?.[1];
      if (!selection) return "请在第二行起填写需求正文。";
      result = await runCommand(draftFromSelection(selection));
    }
    reply = result.reply === undefined ? undefined : redactCredentials(result.reply);
  } catch {
    return "暂时无法读取工作流结果，请稍后再试。";
  }
  if (reply === undefined) return "当前会话无法使用该命令。请发送 /流程帮助 查看使用范围。";
  if (!reply) return "";
  if (/^\/(?:查进度|进度|查时间线|我的需求|提需求|直接提需求|确认提需求)(?:\s|$)/.test(command)) {
    if (!route || conversation.tool) return reply;
    try {
      await sendPayload(route, requesterCard(reply), AbortSignal.timeout(10_000));
      conversation.recordDeliveredReply?.(reply);
      return ""; // The gateway handles the command but the card is already sent.
    } catch {
      // A lost receipt can mean Octo stored the card. Do not send a second response.
      return "";
    }
  }
  return reply;
}
