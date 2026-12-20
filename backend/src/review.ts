import { db } from "./db.ts";
import { ApiError } from "./runtime.ts";
import { latestDocument } from "./spec.ts";

const RESULTS = {
  pass: "开发",
  reject_spec: "规格",
  reject_plan: "方案",
} as const;

type ReviewResult = keyof typeof RESULTS;

export function listReviews(requirementId: number) {
  return db
    .prepare(
      `SELECT id, result, note, created_at AS createdAt
       FROM reviews WHERE requirement_id = ? ORDER BY id DESC`,
    )
    .all(requirementId) as { id: number; result: string; note: string; createdAt: string }[];
}

export function submitReview(requirementId: number, result: string, note: string) {
  if (!(result in RESULTS)) throw new ApiError(400, "请选择通过、打回规格或打回方案");
  const decision = result as ReviewResult;
  const text = note.trim();
  if (decision !== "pass" && !text) throw new ApiError(400, "打回要写下原因");

  const requirement = db.prepare("SELECT id FROM requirements WHERE id = ?").get(requirementId);
  if (!requirement) throw new ApiError(404, "需求不存在");
  if (!latestDocument(requirementId, "spec") || !latestDocument(requirementId, "plan")) {
    throw new ApiError(400, "先要有规格和方案，才能检查");
  }

  const status = RESULTS[decision];
  db.exec("BEGIN");
  try {
    db.prepare("INSERT INTO reviews (requirement_id, result, note) VALUES (?, ?, ?)").run(
      requirementId,
      decision,
      text,
    );
    db.prepare("UPDATE requirements SET status = ? WHERE id = ?").run(status, requirementId);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return { status };
}
