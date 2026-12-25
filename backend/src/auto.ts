import { db } from "./db.ts";
import { startClarify, questions } from "./clarify.ts";
import { startDevelop } from "./develop.ts";
import { pushFeature } from "./delivery.ts";
import { generatePlan } from "./plan.ts";
import { startRecon } from "./recon.ts";
import { generateSpec } from "./spec.ts";
import { interruptAllRunning, interruptRuns, timedStep } from "./step-runs.ts";
import { latestPass } from "./quality-review.ts";
import { startVerify, VERIFY_STEPS, type VerifyStep } from "./verify.ts";
import { ApiError, storePath } from "./runtime.ts";

export type AutoState = "running" | "waiting" | "error" | "done" | null;

/** 自动执行中的步骤，用于横幅文案。 */
export const AUTO_STEP_LABELS: Record<string, string> = {
  recon: "摸底",
  clarify: "澄清",
  spec: "生成规格",
  plan: "生成方案",
  develop: "开发",
  compile: "编译",
  unit: "单元测试",
  integration: "集成测试",
  localstart: "本地启动验证",
  verify: "本地验证",
  push: "推送 feature",
};

/** 验证状态 → 自动步骤 key。 */
const VERIFY_STEP_KEY: Record<VerifyStep, string> = {
  编译: "compile",
  单元测试: "unit",
  集成测试: "integration",
  本地启动验证: "localstart",
};

type RequirementRow = {
  id: number;
  status: string;
  kind: string | null;
  project_id: number;
  project_path: string;
  recon_draft: string | null;
  recon_state: string | null;
  clarify_state: string | null;
  auto_state: string | null;
  auto_step: string | null;
  auto_message: string | null;
};

function getRow(id: number): RequirementRow {
  const row = db
    .prepare(
      `SELECT r.id, r.status, r.kind, r.project_id, r.recon_draft, r.recon_state, r.clarify_state,
              r.auto_state, r.auto_step, r.auto_message, p.path AS project_path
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

/** 服务重启后清理残留的 running 状态。 */
export function recoverStaleAutoRuns() {
  const message = "服务重启导致自动执行中断，请点击继续自动执行";
  db.prepare(
    `UPDATE requirements SET auto_state = 'error', auto_message = ? WHERE auto_state = 'running'`,
  ).run(message);
  // 澄清/摸底的状态标记回到空，允许重跑
  db.prepare("UPDATE requirements SET clarify_state = NULL WHERE clarify_state = 'running'").run();
  db.prepare("UPDATE requirements SET recon_state = NULL WHERE recon_state = 'running'").run();
  interruptAllRunning("服务重启导致步骤中断");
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

/** 规格和方案都评审通过后，自动通过检查并进入开发。 */
function autoApproveReview(requirementId: number, specRound: number, planRound: number) {
  const note = `AI 评审通过（规格第 ${specRound} 轮 / 方案第 ${planRound} 轮），自动进入开发`;
  db.exec("BEGIN");
  try {
    db.prepare("INSERT INTO reviews (requirement_id, result, note) VALUES (?, ?, ?)").run(
      requirementId,
      "pass",
      note,
    );
    db.prepare("UPDATE requirements SET status = ? WHERE id = ?").run("开发", requirementId);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

type StepResult = { next: boolean; state?: AutoState; step?: string; message?: string };

/** 按当前状态决定下一步做什么；返回 next=false 表示停下来等人。 */
async function runOneStep(row: RequirementRow): Promise<StepResult> {
  const status = row.status;

  if (status === "完成") {
    return { next: false, state: "done", step: "done", message: "需求已完成" };
  }

  // 立项 / 摸底：没有 PRD 草稿、或草稿已过期（提交补充后）就重新摸底
  if (status === "立项" || status === "摸底") {
    const stale = (row.recon_state ?? "").trim() === "stale";
    if (stale || !row.recon_draft?.trim()) {
      setAuto(row.id, "running", "recon", "自动执行中：摸底");
      await timedStep(row.id, "摸底", () => startRecon(row.id));
      return { next: true };
    }
    // 已有 PRD 草稿：推进到澄清，避免原地空转
    db.prepare("UPDATE requirements SET status = ? WHERE id = ?").run("澄清", row.id);
    return { next: true };
  }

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
    // 只看 clarify_state：waiting/done 视为已澄清；空或 failed 时重跑
    const clarifyState = (row.clarify_state ?? "").trim();
    const clarified = clarifyState === "waiting" || clarifyState === "done";
    if (!clarified) {
      setAuto(row.id, "running", "clarify", "自动执行中：澄清");
      await timedStep(row.id, "澄清", () => startClarify(row.id));
      // 澄清不改 status，跑完立刻看有没有待答问题
      const produced = pendingQuestions(row.id);
      if (produced > 0) {
        return {
          next: false,
          state: "waiting",
          step: "clarify",
          message: `还有 ${produced} 个澄清问题需要你回答`,
        };
      }
      return { next: true };
    }
    // 澄清已完成：规格/方案缺文档或缺评审通过就重新生成，两者都 pass 才自动进入开发
    if (!hasDocument(row.id, "spec") || !latestPass(row.id, "spec")) {
      setAuto(row.id, "running", "spec", "自动执行中：生成规格");
      await timedStep(row.id, "规格", () => generateSpec(row.id));
      return { next: true };
    }
    if (!hasDocument(row.id, "plan") || !latestPass(row.id, "plan")) {
      setAuto(row.id, "running", "plan", "自动执行中：生成方案");
      await timedStep(row.id, "方案", () => generatePlan(row.id));
      return { next: true };
    }
    autoApproveReview(row.id, latestPass(row.id, "spec")!.round, latestPass(row.id, "plan")!.round);
    return { next: true };
  }

  if (status === "规格") {
    if (!hasDocument(row.id, "spec") || !latestPass(row.id, "spec")) {
      setAuto(row.id, "running", "spec", "自动执行中：生成规格");
      await timedStep(row.id, "规格", () => generateSpec(row.id));
      return { next: true };
    }
    if (!hasDocument(row.id, "plan") || !latestPass(row.id, "plan")) {
      setAuto(row.id, "running", "plan", "自动执行中：生成方案");
      await timedStep(row.id, "方案", () => generatePlan(row.id));
      return { next: true };
    }
    // 规格和方案都有最新评审通过：直接通过检查进入开发
    autoApproveReview(row.id, latestPass(row.id, "spec")!.round, latestPass(row.id, "plan")!.round);
    return { next: true };
  }

  if (status === "方案" || status === "检查") {
    if (!hasDocument(row.id, "plan")) {
      setAuto(row.id, "running", "plan", "自动执行中：生成方案");
      await timedStep(row.id, "方案", () => generatePlan(row.id));
      return { next: true };
    }
    // 规格缺评审通过：先重新生成规格，再紧接着生成方案（方案依赖规格）
    if (!hasDocument(row.id, "spec") || !latestPass(row.id, "spec")) {
      setAuto(row.id, "running", "spec", "自动执行中：生成规格");
      await timedStep(row.id, "规格", () => generateSpec(row.id));
      setAuto(row.id, "running", "plan", "自动执行中：生成方案");
      await timedStep(row.id, "方案", () => generatePlan(row.id));
      return { next: true };
    }
    if (!latestPass(row.id, "plan")) {
      setAuto(row.id, "running", "plan", "自动执行中：生成方案");
      await timedStep(row.id, "方案", () => generatePlan(row.id));
      return { next: true };
    }
    autoApproveReview(row.id, latestPass(row.id, "spec")!.round, latestPass(row.id, "plan")!.round);
    return { next: true };
  }

  if (status === "开发") {
    // 无条件调 startDevelop：prepareWorktree 会复用已有 worktree 和未提交改动
    setAuto(row.id, "running", "develop", "自动执行中：开发");
    await timedStep(row.id, "开发", () => startDevelop(row.id));
    return { next: true };
  }

  // 编译 / 单元测试 / 集成测试 / 本地启动验证（旧状态「本地验证」按编译处理）
  const verifyStep = status === "本地验证" ? "编译" : VERIFY_STEPS.find((item) => item === status);
  if (verifyStep) {
    const key = VERIFY_STEP_KEY[verifyStep];
    setAuto(row.id, "running", key, `自动执行中：${verifyStep}`);
    await startVerify(row.id);
    return { next: true };
  }

  if (status === "推送") {
    setAuto(row.id, "running", "push", "自动执行中：推送 feature");
    await timedStep(row.id, "推送", () => pushFeature(row.id));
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

const MAX_STEPS = 30;

/** 一步是否真的有进展：状态、澄清态、草稿或文档任何变化都算。 */
function progressKey(requirementId: number): string {
  const row = getRow(requirementId);
  const docs = db
    .prepare("SELECT kind, COUNT(*) AS total FROM documents WHERE requirement_id = ? GROUP BY kind ORDER BY kind")
    .all(requirementId) as { kind: string; total: number }[];
  const counts = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM questions WHERE requirement_id = ?) AS questions,
         (SELECT COUNT(*) FROM decisions WHERE requirement_id = ?) AS decisions,
         (SELECT COUNT(*) FROM step_runs WHERE requirement_id = ?) AS runs`,
    )
    .get(requirementId, requirementId, requirementId) as {
    questions: number;
    decisions: number;
    runs: number;
  };
  return [
    row.status,
    row.clarify_state ?? "",
    row.recon_state ?? "",
    (row.recon_draft ?? "").length,
    docs.map((item) => `${item.kind}:${item.total}`).join(","),
    counts.questions,
    counts.decisions,
    counts.runs,
  ].join("|");
}

async function runLoop(requirementId: number) {
  try {
    for (let i = 0; i < MAX_STEPS; i += 1) {
      const before = progressKey(requirementId);
      const row = getRow(requirementId);
      const result = await runOneStep(row);
      if (!result.next) {
        setAuto(requirementId, result.state ?? "waiting", result.step ?? "", result.message ?? "");
        return;
      }
      // 兜底：状态、澄清态、草稿、文档、问答都没有变化，才算没进展
      if (progressKey(requirementId) === before) {
        setAuto(requirementId, "waiting", getRow(requirementId).auto_step ?? "", "已停在当前步骤，请继续");
        return;
      }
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
    // 把该步骤残留的 running 记录标成 interrupted，避免一直显示进行中
    const stepLabel = AUTO_STEP_LABELS[row.auto_step ?? ""] ?? "";
    if (stepLabel) interruptRuns(requirementId, stepLabel, message);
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

/** 退回开发后重新跑 开发→编译→…→推送。 */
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
