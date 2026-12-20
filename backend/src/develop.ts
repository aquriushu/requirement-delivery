import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { requirementDir, writeStepInput, writeStepOutput } from "./artifacts.ts";
import { db } from "./db.ts";
import { defaultExecutor } from "./executor.ts";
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

/** 从基线切 feature/<需求 id>，工作目录放在 .worktrees/<需求 id>/。 */
export async function prepareWorktree(projectPath: string, requirementId: number) {
  const inside = await git(projectPath, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new ApiError(400, "这个项目不是 git 仓库，不能开发");
  }
  const head = await git(projectPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const baseline = head.stdout.trim();
  if (head.code !== 0 || !baseline || baseline === "HEAD") {
    throw new ApiError(400, "读不到基线分支。项目还没有提交，或者当前不在一条分支上");
  }

  const branch = `feature/${requirementId}`;
  const worktree = join(projectPath, ".worktrees", String(requirementId));
  ensureIgnored(projectPath);
  mkdirSync(join(projectPath, ".worktrees"), { recursive: true });

  const listed = await git(projectPath, ["worktree", "list", "--porcelain"]);
  if (listed.stdout.includes(`worktree ${worktree}`)) return { baseline, branch, worktree };

  const hasBranch = await git(projectPath, ["rev-parse", "--verify", "--quiet", branch]);
  const args = hasBranch.code === 0
    ? ["worktree", "add", worktree, branch]
    : ["worktree", "add", "-b", branch, worktree, baseline];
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
      `SELECT r.status, p.path AS project_path
       FROM requirements r JOIN projects p ON p.id = r.project_id
       WHERE r.id = ?`,
    )
    .get(requirementId) as { status: string; project_path: string } | undefined;
  if (!row) throw new ApiError(404, "需求不存在");
  if (row.status !== "开发") throw new ApiError(400, "先通过检查，才能开发");

  const plan = latestDocument(requirementId, "plan");
  if (!plan?.content.trim()) throw new ApiError(400, "还没有方案，不能开发");

  const executor = defaultExecutor();
  if (!executor.command()) {
    throw new ApiError(400, "没有找到 cursor-agent。请先在终端运行 cursor-agent login 完成登录。");
  }

  const projectPath = storePath(row.project_path);
  const place = await prepareWorktree(projectPath, requirementId);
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
