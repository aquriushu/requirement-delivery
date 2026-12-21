import { join } from "node:path";
import { requirementDir, writeStepInput, writeStepOutput } from "./artifacts.ts";
import { mapRulesFor } from "./codebase-map.ts";
import { db } from "./db.ts";
import { defaultExecutor, executorMissing } from "./executor.ts";
import { requireBaselineForRequirement } from "./project-config.ts";
import { ApiError, storePath } from "./runtime.ts";

/** 决策强度：决定 agent 把边界情况归给自己还是交给人。 */
export const DECISION_MODES = {
  conservative: {
    label: "审慎对齐",
    rule: "只有已有明确承诺或项目证据能唯一确定结果时你才自己定；其余一律交给人。",
  },
  balanced: {
    label: "平衡",
    rule: "低风险、可逆、不改变参与者/可观察结果/业务规则/范围边界的选择你自己定；其余交给人。",
  },
  autonomous: {
    label: "高度自主",
    rule: "在已有业务边界内，可逆的选择你自己定；只有范围扩张、不可逆承诺、合规风险或结果显著不同时交给人。",
  },
  full: {
    label: "完全自主",
    rule: "全部自己定，不向人提问。但必须遵守已有的业务方案和边界。",
  },
} as const;

export type DecisionMode = keyof typeof DECISION_MODES;

type RequirementRow = {
  id: number;
  title: string;
  prd: string | null;
  goal: string | null;
  recon_draft: string | null;
  decision_mode: string;
  project_path: string;
};

function getRequirement(id: number): RequirementRow {
  const row = db
    .prepare(
      `SELECT r.id, r.title, r.prd, r.goal, r.recon_draft, r.decision_mode, p.path AS project_path
       FROM requirements r JOIN projects p ON p.id = r.project_id
       WHERE r.id = ?`,
    )
    .get(id) as RequirementRow | undefined;
  if (!row) throw new ApiError(404, "需求不存在");
  return row;
}

function clarifyPrompt(row: RequirementRow, mapRules: string) {
  const mode = (DECISION_MODES[row.decision_mode as DecisionMode] ?? DECISION_MODES.balanced);
  const parts = [
    "你是一个资深的需求分析师，正在做需求澄清。",
    "",
    "## 需求标题",
    row.title,
  ];
  if (row.prd?.trim()) parts.push("", "## 业务方给的原始 PRD", row.prd.trim());
  if (row.goal?.trim()) parts.push("", "## 业务方给的一句话目标", row.goal.trim());
  if (row.recon_draft?.trim()) parts.push("", "## 摸底草稿", row.recon_draft.trim());
  if (mapRules) parts.push("", mapRules);

  parts.push(
    "",
    "## 决策强度",
    `当前是「${mode.label}」：${mode.rule}`,
    "",
    "## 你要做的",
    "把这次需求里所有还没定的点找出来，按归属分类，然后用 JSON 输出。",
    "",
    "每个待定项必须归到下面四种之一：",
    "- `upstream`：上游已有明确约定（PRD 原文、公司规范、既有接口契约）。必须给出 `source` 指出出处。",
    "- `project_evidence`：项目代码或文档能唯一确定。必须给出 `source` 指出具体文件路径。",
    "- `agent_authority`：属于技术选择，你有权决定。必须给出你选的 `decision` 和 `reason`。",
    "- `needs_user_input`：属于业务语义，只有业务方知道。必须给出 `why`（为什么必须问）和 `recommendation`（你建议的答案）。",
    "",
    "## 硬性要求",
    "- 只读代码，不要修改任何文件。",
    "- 不要编造。读不出来就归到 needs_user_input。",
    "- 归到 upstream 或 project_evidence 的，如果指不出具体出处，必须改归为 needs_user_input。",
    "- 同一件事只出现一次，不要重复。",
    "- 用中文。",
    "",
    "## 输出格式",
    "只输出一个 JSON 对象，不要任何解释、不要代码块标记：",
    '{"items":[{"authority":"needs_user_input","title":"简短标题","question":"完整问题","why":"为什么必须问","recommendation":"建议答案"},{"authority":"agent_authority","title":"简短标题","decision":"你定的结论","reason":"为什么这么定"},{"authority":"project_evidence","title":"简短标题","decision":"结论","source":"backend/src/xxx.ts","reason":"依据"}]}',
  );
  return parts.join("\n");
}

/** 从模型输出里取出 JSON，容忍外面包了代码块或前后有废话。 */
function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate);
  } catch {
    const start = candidate.indexOf("{");
    const end = candidate.lastIndexOf("}");
    if (start >= 0 && end > start) {
      return JSON.parse(candidate.slice(start, end + 1));
    }
    throw new Error("模型输出里没有找到 JSON");
  }
}

type RawItem = {
  authority?: string;
  title?: string;
  question?: string;
  why?: string;
  recommendation?: string;
  decision?: string;
  reason?: string;
  source?: string;
};

const VALID_AUTHORITIES = new Set(["upstream", "project_evidence", "agent_authority", "needs_user_input"]);

export async function startClarify(requirementId: number) {
  const row = getRequirement(requirementId);
  await requireBaselineForRequirement(requirementId);
  const executor = defaultExecutor();
  if (!executor.command()) {
    throw new ApiError(400, executorMissing(executor.id));
  }

  const prompt = clarifyPrompt(row, mapRulesFor(storePath(row.project_path)));
  const projectPath = storePath(row.project_path);
  writeStepInput(projectPath, requirementId, "clarify", prompt);
  const outputFile = join(requirementDir(projectPath, requirementId), "clarify-output.md");

  db.prepare("UPDATE requirements SET clarify_state = ? WHERE id = ?").run("running", requirementId);

  const result = await executor.run({ prompt, workspace: projectPath, outputFile });
  writeStepOutput(projectPath, requirementId, "clarify", result.text || result.error || "");

  if (!result.ok) {
    db.prepare("UPDATE requirements SET clarify_state = ?, clarify_error = ? WHERE id = ?").run(
      "failed",
      result.error ?? "执行失败",
      requirementId,
    );
    throw new ApiError(502, result.error ?? "澄清失败");
  }

  let items: RawItem[];
  try {
    const parsed = extractJson(result.text) as { items?: RawItem[] };
    items = Array.isArray(parsed.items) ? parsed.items : [];
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    db.prepare("UPDATE requirements SET clarify_state = ?, clarify_error = ? WHERE id = ?").run(
      "failed",
      `解析失败：${message}`,
      requirementId,
    );
    throw new ApiError(502, `解析失败：${message}`);
  }

  // 先清掉上一轮未回答的问题，保留已答的作为历史
  db.prepare("DELETE FROM questions WHERE requirement_id = ? AND status = 'pending'").run(requirementId);
  db.prepare("DELETE FROM decisions WHERE requirement_id = ?").run(requirementId);

  const nextSeq = (): number => {
    const row = db
      .prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM questions WHERE requirement_id = ?")
      .get(requirementId) as { maxSeq: number };
    return row.maxSeq + 1;
  };

  let seq = nextSeq();
  const insertQuestion = db.prepare(
    `INSERT INTO questions (requirement_id, seq, title, question, why, recommendation, authority, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertDecision = db.prepare(
    `INSERT INTO decisions (requirement_id, title, decision, reason, authority, source)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );

  for (const item of items) {
    const authority = VALID_AUTHORITIES.has(item.authority ?? "") ? (item.authority as string) : "needs_user_input";
    const title = (item.title ?? "").trim() || "未命名";
    if (authority === "needs_user_input") {
      insertQuestion.run(
        requirementId,
        seq++,
        title,
        (item.question ?? "").trim() || title,
        (item.why ?? "").trim(),
        (item.recommendation ?? "").trim() || null,
        authority,
        "pending",
      );
    } else {
      insertDecision.run(
        requirementId,
        title,
        (item.decision ?? "").trim(),
        (item.reason ?? "").trim(),
        authority,
        (item.source ?? "").trim() || null,
      );
    }
  }

  db.prepare("UPDATE requirements SET clarify_state = ?, clarify_error = NULL WHERE id = ?").run(
    "waiting",
    requirementId,
  );

  return { questions: questions(requirementId), decisions: decisions(requirementId) };
}

export function questions(requirementId: number) {
  return db
    .prepare(
      `SELECT id, seq, title, question, why, recommendation, answer, authority, status
       FROM questions WHERE requirement_id = ? ORDER BY seq`,
    )
    .all(requirementId) as {
    id: number;
    seq: number;
    title: string;
    question: string;
    why: string;
    recommendation: string | null;
    answer: string | null;
    authority: string;
    status: string;
  }[];
}

export function decisions(requirementId: number) {
  return db
    .prepare(
      `SELECT id, title, decision, reason, authority, source, created_at
       FROM decisions WHERE requirement_id = ? ORDER BY id`,
    )
    .all(requirementId) as {
    id: number;
    title: string;
    decision: string;
    reason: string;
    authority: string;
    source: string | null;
    created_at: string;
  }[];
}

export function answerQuestion(questionId: number, answer: string) {
  const row = db.prepare("SELECT id, status FROM questions WHERE id = ?").get(questionId) as
    | { id: number; status: string }
    | undefined;
  if (!row) throw new ApiError(404, "问题不存在");
  db.prepare("UPDATE questions SET answer = ?, status = ?, answered_at = datetime('now') WHERE id = ?").run(
    answer.trim(),
    "answered",
    questionId,
  );
}

export function setDecisionMode(requirementId: number, mode: string) {
  if (!(mode in DECISION_MODES)) throw new ApiError(400, "未知的决策强度");
  db.prepare("UPDATE requirements SET decision_mode = ? WHERE id = ?").run(mode, requirementId);
}
