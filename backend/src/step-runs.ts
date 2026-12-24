import { db } from "./db.ts";
import { ApiError } from "./runtime.ts";

export type StepRunStatus = "running" | "passed" | "failed" | "skipped" | "interrupted";

export type StepRun = {
  id: number;
  step: string;
  attempt: number;
  status: StepRunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
};

function nextAttempt(requirementId: number, step: string): number {
  const row = db
    .prepare("SELECT COALESCE(MAX(attempt), 0) AS maxAttempt FROM step_runs WHERE requirement_id = ? AND step = ?")
    .get(requirementId, step) as { maxAttempt: number };
  return row.maxAttempt + 1;
}

/** 开一条 running 记录，返回 id。 */
export function beginRun(requirementId: number, step: string): number {
  const attempt = nextAttempt(requirementId, step);
  const result = db
    .prepare(
      "INSERT INTO step_runs (requirement_id, step, attempt, status, started_at) VALUES (?, ?, ?, 'running', datetime('now'))",
    )
    .run(requirementId, step, attempt);
  return Number(result.lastInsertRowid);
}

export function finishRun(
  runId: number,
  status: StepRunStatus,
  error?: string | null,
) {
  const row = db.prepare("SELECT started_at FROM step_runs WHERE id = ?").get(runId) as
    | { started_at: string }
    | undefined;
  if (!row) return;
  // 用 SQLite 自己的时钟算耗时，避免跨时区字符串比较问题
  db.prepare(
    `UPDATE step_runs
     SET status = ?, finished_at = datetime('now'),
         duration_ms = CAST((julianday('now') - julianday(started_at)) * 86400000 AS INTEGER),
         error = ?
     WHERE id = ?`,
  ).run(status, error ? error.slice(0, 4000) : null, runId);
}

/** 一条 skipped 记录：跳过也算一次尝试。 */
export function recordSkipped(requirementId: number, step: string, reason: string) {
  const attempt = nextAttempt(requirementId, step);
  db.prepare(
    `INSERT INTO step_runs (requirement_id, step, attempt, status, started_at, finished_at, duration_ms, error)
     VALUES (?, ?, ?, 'skipped', datetime('now'), datetime('now'), 0, ?)`,
  ).run(requirementId, step, attempt, reason);
}

/** 把某需求某步骤的 running 记录标成 interrupted。 */
export function interruptRuns(requirementId: number, step: string, reason: string) {
  db.prepare(
    `UPDATE step_runs
     SET status = 'interrupted', finished_at = datetime('now'),
         duration_ms = CAST((julianday('now') - julianday(started_at)) * 86400000 AS INTEGER),
         error = ?
     WHERE requirement_id = ? AND step = ? AND status = 'running'`,
  ).run(reason, requirementId, step);
}

/** 服务重启时把所有残留的 running 记录标成 interrupted。 */
export function interruptAllRunning(reason: string) {
  db.prepare(
    `UPDATE step_runs
     SET status = 'interrupted', finished_at = datetime('now'),
         duration_ms = CAST((julianday('now') - julianday(started_at)) * 86400000 AS INTEGER),
         error = ?
     WHERE status = 'running'`,
  ).run(reason);
}

export function listStepRuns(requirementId: number): StepRun[] {
  const rows = db
    .prepare(
      `SELECT id, step, attempt, status, started_at AS startedAt, finished_at AS finishedAt,
              duration_ms AS durationMs, error
       FROM step_runs WHERE requirement_id = ? ORDER BY id`,
    )
    .all(requirementId) as StepRun[];
  return rows;
}

/** 包一个步骤：自动开记录、成功记 passed、失败记 failed 并带错误。 */
export async function timedStep<T>(
  requirementId: number,
  step: string,
  fn: () => Promise<T>,
): Promise<T> {
  const runId = beginRun(requirementId, step);
  try {
    const result = await fn();
    finishRun(runId, "passed");
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    finishRun(runId, "failed", message);
    throw error;
  }
}

export type StepStat = { step: string; runs: number; avgMs: number; maxMs: number };

/** 项目最近 N 个需求的步骤耗时统计，只算 passed/failed 且有耗时。 */
export function projectStepStats(projectId: number, limit: number): StepStat[] {
  const requirementRows = db
    .prepare("SELECT id FROM requirements WHERE project_id = ? ORDER BY id DESC LIMIT ?")
    .all(projectId, limit) as { id: number }[];
  if (requirementRows.length === 0) return [];
  const ids = requirementRows.map((row) => row.id);
  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT step, COUNT(*) AS runs, AVG(duration_ms) AS avgMs, MAX(duration_ms) AS maxMs
       FROM step_runs
       WHERE requirement_id IN (${placeholders})
         AND status IN ('passed', 'failed')
         AND duration_ms IS NOT NULL
       GROUP BY step
       ORDER BY avgMs DESC`,
    )
    .all(...ids) as { step: string; runs: number; avgMs: number; maxMs: number }[];
  return rows.map((row) => ({
    step: row.step,
    runs: row.runs,
    avgMs: Math.round(row.avgMs ?? 0),
    maxMs: Math.round(row.maxMs ?? 0),
  }));
}

export function assertProject(projectId: number) {
  const row = db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
  if (!row) throw new ApiError(404, "项目不存在");
}
