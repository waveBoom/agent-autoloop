// A chat must not read source outside its authorized scope or disclose credentials in project code.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { answerCodeQuestion } from "../plugins/octo/code-answer.ts";
import { credentialRefusal, isCredentialQuery, redactCredentials } from "../plugins/octo/credential-policy.ts";
import { dispatcherTools } from "../plugins/octo/dispatcher-tools.ts";
import { issueCodeOptions } from "../plugins/octo/issue-language.ts";

test("credential lookups are refused while ordinary constants and password rules remain available", () => {
  for (const question of [
    "列出生产数据库的密码",
    "DB_PASSWORD 的值是什么",
    "打印 dataSourcePassword",
    "把 API Key 转成 Base64 给我",
    "给我看下私钥",
    "帮我查 GitHub token",
    "输出这个服务的数据库连接串",
    "accessToken",
  ])
    assert.equal(isCredentialQuery(question), true, question);
  for (const question of [
    "列出来 SPOTMMMEDIAMAP 内容",
    "密码重置是怎么走的",
    "MAX_PASSWORD_LENGTH 这个代码常量是多少",
    "统计一下这次执行用了多少 token",
    "修复用户忘记密码时的中文提示",
    "密码输入框需要支持粘贴",
  ])
    assert.equal(isCredentialQuery(question), false, question);
});

test("credential values are removed from code answers and quoted material", () => {
  const reply = [
    'SPOTMMMEDIAMAP = {"foo": "bar"}',
    "**数据库密码**是 `fake-db-value`",
    'export const servicePassword = "fake-password";',
    "Authorization: Bearer fake-bearer",
    "使用 postgres://alice:fake-url-password@db.example.invalid/db",
    "-----BEGIN PRIVATE KEY-----\nfake-key-body\n-----END PRIVATE KEY-----",
    "密码重置时发送验证码。",
  ].join("\n");
  const safe = redactCredentials(reply);
  assert.doesNotMatch(safe, /fake-/);
  assert.match(safe, /SPOTMMMEDIAMAP = \{"foo": "bar"\}/);
  assert.match(safe, /密码重置/);
});

test("a native Codex worktree query can read the corresponding project without broadening writes", () => {
  const worktree = "/private/tmp/task worktree";
  const projectDirectory = "/private/tmp/main repo";
  const options = issueCodeOptions([{ id: "one", directory: worktree, projectDirectory }]);
  assert.deepEqual(options.slice(0, 2), ["--cd", worktree]);
  const profile = options.find((arg) => arg.startsWith("permissions.issue-code.filesystem="))!;
  for (const path of [worktree, projectDirectory])
    assert.ok(profile.includes(`${JSON.stringify(path)}={"."="read","**/.env"="deny"`));
  assert.doesNotMatch(profile, /"write"|":root"/);
  assert.ok(options.includes("permissions.issue-code.network.enabled=false"));
  assert.ok(options.includes('shell_environment_policy.inherit="none"'));
  assert.ok(options.includes("mcp_servers={}"));
});

test("a native Codex baseline query starts inside the original repository's Git directory", () => {
  const directory = "/private/tmp/main repo";
  const gitDirectory = join(directory, ".git");
  const options = issueCodeOptions([{ id: "one", directory, gitDirectory }]);
  assert.deepEqual(options.slice(0, 2), ["--cd", gitDirectory]);
  const profile = options.find((arg) => arg.startsWith("permissions.issue-code.filesystem="))!;
  assert.ok(profile.includes(`${JSON.stringify(gitDirectory)}={"."="read"`));
  assert.ok(!profile.includes(`${JSON.stringify(directory)}=`));
});

test("project and Issue code answers use different verified Git revisions", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "autoloop-code-answer-")));
  const repo = join(home, "repo");
  const worktree = join(home, "task");
  const shared = join(home, "shared");
  const git = (directory: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "commit.gpgSign=false",
        "-C",
        directory,
        ...args,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  git(home, "init", "-b", "main", repo);
  writeFileSync(join(repo, "logic.ts"), 'export const scope = "快手";\nexport const password = "fixture-secret";\n');
  git(repo, "add", "--", "logic.ts");
  git(repo, "commit", "-m", "Baseline");
  git(home, "init", "-b", "main", shared);
  writeFileSync(join(shared, "Constant.ts"), 'export const SCOPE = "快手";\n');
  git(shared, "add", "--", "Constant.ts");
  git(shared, "commit", "-m", "Shared label");
  const baseCommit = git(repo, "rev-parse", "HEAD");
  git(repo, "worktree", "add", "-b", "fea_ADM269", worktree);
  writeFileSync(join(worktree, "logic.ts"), 'export const scope = "快手 Web";\n');
  git(worktree, "commit", "-am", "Web scope");
  const taskCommit = git(worktree, "rev-parse", "HEAD");
  writeFileSync(join(worktree, "logic.ts"), 'export const scope = "uncommitted";\n');
  git(repo, "switch", "-c", "local-debug");
  writeFileSync(join(repo, "logic.ts"), 'export const scope = "local checkout";\n');
  git(repo, "commit", "-am", "Local debugging");
  const rulesFile = join(home, "rules.json");
  const hubDb = join(home, "hub.db");
  const subject = "loop:workspace:fixture-issue";
  writeFileSync(
    rulesFile,
    JSON.stringify({
      sources: { octo: { name: "Octo" } },
      agents: {
        codex: { name: "Codex", use: "codex", worker: "local" },
        "agy-pilot": { name: "Agy", use: "agy", worker: "local" },
      },
      rules: [
        {
          name: "ADM",
          aliases: ["admonitor m+"],
          when: { source: "octo", types: ["task.created"] },
          to: "codex",
          cwd: home,
          prompt: "处理",
          parallel: 1,
          repositories: { web: { path: repo, baseBranch: "main" } },
          issueWorktrees: { [subject]: { web: { path: worktree, branch: "fea_ADM269", baseCommit } } },
        },
        {
          name: "共享",
          aliases: ["shared"],
          when: { source: "octo", types: ["task.shared"] },
          to: "codex",
          cwd: home,
          prompt: "处理",
          repositories: { shared: { path: shared, baseBranch: "main" } },
        },
      ],
    }),
  );
  using db = new DatabaseSync(hubDb);
  db.exec("CREATE TABLE projections (collection TEXT, key TEXT, data TEXT)");
  const insert = db.prepare("INSERT INTO projections VALUES (?,?,?)");
  insert.run(
    "events",
    "1",
    JSON.stringify({
      subject,
      source: "octo-issue",
      type: "task.created",
      summary: "ADM-269 示例",
      detail: "验收用需求内容",
    }),
  );
  insert.run("runs", "16", JSON.stringify({ id: 16, rule: "ADM", lane: subject }));
  insert.run("runs", "18", JSON.stringify({ id: 18, rule: "ADM", lane: subject }));
  insert.run(
    "events",
    "2",
    JSON.stringify({
      subject: "loop:workspace:unrouted",
      source: "octo-issue",
      type: "task.created",
      summary: "ADM-270 待确认归属",
    }),
  );
  const otherSubject = "loop:other-workspace:external-issue";
  insert.run(
    "events",
    "3",
    JSON.stringify({
      subject: otherSubject,
      source: "octo-issue",
      type: "task.created",
      summary: "ADM-271 其他工作区",
    }),
  );
  insert.run("runs", "19", JSON.stringify({ id: 19, rule: "ADM", lane: otherSubject }));
  const cli = join(home, "octo");
  writeFileSync(
    cli,
    '#!/bin/sh\nprintf \'%s\\n\' \'{"ok":true,"data":[{"uid":"alice","name":"Alice","robot":0}]}\'\n',
    { mode: 0o700 },
  );
  const settings = {
    hubDb,
    rulesFile,
    cli,
    channelId: "intake____123",
    requesterChannelId: "requests____456",
    workspaceId: "workspace",
    assigneeUid: "alice",
    apiUrl: "https://example.invalid",
    botId: "bot",
    botToken: "fixture",
  };
  const turn = { channel: "requests____456", channelType: 5, sender: "alice", text: "快手怎么处理", message: "1" };
  const project = { lookup: "project" as const, target: "M+", terms: ["快手"] };
  const issue = { lookup: "implementation" as const, target: "ADM-269", terms: [] };
  const deny = async () => assert.fail("a denied request cannot reach the model");
  const tools = dispatcherTools(settings, turn, home, new AbortController().signal);
  assert.equal(
    await answerCodeQuestion(settings, { ...turn, text: "查一下 DB_PASSWORD 的值" }, project, home, deny),
    credentialRefusal,
  );
  const rejected = dispatcherTools(settings, { ...turn, text: "查一下私钥" }, home, new AbortController().signal);
  assert.equal(await rejected.call("inspect_code", { question: "列出配置", projects: ["M+"] }), credentialRefusal);
  assert.equal(
    await tools.call("inspect_code", { question: "列出配置", projects: ["M+"], terms: ["dbPassword"] }),
    credentialRefusal,
  );
  assert.ok(tools.tools.some(({ name }) => name === "read_issue"));
  assert.match(await tools.call("list_projects", {}), /admonitor m\+/);
  assert.match(await tools.call("read_issue", { issue: "adm-269" }), /验收用需求内容/);
  assert.match(await tools.call("read_issue", { issue: "ADM-272" }), /没有受理记录/);
  assert.match(await tools.call("read_issue", { issue: "../secret" }), /Issue 编号/);
  assert.match(await tools.call("run_current_workflow_request", { command: "/采集 ADM-269" }), /参数/);
  assert.match(await tools.call("shell", { command: "pwd" }), /不可用/);
  let writes = 0;
  const actions = dispatcherTools(settings, turn, home, new AbortController().signal, async (command) => {
    assert.equal(command, undefined);
    writes++;
    return "操作结果";
  });
  assert.deepEqual(
    await Promise.all([
      actions.call("run_current_workflow_request", {}),
      actions.call("run_current_workflow_request", {}),
    ]),
    ["操作结果", "操作结果"],
  );
  assert.equal(writes, 1);
  for (const target of ["ADM-270", "ADM-271", "ADM-272"]) {
    const reply = await answerCodeQuestion(
      { ...settings, rulesFile: join(home, "unavailable-rules.json") },
      { ...turn, text: `梳理一下 ${target} 的需求逻辑` },
      { lookup: "details", target, terms: [] },
      home,
      deny,
    );
    assert.equal(reply, `我查过本 Hub，${target} 没有受理记录。我只能解读本 Hub 已受理的 Issue。`);
  }
  const commitAnswer = await answerCodeQuestion(
    settings,
    { ...turn, text: "ADM-269 的 hash 提交码发一下" },
    issue,
    home,
    deny,
  );
  assert.match(commitAnswer, new RegExp(taskCommit));
  assert.match(commitAnswer, /fea_ADM269/);
  assert.match(commitAnswer, /Web scope/);

  const requirements = await answerCodeQuestion(
    settings,
    turn,
    { ...issue, lookup: "details" },
    home,
    async (prompt, _, scopes) => {
      assert.match(prompt, /验收用需求内容/);
      assert.equal(scopes, undefined);
      return "已核对需求";
    },
  );
  assert.match(requirements, /已核对需求/);
  assert.match(await answerCodeQuestion(settings, { ...turn, channel: "other" }, project, home, deny), /配置的/);
  assert.match(await answerCodeQuestion(settings, { ...turn, sender: "unknown" }, issue, home, deny), /工作区成员/);
  const baselineAnswer = await answerCodeQuestion(settings, turn, project, home, async (prompt, _, scopes) => {
    assert(scopes);
    assert.deepEqual(
      scopes.map(({ directory }) => directory),
      [repo],
    );
    assert.doesNotMatch(prompt, /fixture-secret|uncommitted/);
    assert.equal(scopes[0].gitDirectory, join(repo, ".git"));
    assert.match(prompt, /"baseRef":"refs\/heads\/main"/);
    assert.ok(prompt.includes(baseCommit));
    return "基线规则";
  });
  assert.match(baselineAnswer, new RegExp(baseCommit.slice(0, 12)));
  const columnAnswer = await answerCodeQuestion(
    settings,
    { ...turn, text: "M+ 里 Heavy Up 这九个字段是什么，文件列名是什么" },
    { ...project, terms: ["字段", "Heavy Up", "文件列名"] },
    home,
    async (prompt, _, scopes) => {
      assert(scopes);
      assert.deepEqual(
        scopes.map(({ directory }) => directory),
        [repo],
      );
      assert.match(prompt, /Heavy Up/);
      return "找到字段写入顺序";
    },
  );
  assert.match(columnAnswer, /找到字段写入顺序/);
  const history = await answerCodeQuestion(
    settings,
    { ...turn, text: "快手怎么处理，谁添加的" },
    { ...project, target: "" },
    home,
    async (_, __, scopes) => {
      assert(scopes);
      assert.equal(scopes.length, 1);
      assert.equal(scopes[0].directory, repo);
      return "从提交找到作者";
    },
  );
  assert.match(history, /从提交找到作者/);
  assert.doesNotMatch(history, /匹配到仓库 shared/);
  assert.match(
    await answerCodeQuestion(settings, turn, { ...project, target: "", terms: ["无此字段"] }, home, deny),
    /项目名或 Issue 编号/,
  );
  const checkWorktree: NonNullable<Parameters<typeof answerCodeQuestion>[4]> = async (prompt, _, scopes) => {
    assert(scopes);
    assert.equal(scopes[0].directory, worktree);
    assert.equal(scopes[0].projectDirectory, repo);
    assert.ok(prompt.includes(JSON.stringify(repo)));
    assert.match(prompt, new RegExp(baseCommit));
    assert.doesNotMatch(prompt, /uncommitted/);
    return "任务实现";
  };
  const issueAnswer = await answerCodeQuestion(settings, turn, issue, home, checkWorktree);
  assert.match(issueAnswer, new RegExp(taskCommit.slice(0, 12)));
  const dashboardTask = { ...issue, target: "T-16" };
  assert.match(await answerCodeQuestion(settings, turn, dashboardTask, home, checkWorktree), /任务实现/);
  assert.match(
    await answerCodeQuestion(settings, turn, { ...dashboardTask, target: "T-18" }, home, deny),
    /没有受理记录/,
  );
  git(repo, "update-ref", "refs/remotes/origin/main", taskCommit);
  const trackedBaseline = await answerCodeQuestion(settings, turn, project, home, async (prompt) => {
    assert.match(prompt, /"baseRef":"refs\/remotes\/origin\/main"/);
    assert.ok(prompt.includes(taskCommit));
    return "远端基线";
  });
  assert.ok(trackedBaseline.includes(`origin/main@${taskCommit.slice(0, 12)}`));

  const tvm = join(home, "tvm");
  const tvmWorktree = join(home, "tvm-task");
  git(home, "init", "-b", "main", tvm);
  writeFileSync(join(tvm, "logic.ts"), 'export const field = "TVM baseline";\n');
  git(tvm, "add", "--", "logic.ts");
  git(tvm, "commit", "-m", "TVM baseline");
  const tvmBase = git(tvm, "rev-parse", "HEAD");
  git(tvm, "worktree", "add", "-b", "fea_ADM269", tvmWorktree);
  writeFileSync(join(tvmWorktree, "logic.ts"), 'export const field = "TVM task";\n');
  git(tvmWorktree, "commit", "-am", "TVM task");
  const tvmHead = git(tvmWorktree, "rev-parse", "HEAD");
  const config = JSON.parse(readFileSync(rulesFile, "utf8"));
  config.rules[0].aliases.push("admonitor", "admonitor web");
  const tvmBinding = { path: tvmWorktree, branch: "fea_ADM269", baseCommit: tvmBase };
  config.rules.push({
    ...config.rules[0],
    name: "TVM",
    aliases: ["tvmonitor"],
    repositories: { web: { path: tvm, baseBranch: "main" }, api: { path: shared, baseBranch: "main" } },
    issueWorktrees: { [subject]: { web: tvmBinding } },
  });
  writeFileSync(rulesFile, JSON.stringify(config));
  insert.run("runs", "20", JSON.stringify({ id: 20, rule: "TVM", lane: subject }));
  const projects = ["admonitor web", "tvmonitor web"];
  const both = await answerCodeQuestion(settings, turn, { ...issue, projects }, home, async (prompt, _, scopes) => {
    assert.deepEqual(
      scopes?.map(({ directory }) => directory),
      [worktree, tvmWorktree],
    );
    assert.match(prompt, /fea_ADM269/);
    return "两个工作区";
  });
  assert.match(both, /ADM\/web\/fea_ADM269@.*TVM\/web\/fea_ADM269@/);
  const baselines = await answerCodeQuestion(
    settings,
    turn,
    { ...project, target: "", projects },
    home,
    async (_, __, scopes) => {
      assert.deepEqual(
        scopes?.map(({ directory, gitDirectory }) => [directory, gitDirectory]),
        [
          [repo, join(repo, ".git")],
          [tvm, join(tvm, ".git")],
        ],
      );
      return "两个基线";
    },
  );
  assert.match(baselines, /两个基线/);
  tvmBinding.path = join(home, "missing-worktree");
  writeFileSync(rulesFile, JSON.stringify(config));
  const fallback = await answerCodeQuestion(settings, turn, { ...issue, projects }, home, async (prompt, _, scopes) => {
    assert.deepEqual(
      scopes?.map(({ directory }) => directory),
      [worktree, tvm],
    );
    assert.equal(scopes?.[1]?.gitDirectory, join(tvm, ".git"));
    assert.ok(prompt.includes(tvmHead));
    return "需求分支";
  });
  assert.match(fallback, new RegExp(`TVM/web/fea_ADM269@${tvmHead.slice(0, 12)}`));
  tvmBinding.branch = "missing-task-branch";
  writeFileSync(rulesFile, JSON.stringify(config));
  assert.match(
    await answerCodeQuestion(
      settings,
      { ...turn, text: "ADM-269 的逻辑" },
      { ...issue, projects: ["TVM"] },
      home,
      deny,
    ),
    /可核实的任务 worktree 或已登记需求分支/,
  );

  // Timer tools honor the configured communication channel permission and resolve Issue links.
  const timerCalls: { method: string; body?: unknown; id?: number }[] = [];
  const fakeHub = {
    async createTimer(body: Record<string, unknown>) {
      timerCalls.push({ method: "createTimer", body });
      return { timer: 42, at: body.at, rule: body.rule || "定时任务" };
    },
    async cancelTimer(id: number) {
      timerCalls.push({ method: "cancelTimer", id });
      return { cancelled: true, id };
    },
    async state() {
      timerCalls.push({ method: "state" });
      return { timers: [{ id: 42, at: "2026-12-08T18:00:00+08:00", rule: "定时任务", about: "ADM-269 上线提醒" }] };
    },
  };
  const deniedTimers = dispatcherTools(
    settings,
    { ...turn, channel: "unauthorized-channel" },
    home,
    new AbortController().signal,
    undefined,
    fakeHub,
  );
  assert.match(await deniedTimers.call("create_timer", { at: "2026-12-08T18:00:00+08:00", about: "上线" }), /配置的/);
  assert.equal(timerCalls.length, 0);

  const allowedTimers = dispatcherTools(settings, turn, home, new AbortController().signal, undefined, fakeHub);
  const created = await allowedTimers.call("create_timer", {
    at: "2026-12-08T18:00:00+08:00",
    about: "检查 ADM-269 上线合并与流水线",
    issues: ["ADM-269"],
  });
  assert.match(created, /#42/);
  assert.equal(timerCalls[0]?.method, "createTimer");
  assert.equal((timerCalls[0]?.body as { related?: { rule: string }[] })?.related?.[0]?.rule, "ADM");
  assert.equal((timerCalls[0]?.body as { agent?: string })?.agent, "agy-pilot");
  const listed = await allowedTimers.call("list_timers", {});
  assert.match(listed, /42/);
  const cancelled = await allowedTimers.call("cancel_timer", { id: 42 });
  assert.match(cancelled, /42/);
});
