import { db } from "./db.ts";
import { clearReviews } from "./quality-review.ts";
import { ApiError } from "./runtime.ts";

export type Supplement = {
  id: number;
  content: string;
  kind: string;
  section: string;
  createdAt: string;
};

export const SUPPLEMENT_KINDS = ["background", "correction", "acceptance"] as const;

export function listSupplements(requirementId: number): Supplement[] {
  return db
    .prepare(
      `SELECT id, content, kind, section, created_at AS createdAt
       FROM requirement_supplements WHERE requirement_id = ? ORDER BY id`,
    )
    .all(requirementId) as Supplement[];
}

/** 拼成提示词里的一段文本，最新优先。 */
export function supplementsText(requirementId: number): string {
  const list = listSupplements(requirementId);
  if (list.length === 0) return "";
  const label: Record<string, string> = {
    background: "补充业务背景",
    correction: "纠正不准确的地方",
    acceptance: "补充验收要求",
  };
  return list
    .slice()
    .reverse()
    .map((item, index) => {
      const tag = label[item.kind] ?? item.kind;
      const section = item.section ? `（${item.section}）` : "";
      return `${index + 1}. [${tag}${section}] ${item.content}`;
    })
    .join("\n");
}

export function addSupplement(
  requirementId: number,
  input: { content?: string; kind?: string; section?: string },
): Supplement {
  const row = db.prepare("SELECT id, status, auto_state FROM requirements WHERE id = ?").get(requirementId) as
    | { id: number; status: string; auto_state: string | null }
    | undefined;
  if (!row) throw new ApiError(404, "需求不存在");
  if (row.status === "完成") throw new ApiError(400, "需求已完成，不能再补充信息");
  if (row.auto_state === "running") throw new ApiError(409, "需求正在自动执行，请稍后再补充");

  const content = (input.content ?? "").trim();
  if (!content) throw new ApiError(400, "请填写补充内容");
  const kind = SUPPLEMENT_KINDS.includes((input.kind ?? "") as never) ? (input.kind as string) : "background";
  const section = (input.section ?? "").trim();

  const result = db
    .prepare("INSERT INTO requirement_supplements (requirement_id, content, kind, section) VALUES (?, ?, ?, ?)")
    .run(requirementId, content, kind, section);

  resetForSupplement(requirementId);

  return db
    .prepare(
      `SELECT id, content, kind, section, created_at AS createdAt FROM requirement_supplements WHERE id = ?`,
    )
    .get(Number(result.lastInsertRowid)) as Supplement;
}

/**
 * 提交补充后重置流程：保留已回答的问答，作废未答问题和旧决策、旧规格/方案、旧评审。
 * 上一版 recon_draft 保留作为修订底稿。
 */
export function resetForSupplement(requirementId: number) {
  db.exec("BEGIN");
  try {
    db.prepare("DELETE FROM questions WHERE requirement_id = ? AND status = 'pending'").run(requirementId);
    db.prepare("DELETE FROM decisions WHERE requirement_id = ?").run(requirementId);
    db.prepare("DELETE FROM documents WHERE requirement_id = ? AND kind IN ('spec', 'plan')").run(requirementId);
    clearReviews(requirementId);
    db.prepare(
      `UPDATE requirements
       SET status = ?, recon_state = ?, recon_error = NULL, clarify_state = NULL, clarify_error = NULL,
           develop_error = NULL, verify_error = NULL, delivery_error = NULL,
           auto_state = NULL, auto_step = NULL, auto_message = NULL
       WHERE id = ?`,
    ).run("摸底", "stale", requirementId);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
