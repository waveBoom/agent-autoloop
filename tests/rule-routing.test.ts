// Failure modes: explicit aliases silently fall back, shared keywords pick an arbitrary rule, or repo names match prefixes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseRules } from "../protocol/rules.ts";
import { routeCandidates } from "../protocol/route.ts";

test("routing distinguishes explicit aliases, repo names and cross-project ambiguity", () => {
  const rule = (name: string, source: string, keywords: string[]) => ({
    name,
    when: { source, types: ["task.created"] },
    to: "codex",
    cwd: "/work",
    prompt: "处理任务",
    aliases: [source],
    keywords,
  });
  const config = {
    agents: { codex: { name: "Codex", worker: "mac", use: "codex" } },
    sources: { adm: { name: "ADM" }, tvm: { name: "TVM" } },
    rules: [rule("ADM", "adm", ["monitor"]), rule("TVM", "tvm", ["monitor-tv", "电视监测"])],
  };
  const rules = parseRules(JSON.stringify(config), 0, "UTC");
  assert.deepEqual(routeCandidates(rules, "修复 monitor-tv 导出"), ["TVM"]);
  assert.deepEqual(routeCandidates(rules, "monitor 与 monitor-tv 联调"), ["ADM", "TVM"]);
  assert.deepEqual(routeCandidates(rules, "电视监测失败", " ADM "), ["ADM"]);
  assert.deepEqual(routeCandidates(rules, "电视监测失败", "unknown"), []);
  config.rules[1].aliases = [" ADM "];
  assert.throws(() => parseRules(JSON.stringify(config), 0, "UTC"), /别名.*重复/);
});
