import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sendPayload } from "./channel.ts";
import { draftFromSelection, type ChatTurn, type Draft } from "./intake.ts";
import type { Settings } from "./intake-gateway.ts";
import { requesterCard } from "./requester-delivery.ts";
import { classifyIssueMessage, issueCommand } from "./issue-language.ts";

export async function handleGatewayCommand(
  bot: Pick<Settings, "apiUrl" | "botToken" | "botId"> & { dataDir: string },
  turn: ChatTurn,
) {
  const dir = dirname(bot.dataDir);
  const local = JSON.parse(readFileSync(join(dir, "intake.json"), "utf8"));
  if (local.botId !== bot.botId || new URL(bot.apiUrl).origin !== local.apiOrigin) return;
  const command = issueCommand(turn.text) ?? (await classifyIssueMessage(turn.text, join(dir, "codex-home")));
  if (typeof command === "object") return command.reply;
  const help =
    "可以说「帮我查一下 ADM-268 的进度」「给 ADM-268 补充一条：说明」或「帮我提个需求，指派给姓名。需求正文」。发送 /流程帮助 查看更多。";
  if (
    !command ||
    !/^\/(?:提需求|直接提需求|确认提需求|补充内容|预览补充|确认待提交|查进度|进度|查时间线|我的需求|回复卡|通知|完成|采集|流程帮助|help)(?:\s|$)/.test(
      command,
    )
  )
    return help;
  const entry = fileURLToPath(new URL("../../bin/agent-autoloop.ts", import.meta.url));
  const timeout = /^\/采集(?:\s|$)/.test(command) ? 130_000 : 30_000;
  function runCommand(draft?: Draft) {
    return new Promise<{ reply?: string; needsDraft?: true }>((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", entry, "octo", "request", "--bot-dir", dir],
        {
          stdio: ["pipe", "pipe", "ignore"],
          timeout,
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
    reply = result.reply;
  } catch {
    return "暂时无法读取工作流结果，请稍后再试。";
  }
  if (reply === undefined) return "当前会话无法使用该命令。请发送 /流程帮助 查看使用范围。";
  if (!reply) return "";
  if (/^\/(?:查进度|进度|查时间线|我的需求|提需求|直接提需求|确认提需求)(?:\s|$)/.test(command)) {
    const url = new URL(bot.apiUrl);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      ![1, 2, 5].includes(turn.channelType ?? 0)
    )
      return reply;
    try {
      await sendPayload(
        {
          endpoint: `${url.href.replace(/\/+$/, "")}/v1/bot/sendMessage`,
          token: bot.botToken,
          channelId: turn.channel,
          channelType: turn.channelType!,
        },
        requesterCard(reply),
        AbortSignal.timeout(10_000),
      );
      return ""; // The gateway handles the command but the card is already sent.
    } catch {
      // A lost receipt can mean Octo stored the card. Do not send a second response.
      return "";
    }
  }
  return reply;
}
