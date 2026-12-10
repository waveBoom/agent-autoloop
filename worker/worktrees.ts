import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readTestDeliveryProfile } from "../plugins/octo/test-delivery-profile.ts";
import type { Job } from "../protocol/job.ts";
import type { TestDeliveryTarget } from "../protocol/validate.ts";

function readGit(dir: string, args: string[]): string {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));
  return execFileSync("git", ["--no-optional-locks", "-c", "protocol.ext.allow=never", "-C", dir, ...args], {
    env: { ...env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
  });
}

export function pushedTestBranches(rule: Job["rule"], git = readGit): string[] {
  if (!rule.worktrees || !rule.repositories) return [];
  const file = join(rule.cwd.replace(/^~(?=\/)/, homedir()), "test-delivery.json");
  if (!existsSync(file)) return [];
  const { repositories } = readTestDeliveryProfile(file);
  const branches = new Set<string>();
  for (const [alias, binding] of Object.entries(rule.worktrees)) {
    if (git(binding.path, ["status", "--porcelain"]).trim()) return [];
    const head = git(binding.path, ["rev-parse", "--verify", `refs/heads/${binding.branch}^{commit}`]).trim();
    if (head === binding.baseCommit) continue;
    const branch = repositories[alias]?.testBranch;
    if (!branch || branch === rule.repositories[alias]?.baseBranch || branch === binding.branch) return [];
    const ref = `refs/heads/${branch}`;
    const [remoteHead, remoteRef] = git(binding.path, ["ls-remote", "--exit-code", "--refs", "origin", ref])
      .trim()
      .split("\t");
    if (remoteRef !== ref || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(remoteHead)) return [];
    git(binding.path, ["merge-base", "--is-ancestor", binding.baseCommit, head]);
    git(binding.path, ["merge-base", "--is-ancestor", head, remoteHead]);
    branches.add(branch);
  }
  return [...branches].sort();
}

function testProfile(rule: Job["rule"]) {
  const file = join(rule.cwd.replace(/^~(?=\/)/, homedir()), "test-delivery.json");
  return existsSync(file) ? readTestDeliveryProfile(file) : undefined;
}

export function publishTestCandidate(job: Job, git = readGit): TestDeliveryTarget[] {
  const profile = testProfile(job.rule);
  if (!profile || !job.rule.worktrees) return [];
  checkWorktrees(job.rule, git);
  const targets = (job.context.approvedRepositories ?? job.context.testCandidateRepositories ?? []).flatMap((alias) => {
    const binding = job.rule.worktrees?.[alias];
    if (!binding) throw new Error(`找不到获批仓库的任务工作区：${alias}`);
    if (git(binding.path, ["status", "--porcelain"]).trim()) throw new Error(`请先提交自测后的改动：${alias}`);
    const commit = git(binding.path, ["rev-parse", "HEAD"]).trim();
    if (commit === binding.baseCommit) return [];
    const branch = profile.repositories[alias]?.testBranch;
    if (!branch || branch === job.rule.repositories?.[alias]?.baseBranch || branch === binding.branch)
      throw new Error(`请配置独立的测试分支：${alias}`);
    const testAddress =
      profile.repositories[alias]?.testUrl ??
      (profile.testRequest ? `POST ${profile.testRequest.url}` : profile.testUrl);
    return [{ alias, branch, commit, taskBranch: binding.branch, ...(testAddress && { testAddress }) }];
  });
  if (targets.length > 20) throw new Error("单次提测最多支持 20 个仓库");
  for (const { alias, commit } of targets) {
    const binding = job.rule.worktrees[alias];
    const ref = `refs/heads/${binding.branch}`;
    git(binding.path, ["push", "origin", `${commit}:${ref}`]);
    if (git(binding.path, ["ls-remote", "--exit-code", "--refs", "origin", ref]).trim() !== `${commit}\t${ref}`)
      throw new Error(`远端需求分支与自测提交不一致：${alias}`);
  }
  return targets;
}

export function mergeTestCandidate(job: Job, git = readGit): string[] {
  const profile = testProfile(job.rule);
  if (!profile) throw new Error("找不到测试分支配置");
  checkWorktrees(job.rule, git);
  const pushes = (job.context.testDelivery ?? []).map(({ alias, branch, commit, taskBranch }) => {
    const binding = job.rule.worktrees?.[alias];
    if (
      !binding ||
      (taskBranch !== undefined && taskBranch !== binding.branch) ||
      branch !== profile.repositories[alias]?.testBranch ||
      branch === job.rule.repositories?.[alias]?.baseBranch ||
      branch === binding.branch
    )
      throw new Error(`测试分支配置与审批不一致：${alias}`);
    const source = `refs/heads/${binding.branch}`;
    if (git(binding.path, ["ls-remote", "--exit-code", "--refs", "origin", source]).trim() !== `${commit}\t${source}`)
      throw new Error(`远端需求分支在审批后已变化：${alias}`);
    const ref = `refs/heads/${branch}`;
    git(binding.path, ["fetch", "--no-tags", "origin", ref]);
    const tip = git(binding.path, ["rev-parse", "FETCH_HEAD"]).trim();
    git(binding.path, ["merge-base", "--is-ancestor", binding.baseCommit, commit]);
    const base = git(binding.path, ["merge-base", tip, commit]).trim();
    if (base === commit) return { path: binding.path, ref, head: tip, tip, branch };
    const head =
      base === tip
        ? commit
        : git(binding.path, [
            "commit-tree",
            git(binding.path, ["merge-tree", "--write-tree", tip, commit]).trim(),
            "-p",
            tip,
            "-p",
            commit,
            "-m",
            `Merge approved change into ${branch}`,
          ]).trim();
    return { path: binding.path, ref, head, tip, branch };
  });
  for (const { path, ref, head, tip } of pushes) {
    if (head !== tip) git(path, ["push", "origin", `${head}:${ref}`]);
    if (git(path, ["ls-remote", "--exit-code", "--refs", "origin", ref]).trim() !== `${head}\t${ref}`)
      throw new Error(`远端测试分支提交已变化：${ref}`);
  }
  return [...new Set(pushes.map(({ branch }) => branch))].sort();
}

export function checkWorktrees(rule: Job["rule"], git = readGit): void {
  for (const [alias, binding] of Object.entries(rule.worktrees ?? {})) {
    const repository = rule.repositories?.[alias];
    if (!repository) throw new Error(`工作区「${alias}」没有对应的仓库声明`);
    const { path, branch, baseCommit } = binding;
    const repo = repository.path.replace(/^~(?=\/)/, homedir());
    const expectedBranch = `branch refs/heads/${branch}`;
    let records: string[][];
    let linked: boolean;
    try {
      records = git(repo, ["worktree", "list", "--porcelain", "-z"])
        .split("\0\0")
        .map((record) => record.split("\0"));
      const top = git(path, ["rev-parse", "--show-toplevel"]).trim();
      const gitDir = git(path, ["rev-parse", "--absolute-git-dir"]).trim();
      const commonDir = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim();
      linked = top === path && gitDir !== commonDir;
    } catch {
      throw new Error(`无法核实工作区「${alias}」：${path}`);
    }
    const matches = records.filter((record) => record.includes(expectedBranch));
    if (!linked || matches.length !== 1 || matches[0][0] !== `worktree ${path}` || branch === repository.baseBranch)
      throw new Error(`工作区「${alias}」的仓库或任务分支不符合登记：${path}（${branch}）`);
    try {
      const baseRef = binding.baseRef ?? `refs/heads/${repository.baseBranch}`;
      if (![`refs/heads/${repository.baseBranch}`, `refs/remotes/origin/${repository.baseBranch}`].includes(baseRef))
        throw new Error("unexpected base ref");
      git(repo, ["merge-base", "--is-ancestor", baseCommit, baseRef]);
      git(path, ["merge-base", "--is-ancestor", baseCommit, "HEAD"]);
    } catch {
      throw new Error(`工作区「${alias}」无法核实登记的主分支基线：${baseCommit}`);
    }
  }
}
