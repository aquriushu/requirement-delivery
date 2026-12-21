import { mkdirSync, readFileSync, writeFileSync, existsSync, realpathSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { requirementDir, writeStepInput, writeStepOutput } from "./artifacts.ts";
import { db } from "./db.ts";
import { defaultExecutor, executorMissing } from "./executor.ts";
import { effectiveConfig } from "./project-config.ts";
import { ApiError, storePath } from "./runtime.ts";
import { latestDocument } from "./spec.ts";

function git(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function ensureIgnored(projectPath: string) {
  const file = join(projectPath, ".gitignore");
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const lines = current.split(/\r?\n/).map((line) => line.trim());
  const missing = [".local/", ".worktrees/"].filter((line) => !lines.includes(line));
  if (missing.length === 0) return;
  const prefix = current.length === 0 || current.endsWith("\n") ? current : `${current}\n`;
  writeFileSync(file, `${prefix}${missing.join("\n")}\n`, "utf8");
}

/** 有 origin 远程就先同步基线，只更新 remote-tracking ref，不碰当前分支和工作区。 */
async function syncBaseline(projectPath: string, baseline: string): Promise<string> {
  const remote = await git(projectPath, ["remote"]);
  const hasOrigin = remote.code === 0 && remote.stdout.split(/\r?\n/).map((line) => line.trim()).includes("origin");

  if (hasOrigin) {
    const fetched = await git(projectPath, ["fetch", "origin", baseline]);
    if (fetched.code !== 0) {
      const detail = (fetched.stderr || fetched.stdout).trim();
      throw new ApiError(400, `同步远端基线「${baseline}」失败，已停下来：${detail || "无法访问 origin"}`);
    }
    const tracked = await git(projectPath, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${baseline}^{commit}`]);
    if (tracked.code !== 0 || !tracked.stdout.trim()) {
      throw new ApiError(400, `远端没有基线分支「origin/${baseline}」，请先在项目接入页确认基线分支`);
    }
    return tracked.stdout.trim();
  }

  const local = await git(projectPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${baseline}^{commit}`]);
  if (local.code !== 0 || !local.stdout.trim()) {
    throw new ApiError(400, `基线分支「${baseline}」不存在，请先在项目接入页确认基线分支`);
  }
  return local.stdout.trim();
}

/** 从配置的基线分支切 feature/<需求 id>，工作目录放在 .worktrees/<需求 id>/。 */
export async function prepareWorktree(projectPath: string, requirementId: number, baseline: string) {
  const inside = await git(projectPath, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new ApiError(400, "这个项目不是 git 仓库，不能开发");
  }
  if (!baseline.trim()) {
    throw new ApiError(400, "请先在项目接入页确认基线分支");
  }

  const baselineCommit = await syncBaseline(projectPath, baseline);

  const branch = `feature/${requirementId}`;
  const worktree = join(projectPath, ".worktrees", String(requirementId));
  ensureIgnored(projectPath);
  mkdirSync(join(projectPath, ".worktrees"), { recursive: true });

  const listed = await git(projectPath, ["worktree", "list", "--porcelain"]);
  const existing = listed.stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => {
      const value = line.slice("worktree ".length).trim();
      try {
        return realpathSync(value);
      } catch {
        return value;
      }
    });
  let target = worktree;
  try {
    target = realpathSync(worktree);
  } catch {
    // 目录还不存在，用原路径比较
  }
  if (existing.includes(target)) return { baseline, branch, worktree };

  const hasBranch = await git(projectPath, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  let args: string[];
  if (hasBranch.code === 0) {
    const mergeBase = await git(projectPath, ["merge-base", branch, baselineCommit]);
    if (mergeBase.code !== 0 || mergeBase.stdout.trim() !== baselineCommit) {
      throw new ApiError(
        400,
        `分支 ${branch} 已存在，但不是基于基线「${baseline}」的最新提交，已停下来。请先处理这个分支`,
      );
    }
    args = ["worktree", "add", worktree, branch];
  } else {
    args = ["worktree", "add", "-b", branch, worktree, baselineCommit];
  }
  const added = await git(projectPath, args);
  if (added.code !== 0) {
    throw new ApiError(400, added.stderr.trim() || "创建工作目录失败，已停下来");
  }
  return { baseline, branch, worktree };
}

function developPrompt(plan: string) {
  return [
    "你是负责实现的开发。按照下面的方案改代码。",
    "",
    "只改方案里写到的内容。不要扩大范围，不要顺手重构。",
    "不要提交，不要推送。",
    "改完后用中文列出改过的文件。直接写结果，不要写开场白。",
    "",
    "## 方案",
    plan.trim(),
  ].join("\n");
}

export async function startDevelop(requirementId: number) {
  const row = db
    .prepare(
      `SELECT r.status, r.project_id, p.path AS project_path
       FROM requirements r JOIN projects p ON p.id = r.project_id
       WHERE r.id = ?`,
    )
    .get(requirementId) as { status: string; project_id: number; project_path: string } | undefined;
  if (!row) throw new ApiError(404, "需求不存在");
  if (row.status !== "开发") throw new ApiError(400, "先通过检查，才能开发");

  const plan = latestDocument(requirementId, "plan");
  if (!plan?.content.trim()) throw new ApiError(400, "还没有方案，不能开发");

  const executor = defaultExecutor();
  if (!executor.command()) {
    throw new ApiError(400, executorMissing(executor.id));
  }

  const config = await effectiveConfig(row.project_id);
  if (!config.baselineBranch.trim()) {
    throw new ApiError(400, "请先在项目接入页确认基线分支");
  }

  const projectPath = storePath(row.project_path);
  const place = await prepareWorktree(projectPath, requirementId, config.baselineBranch);
  const prompt = developPrompt(plan.content);
  writeStepInput(projectPath, requirementId, "develop", prompt);
  const outputFile = join(requirementDir(projectPath, requirementId), "develop-output.md");

  db.prepare("UPDATE requirements SET develop_error = NULL WHERE id = ?").run(requirementId);
  const result = await executor.run({
    prompt,
    workspace: place.worktree,
    mode: "write",
    outputFile,
  });
  writeStepOutput(projectPath, requirementId, "develop", result.text || result.error || "");

  if (!result.ok) {
    db.prepare("UPDATE requirements SET develop_error = ? WHERE id = ?").run(
      result.error ?? "开发失败",
      requirementId,
    );
    throw new ApiError(502, result.error ?? "开发失败");
  }

  db.prepare("UPDATE requirements SET status = ?, develop_error = NULL WHERE id = ?").run(
    "本地验证",
    requirementId,
  );
  return { ...place, summary: result.text };
}
