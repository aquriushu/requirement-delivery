import { existsSync } from "node:fs";
import { join } from "node:path";
import { db } from "./db.ts";
import { startClarify, questions } from "./clarify.ts";
import { startDevelop } from "./develop.ts";
import { pushFeature } from "./delivery.ts";
import { generatePlan } from "./plan.ts";
import { startRecon } from "./recon.ts";
import { generateSpec } from "./spec.ts";
import { startVerify } from "./verify.ts";
import { ApiError, storePath } from "./runtime.ts";

export type AutoState = "running" | "waiting" | "error" | "done" | null;

/** 自动执行中的步骤，用于横幅文案。 */
export const AUTO_STEP_LABELS: Record<string, string> = {
  recon: "摸底",
  clarify: "澄清",
  spec: "生成规格",
  plan: "生成方案",
  develop: "开发",
  verify: "本地验证",
  push: "推送 feature",
};

type RequirementRow = {
  id: number;
  status: string;
  kind: string | null;
  project_id: number;
  project_path: string;
  recon_draft: string | null;
  auto_state: string | null;
  auto_step: string | null;
  auto_message: string | null;
};

function getRow(id: number): RequirementRow {
  const row = db
    .prepare(
      `SELECT r.id, r.status, r.kind, r.project_id, r.recon_draft, r.auto_state, r.auto_step, r.auto_message,
              p.path AS project_path
       FROM requirements r JOIN projects p ON p.id = r.project_id
       WHERE r.id = ?`,
    )
    .get(id) as RequirementRow | undefined;
  if (!row) throw new ApiError(404, "需求不存在");
  return row;
}

function setAuto(id: number, state: AutoState, step: string, message: string) {
  db.prepare("UPDATE requirements SET auto_state = ?, auto_step = ?, auto_message = ? WHERE id = ?").run(
    state,
    step,
    message,
    id,
  );
}

export function clearAuto(id: number) {
  db.prepare("UPDATE requirements SET auto_state = NULL, auto_step = NULL, auto_message = NULL WHERE id = ?").run(id);
}

/** 同一需求同时只跑一条自动执行。 */
const running = new Set<number>();

export function isAutoRunning(requirementId: number): boolean {
  return running.has(requirementId);
}

export function autoRunningCount(): number {
  return running.size;
}

/** 服务重启后把残留的 running 标成 error。 */
export function recoverStaleAutoRuns() {
  db.prepare(
    `UPDATE requirements
     SET auto_state = 'error', auto_message = ?
     WHERE auto_state = 'running'`,
  ).run("服务重启导致自动执行中断，请点击继续自动执行");
}

function pendingQuestions(requirementId: number): number {
  const row = db
    .prepare("SELECT COUNT(*) AS total FROM questions WHERE requirement_id = ? AND status = 'pending'")
    .get(requirementId) as { total: number };
  return row.total;
}

function hasDocument(requirementId: number, kind: string): boolean {
  const row = db
    .prepare("SELECT 1 FROM documents WHERE requirement_id = ? AND kind = ? AND TRIM(content) <> '' LIMIT 1")
    .get(requirementId, kind);
  return Boolean(row);
}

function worktreeOf(row: RequirementRow): string {
  return join(storePath(row.project_path), ".worktrees", String(row.id));
}

type StepResult = { next: boolean; state?: AutoState; step?: string; message?: string };

/** 按当前状态决定下一步做什么；返回 next=false 表示停下来等人。 */
async function runOneStep(row: RequirementRow): Promise<StepResult> {
  const status = row.status;

  if (status === "完成") {
    return { next: false, state: "done", step: "done", message: "需求已完成" };
  }

  // 立项 / 摸底：没有 PRD 草稿就先摸底
  if (status === "立项" || status === "摸底") {
    if (!row.recon_draft?.trim()) {
      setAuto(row.id, "running", "recon", "自动执行中：摸底");
      await startRecon(row.id);
      return { next: true };
    }
    return { next: true };
  }

  // 澄清：跑一次澄清；有未答问题就停下等
  if (status === "澄清") {
    const pending = pendingQuestions(row.id);
    if (pending > 0) {
      return {
        next: false,
        state: "waiting",
        step: "clarify",
        message: `还有 ${pending} 个澄清问题需要你回答`,
      };
    }
    // 澄清从没跑过（没有问题也没有决策）时先跑一次
    const asked = db
      .prepare("SELECT 1 FROM questions WHERE requirement_id = ? LIMIT 1")
      .get(row.id);
    const decided = db.prepare("SELECT 1 FROM decisions WHERE requirement_id = ? LIMIT 1").get(row.id);
    if (!asked && !decided) {
      setAuto(row.id, "running", "clarify", "自动执行中：澄清");
      await startClarify(row.id);
      return { next: true };
    }
    // 问题都答完了，继续生成规格与方案
    if (!hasDocument(row.id, "spec")) {
      setAuto(row.id, "running", "spec", "自动执行中：生成规格");
      await generateSpec(row.id);
      return { next: true };
    }
    if (!hasDocument(row.id, "plan")) {
      setAuto(row.id, "running", "plan", "自动执行中：生成方案");
      await generatePlan(row.id);
      return { next: true };
    }
    return { next: true };
  }

  if (status === "规格") {
    if (!hasDocument(row.id, "spec")) {
      setAuto(row.id, "running", "spec", "自动执行中：生成规格");
      await generateSpec(row.id);
      return { next: true };
    }
    if (!hasDocument(row.id, "plan")) {
      setAuto(row.id, "running", "plan", "自动执行中：生成方案");
      await generatePlan(row.id);
      return { next: true };
    }
    return { next: true };
  }

  if (status === "方案" || status === "检查") {
    if (!hasDocument(row.id, "plan")) {
      setAuto(row.id, "running", "plan", "自动执行中：生成方案");
      await generatePlan(row.id);
      return { next: true };
    }
    return {
      next: false,
      state: "waiting",
      step: "review",
      message: "方案已生成，请到「检查」页通过或打回",
    };
  }

  if (status === "开发") {
    const worktree = worktreeOf(row);
    if (!existsSync(worktree)) {
      setAuto(row.id, "running", "develop", "自动执行中：开发");
      await startDevelop(row.id);
      return { next: true };
    }
    // 已有工作目录说明开发跑过，进入本地验证
    setAuto(row.id, "running", "verify", "自动执行中：本地验证");
    await startVerify(row.id);
    return { next: true };
  }

  if (status === "本地验证") {
    setAuto(row.id, "running", "verify", "自动执行中：本地验证");
    await startVerify(row.id);
    return { next: true };
  }

  if (status === "推送") {
    setAuto(row.id, "running", "push", "自动执行中：推送 feature");
    await pushFeature(row.id);
    return { next: true };
  }

  if (status === "等待合入") {
    return {
      next: false,
      state: "waiting",
      step: "merge",
      message: "feature 已推送，等待你确认合入验证分支",
    };
  }

  if (status === "部署") {
    return {
      next: false,
      state: "waiting",
      step: "deploy",
      message: "已合入验证分支，等待部署/确认已部署",
    };
  }

  if (status === "真机验证") {
    return { next: false, state: "waiting", step: "live", message: "等待真机验证并完成需求" };
  }

  return { next: false, state: "waiting", step: "", message: "已停在当前步骤" };
}

const MAX_STEPS = 12;

async function runLoop(requirementId: number) {
  try {
    for (let i = 0; i < MAX_STEPS; i += 1) {
      const row = getRow(requirementId);
      const result = await runOneStep(row);
      if (!result.next) {
        setAuto(requirementId, result.state ?? "waiting", result.step ?? "", result.message ?? "");
        return;
      }
      // 下一步前再看一眼状态，避免重复执行同一步
      const after = getRow(requirementId);
      if (after.status === row.status && !after.auto_step) break;
    }
    const final = getRow(requirementId);
    if (final.status === "完成") {
      setAuto(requirementId, "done", "done", "需求已完成");
    } else {
      setAuto(requirementId, "waiting", final.auto_step ?? "", "已停在当前步骤，请继续");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const row = getRow(requirementId);
    setAuto(requirementId, "error", row.auto_step ?? "", message);
  } finally {
    running.delete(requirementId);
  }
}

/** 启动或继续自动执行。已经在跑就直接返回当前状态。 */
export function startAuto(requirementId: number): { autoState: AutoState; autoStep: string; autoMessage: string } {
  const row = getRow(requirementId);
  if (running.has(requirementId)) {
    return { autoState: "running", autoStep: row.auto_step ?? "", autoMessage: row.auto_message ?? "" };
  }
  if (row.status === "完成") {
    setAuto(requirementId, "done", "done", "需求已完成");
    return { autoState: "done", autoStep: "done", autoMessage: "需求已完成" };
  }

  running.add(requirementId);
  setAuto(requirementId, "running", row.auto_step ?? "recon", "自动执行中");
  void runLoop(requirementId);
  return { autoState: "running", autoStep: row.auto_step ?? "recon", autoMessage: "自动执行中" };
}

/** 检查通过后自动继续。 */
export function continueAfterReview(requirementId: number) {
  const row = getRow(requirementId);
  if (row.status === "开发") {
    void startAuto(requirementId);
    return;
  }
  if (row.status === "规格" || row.status === "方案") {
    setAuto(requirementId, "waiting", "review", "已打回到「规格/方案」，请处理后重新检查");
  }
}

/** 澄清全部答完后自动继续。 */
export function continueAfterAnswers(requirementId: number) {
  const row = getRow(requirementId);
  if (row.status !== "澄清") return;
  if (pendingQuestions(requirementId) > 0) return;
  void startAuto(requirementId);
}

/** 退回开发后重新跑 开发→验证→推送。 */
export function continueAfterReopen(requirementId: number) {
  void startAuto(requirementId);
}

export function autoStatusOf(requirementId: number) {
  const row = db
    .prepare("SELECT auto_state, auto_step, auto_message FROM requirements WHERE id = ?")
    .get(requirementId) as
    | { auto_state: string | null; auto_step: string | null; auto_message: string | null }
    | undefined;
  if (!row) return { autoState: null, autoStep: "", autoMessage: "" };
  return {
    autoState: (row.auto_state as AutoState) ?? null,
    autoStep: row.auto_step ?? "",
    autoMessage: row.auto_message ?? "",
  };
}

/** 供横幅展示的步骤中文名。 */
export function stepLabel(step: string): string {
  return AUTO_STEP_LABELS[step] ?? step;
}

export { questions };
