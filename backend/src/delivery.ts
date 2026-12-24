import { existsSync, readFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { db } from "./db.ts";
import {
  commitSubjects,
  describeRule,
  findViolations,
  normalizeKind,
  renderCommitMessage,
  validateCommitSubject,
} from "./commit-message.ts";
import { requireBaseline } from "./project-config.ts";
import { ApiError, storePath } from "./runtime.ts";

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

function getRequirement(id: number) {
  const row = db
    .prepare(
      `SELECT r.id, r.project_id, r.title, r.status, r.kind, r.ticket, r.auto_state, p.path AS project_path
       FROM requirements r JOIN projects p ON p.id = r.project_id
       WHERE r.id = ?`,
    )
    .get(id) as
    | {
        id: number;
        project_id: number;
        title: string;
        status: string;
        kind: string | null;
        ticket: string | null;
        auto_state: string | null;
        project_path: string;
      }
    | undefined;
  if (!row) throw new ApiError(404, "需求不存在");
  return { ...row, projectPath: storePath(row.project_path) };
}

function verifyBranchFromWorkflow(projectPath: string): string {
  const file = join(projectPath, "docs", "workflow.md");
  if (!existsSync(file)) return "";
  const text = readFileSync(file, "utf8");
  const match = /验证分支[：:]\s*`?([^\s`]+)`?/.exec(text);
  return match?.[1]?.trim() || "";
}

/** 验证分支以项目配置为准，没配置再回退到 workflow.md。 */
async function targetBranchOf(row: { project_id: number; projectPath: string }): Promise<string> {
  const config = await requireBaseline(row.project_id);
  return config.verifyBranch.trim() || verifyBranchFromWorkflow(row.projectPath);
}

function setDeliveryError(requirementId: number, message: string | null) {
  db.prepare("UPDATE requirements SET delivery_error = ? WHERE id = ?").run(message, requirementId);
}

/** feature 分支相对基线的提交范围；取不到基线就返回 null，校验 HEAD。 */
async function featureRange(worktree: string, baseline: string, branch: string): Promise<string | null> {
  const base = baseline.trim();
  if (base) {
    for (const ref of [`origin/${base}`, base]) {
      const verified = await git(worktree, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
      if (verified.code === 0 && verified.stdout.trim()) return `${ref}..${branch}`;
    }
  }
  return null;
}

/** 推送当前需求的 feature 分支到远端。 */
export async function pushFeature(requirementId: number) {
  const row = getRequirement(requirementId);
  if (row.status !== "推送") throw new ApiError(400, "先通过本地验证，才能推送");

  const worktree = join(row.projectPath, ".worktrees", String(requirementId));
  if (!existsSync(worktree)) throw new ApiError(400, "还没有这个需求的工作目录");

  const remote = await git(worktree, ["remote"]);
  if (remote.code !== 0 || !remote.stdout.trim()) {
    const msg = "这个项目还没有配置远程仓库，不能推送";
    setDeliveryError(requirementId, msg);
    throw new ApiError(400, msg);
  }

  const config = await requireBaseline(row.project_id);
  const message = renderCommitMessage({
    config,
    kind: normalizeKind(row.kind),
    ticket: row.ticket,
    title: row.title,
    id: requirementId,
  });
  const selfCheck = validateCommitSubject(message, config);
  if (!selfCheck.ok) {
    const rule = describeRule(config);
    const msg = `生成的提交信息不符合项目规则：\n要求模板：${rule.template}\n示例：${rule.example}\n实际：${message}`;
    setDeliveryError(requirementId, msg);
    throw new ApiError(400, msg);
  }

  const dirty = await git(worktree, ["status", "--porcelain"]);
  if (dirty.stdout.trim()) {
    await git(worktree, ["add", "-A"]);
    const committed = await git(worktree, ["commit", "-m", message]);
    if (committed.code !== 0) {
      const msg = committed.stderr.trim() || "提交改动失败";
      setDeliveryError(requirementId, msg);
      throw new ApiError(400, msg);
    }
  }

  const branch = `feature/${requirementId}`;
  const subjects = await commitSubjects(worktree, await featureRange(worktree, config.baselineBranch, branch));
  const violations = findViolations(subjects, config);
  if (violations.length > 0) {
    const rule = describeRule(config);
    const msg = [
      "feature 分支里有提交信息不符合项目规则，已停止推送：",
      ...violations.map((item) => `- ${item}`),
      "",
      `要求模板：${rule.template}`,
      `示例：${rule.example}`,
    ].join("\n");
    setDeliveryError(requirementId, msg);
    throw new ApiError(400, msg);
  }

  const pushed = await git(worktree, ["push", "-u", "origin", branch]);
  if (pushed.code !== 0) {
    const msg = pushed.stderr.trim() || "推送 feature 分支失败";
    setDeliveryError(requirementId, msg);
    throw new ApiError(502, msg);
  }

  db.prepare("UPDATE requirements SET status = ?, delivery_error = NULL WHERE id = ?").run(
    "等待合入",
    requirementId,
  );
  return { branch, targetBranch: await targetBranchOf(row), status: "等待合入" };
}

/** 人确认后，把 feature 分支合入验证分支并推送。 */
export async function mergeToVerifyBranch(requirementId: number, targetBranchInput?: string) {
  const row = getRequirement(requirementId);
  if (row.status !== "等待合入") throw new ApiError(400, "先推送 feature 分支，才能合入验证分支");

  const configured = await targetBranchOf(row);
  const target = (targetBranchInput ?? "").trim() || configured;
  if (!target) {
    const msg = "请先在项目接入页确认验证分支";
    setDeliveryError(requirementId, msg);
    throw new ApiError(400, msg);
  }
  const branch = `feature/${requirementId}`;
  const remote = await git(row.projectPath, ["remote"]);
  if (remote.code !== 0 || !remote.stdout.trim()) {
    const msg = "这个项目还没有配置远程仓库，不能合入验证分支";
    setDeliveryError(requirementId, msg);
    throw new ApiError(400, msg);
  }

  const tempDir = join(row.projectPath, ".worktrees", `merge-${requirementId}`);
  await git(row.projectPath, ["fetch", "origin", target]);
  const added = await git(row.projectPath, ["worktree", "add", "--detach", tempDir, `origin/${target}`]);
  if (added.code !== 0) {
    const msg = added.stderr.trim() || `找不到远程验证分支 origin/${target}`;
    setDeliveryError(requirementId, msg);
    throw new ApiError(400, msg);
  }

  try {
    const merged = await git(tempDir, ["merge", "--no-ff", branch, "-m", `merge ${branch} into ${target}`]);
    if (merged.code !== 0) {
      await git(tempDir, ["merge", "--abort"]);
      const msg = `合入 ${target} 发生冲突，已停止。请解决冲突后再试`;
      setDeliveryError(requirementId, msg);
      throw new ApiError(409, msg);
    }
    const pushed = await git(tempDir, ["push", "origin", `HEAD:${target}`]);
    if (pushed.code !== 0) {
      const msg = pushed.stderr.trim() || `推送 ${target} 失败`;
      setDeliveryError(requirementId, msg);
      throw new ApiError(502, msg);
    }
  } finally {
    await git(row.projectPath, ["worktree", "remove", "--force", tempDir]);
  }

  db.prepare("UPDATE requirements SET status = ?, delivery_error = NULL WHERE id = ?").run(
    "部署",
    requirementId,
  );
  return { branch, targetBranch: target, status: "部署" };
}

/** 没配自动 pipeline 时，由人确认已部署或标记部署失败。 */
export function confirmDeploy(requirementId: number, deployed: boolean, note: string) {
  const row = getRequirement(requirementId);
  if (row.status !== "部署") throw new ApiError(400, "先合入验证分支，才能确认部署");

  const detail = note.trim();
  if (!deployed) {
    const msg = detail || "部署失败，请处理后重试或退回开发";
    db.exec("BEGIN");
    try {
      db.prepare(
        "INSERT INTO evidences (requirement_id, kind, title, result, detail) VALUES (?, 'deploy', ?, 'fail', ?)",
      ).run(requirementId, "部署结果", msg);
      setDeliveryError(requirementId, msg);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    return { status: "部署" };
  }

  db.exec("BEGIN");
  try {
    db.prepare(
      "INSERT INTO evidences (requirement_id, kind, title, result, detail) VALUES (?, 'deploy', ?, 'pass', ?)",
    ).run(requirementId, "部署完成", detail || "人工确认已部署");
    db.prepare("UPDATE requirements SET status = ?, delivery_error = NULL WHERE id = ?").run(
      "真机验证",
      requirementId,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { status: "真机验证" };
}

export function listEvidences(requirementId: number) {
  return db
    .prepare(
      `SELECT id, kind, title, result, detail, created_at AS createdAt
       FROM evidences WHERE requirement_id = ? ORDER BY id DESC`,
    )
    .all(requirementId) as {
    id: number;
    kind: string;
    title: string;
    result: string;
    detail: string;
    createdAt: string;
  }[];
}

export function addEvidence(requirementId: number, title: string, result: string, detail: string) {
  getRequirement(requirementId);
  if (!title.trim()) throw new ApiError(400, "请填写验收项标题");
  if (!["pass", "fail", "manual"].includes(result)) {
    throw new ApiError(400, "结果只能是通过、失败或人工确认");
  }
  const inserted = db
    .prepare("INSERT INTO evidences (requirement_id, kind, title, result, detail) VALUES (?, 'live', ?, ?, ?)")
    .run(requirementId, title.trim(), result, detail.trim());
  return { id: Number(inserted.lastInsertRowid) };
}

/** 每条真机证据都通过（或人工确认）且至少有一条真机证据，才算完成。 */
export function completeRequirement(requirementId: number) {
  const row = getRequirement(requirementId);
  if (row.status !== "真机验证") throw new ApiError(400, "先进入真机验证，才能完成需求");

  const items = listEvidences(requirementId).filter((item) => item.kind === "live");
  if (items.length === 0) throw new ApiError(400, "还没有真机验证证据，不能完成");
  if (items.some((item) => item.result === "fail")) {
    throw new ApiError(400, "还有失败的真机验证项，不能完成；请退回开发修复");
  }

  db.prepare("UPDATE requirements SET status = ?, delivery_error = NULL WHERE id = ?").run(
    "完成",
    requirementId,
  );
  return { status: "完成" };
}

/** 真机验证或部署失败时，退回开发继续修。 */
export function reopenToDevelop(requirementId: number, note: string) {
  const row = getRequirement(requirementId);
  if (!["部署", "真机验证"].includes(row.status)) {
    throw new ApiError(400, "当前状态不需要退回开发");
  }
  const reason = note.trim();
  if (!reason) throw new ApiError(400, "退回开发要写下原因");

  db.exec("BEGIN");
  try {
    db.prepare(
      "INSERT INTO evidences (requirement_id, kind, title, result, detail) VALUES (?, 'live', ?, 'fail', ?)",
    ).run(requirementId, "退回开发", reason);
    db.prepare("UPDATE requirements SET status = ?, delivery_error = ? WHERE id = ?").run(
      "开发",
      reason,
      requirementId,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { status: "开发" };
}

/** 给 git 调用加超时，超时就放弃，避免网络慢时卡住整个请求。 */
function gitWithTimeout(cwd: string, args: string[], timeoutMs: number) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    const child = spawn("git", args, { cwd });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 忽略
      }
      resolve({ code: 1, stdout, stderr: `${stderr}\n超时` });
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

/** 删除需求：先删库，再并行清理本地和远端，远端超时忽略。 */
export async function deleteRequirement(requirementId: number) {
  const row = getRequirement(requirementId);
  if (row.auto_state === "running") {
    throw new ApiError(409, "需求正在自动执行，请稍后再删除");
  }

  const branch = `feature/${requirementId}`;
  const worktree = join(row.projectPath, ".worktrees", String(requirementId));
  const localDir = join(row.projectPath, ".local", String(requirementId));

  // 先删库，关联记录靠外键级联；页面立刻能看到需求消失
  db.prepare("DELETE FROM requirements WHERE id = ?").run(requirementId);

  // 本地清理和远端删除并行，远端不阻塞响应
  const localCleanup = (async () => {
    if (existsSync(worktree)) {
      const removed = await git(row.projectPath, ["worktree", "remove", "--force", worktree]);
      if (removed.code !== 0) {
        rmSync(worktree, { recursive: true, force: true });
        await git(row.projectPath, ["worktree", "prune"]);
      }
    }
    if (existsSync(localDir)) rmSync(localDir, { recursive: true, force: true });
    // 必须在 worktree 移除之后删本地分支，否则分支被占用删不掉
    await git(row.projectPath, ["branch", "-D", branch]);
  })();

  const remoteCleanup = (async () => {
    const remote = await gitWithTimeout(row.projectPath, ["remote"], 3000);
    if (remote.code === 0 && remote.stdout.trim()) {
      // best effort，超时或失败都忽略
      await gitWithTimeout(row.projectPath, ["push", "origin", "--delete", branch], 5000);
    }
  })();

  await Promise.all([localCleanup, remoteCleanup]);
  return { ok: true };
}

/** 已完成的需求，人点「归档并清理」后删除 worktree、.local 过程文件和远程 feature 分支。 */
export async function archiveRequirement(requirementId: number) {
  const row = getRequirement(requirementId);
  if (row.status !== "完成") throw new ApiError(400, "只有已完成的需求才能归档清理");

  const worktree = join(row.projectPath, ".worktrees", String(requirementId));
  if (existsSync(worktree)) {
    await git(row.projectPath, ["worktree", "remove", "--force", worktree]);
  }
  const localDir = join(row.projectPath, ".local", String(requirementId));
  if (existsSync(localDir)) {
    rmSync(localDir, { recursive: true, force: true });
  }
  const remote = await git(row.projectPath, ["remote"]);
  if (remote.code === 0 && remote.stdout.trim()) {
    await git(row.projectPath, ["push", "origin", "--delete", `feature/${requirementId}`]);
  }
  return { ok: true };
}
