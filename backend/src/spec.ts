import { join } from "node:path";
import { requirementDir, writeStepFile, writeStepInput, writeStepOutput } from "./artifacts.ts";
import { db } from "./db.ts";
import { blankWorkspace, defaultExecutor, executorMissing } from "./executor.ts";
import { requireBaselineForRequirement, effectiveConfig, minutesFrom } from "./project-config.ts";
import { runWithReview, decisionsText } from "./quality-review.ts";
import { answeredHistory } from "./clarify.ts";
import { supplementsText } from "./supplements.ts";
import { ApiError, storePath } from "./runtime.ts";

type RequirementRow = {
  id: number;
  project_id: number;
  title: string;
  prd: string | null;
  goal: string | null;
  recon_draft: string | null;
  project_path: string;
  project_name: string;
};

function getRequirement(id: number): RequirementRow {
  const row = db
    .prepare(
      `SELECT r.id, r.project_id, r.title, r.prd, r.goal, r.recon_draft,
              p.path AS project_path, p.name AS project_name
       FROM requirements r JOIN projects p ON p.id = r.project_id
       WHERE r.id = ?`,
    )
    .get(id) as RequirementRow | undefined;
  if (!row) throw new ApiError(404, "需求不存在");
  return row;
}

function answeredQuestions(requirementId: number) {
  return db
    .prepare(
      `SELECT seq, title, question, answer FROM questions
       WHERE requirement_id = ? AND status = 'answered' AND answer IS NOT NULL
       ORDER BY seq`,
    )
    .all(requirementId) as { seq: number; title: string; question: string; answer: string }[];
}

function allDecisions(requirementId: number) {
  return db
    .prepare(
      `SELECT title, decision, reason, authority, source FROM decisions
       WHERE requirement_id = ? ORDER BY id`,
    )
    .all(requirementId) as {
    title: string;
    decision: string;
    reason: string;
    authority: string;
    source: string | null;
  }[];
}

function specPrompt(
  row: RequirementRow,
  questions: ReturnType<typeof answeredQuestions>,
  decisions: ReturnType<typeof allDecisions>,
  supplements: string,
) {
  const parts = [
    "你是一个资深的需求分析师。现在把已有的全部信息整合成一份需求规格说明书（spec）。",
    "",
    "## 需求标题",
    row.title,
  ];

  if (row.prd?.trim()) parts.push("", "## 业务方给的原始 PRD", row.prd.trim());
  if (row.goal?.trim()) parts.push("", "## 业务方给的一句话目标", row.goal.trim());
  if (row.recon_draft?.trim()) parts.push("", "## 摸底草稿（读代码得出）", row.recon_draft.trim());
  if (supplements.trim()) parts.push("", "## 业务方补充（最新优先，必须落实，冲突时以这里为准）", supplements.trim());

  if (questions.length > 0) {
    parts.push("", "## 已澄清的问答");
    for (const item of questions) {
      parts.push(`Q${item.seq}. ${item.question}`, `答：${item.answer}`, "");
    }
  }

  if (decisions.length > 0) {
    parts.push("", "## 已确定的事项");
    for (const item of decisions) {
      const source = item.source ? `（出处：${item.source}）` : "";
      parts.push(`- ${item.title}：${item.decision}${source}。理由：${item.reason}`);
    }
  }

  parts.push(
    "",
    "## 你要做的",
    "材料都在上面。不要读取文件，不要搜索代码，不要打开工作区。",
    "写一份需求规格说明书。只写这次要改的业务行为，不写技术实现。",
    "同一件事只写在一个章节里。短需求每项写一两句就够，不要为了凑篇幅把整页现状重讲一遍。",
    "",
    "## 必有章节",
    "下面五节都要有，按这个顺序。",
    "",
    "### 1. 为什么做",
    "只写目的，一两句。不要在这里写改前改后。",
    "",
    "### 2. 这次改什么",
    "只写和这次改动有关的行为。先写改前，再写改后。",
    "有多步操作或状态切换时，把关键步骤写在这一节。不要另开使用场景。",
    "",
    "### 3. 业务规则",
    "必须遵守的约束，包括异常、失败、空状态、重复操作。",
    "",
    "### 4. 这次不改什么",
    "这次明确不动的行为。",
    "",
    "### 5. 怎么验收",
    "编号列出。每条都要能判断通过与否，包含：前置条件、操作、期望结果。",
    "",
    "## 按需章节",
    "没有内容就整节不要写，不要写「无」。",
    "",
    "### 6. 参与者",
    "只有一种使用者时不要写。有多种角色或权限不同时才写，各自能做什么。",
    "",
    "### 7. 依赖与假设",
    "有外部依赖，或有尚未经业务方确认的前提时才写。",
    "未确认的前提必须写在这一节，写清假设内容、依据、错了会怎样。不要写进前面的正文。",
    "",
    "## 硬性要求",
    "- 不写技术实现。不要出现类名、函数名、表结构、框架名。",
    "- 不引入前面没出现过的新决定。信息不够就写进「依赖与假设」。",
    "- 材料里没有的界面细节不要补。",
    "- 验收必须可验证，不能写「体验良好」这种。",
    "- 不要把整份材料缩成开头的一两句，也不要为了变长重复同一件事。",
    "- 不要写开场白，直接从「### 1. 为什么做」开始。",
    "- 只输出 spec 正文，用 Markdown。不要写解释、前言、结语。不要用代码块包裹整体。",
    "- 用中文。",
  );

  return parts.join("\n");
}

/** 剥掉整体代码块包裹，以及模型在正文前加的开场白。 */
export function unwrap(text: string): string {
  let value = text.trim();
  const fenced = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/.exec(value);
  if (fenced) value = fenced[1].trim();

  // 模型常先写一句「我先看…再按…写规格」，紧接着就是第一个标题。
  // 只从开头剥到第一个标题，不要动正文中间的内容。
  const leading = /^([\s\S]*?)(?=#{1,3}\s)/.exec(value);
  if (leading && leading[1].trim() && !leading[1].includes("\n\n")) {
    value = value.slice(leading[1].length).trim();
  }
  return value;
}

export async function generateSpec(requirementId: number) {
  const row = getRequirement(requirementId);
  await requireBaselineForRequirement(requirementId);
  const executor = defaultExecutor();
  if (!executor.command()) {
    throw new ApiError(400, executorMissing(executor.id));
  }

  const questions = answeredQuestions(requirementId);
  const decisions = allDecisions(requirementId);
  const projectPath = storePath(row.project_path);
  const config = await effectiveConfig(row.project_id);
  const agentTimeout = minutesFrom(config, "agentTimeoutMinutes") * 60 * 1000;
  const supplements = supplementsText(requirementId);
  const answered = answeredHistory(requirementId);
  const outputFile = join(requirementDir(projectPath, requirementId), "spec-output.md");

  const buildPrompt = (mode: string) => {
    const base = specPrompt(row, questions, decisions, supplements);
    if (mode === "initial") return base;
    return `${base}\n\n## 评审意见（请据此修改输出）\n${mode}`;
  };

  const loop = await runWithReview({
    requirementId,
    projectPath,
    stage: "spec",
    workspace: blankWorkspace(),
    mode: "ask",
    timeoutMs: agentTimeout,
    requirement: [row.title, row.prd ?? "", row.goal ?? "", row.recon_draft ?? ""].filter(Boolean).join("\n\n"),
    supplements,
    answered,
    decisions: decisionsText(requirementId),
    extra: "规格必须包含五节：为什么做 / 这次改什么 / 业务规则 / 这次不改什么 / 怎么验收。",
    validate: (draft) => (isSpec(draft) ? null : "缺少必有章节（为什么做 / 这次改什么 / 业务规则 / 这次不改什么 / 怎么验收）"),
    generate: async (mode) => {
      const prompt = buildPrompt(mode);
      if (mode === "initial") writeStepInput(projectPath, requirementId, "spec", prompt);
      const result = await executor.run({
        prompt,
        workspace: blankWorkspace(),
        mode: "ask",
        timeoutMs: agentTimeout,
        outputFile,
      });
      writeStepOutput(projectPath, requirementId, "spec", result.text || result.error || "");
      if (!result.ok) throw new ApiError(502, result.error ?? "生成规格失败");
      // 格式交给 validate 处理，不在这里抛 502
      return unwrap(result.text);
    },
  });

  const content = loop.text;
  if (!isSpec(content)) {
    throw new ApiError(502, "规格缺少必有章节，未保存");
  }
  const revision = saveDocument(requirementId, "spec", content);
  db.prepare("UPDATE requirements SET status = ? WHERE id = ?").run("规格", requirementId);
  writeStepFile(projectPath, requirementId, "spec.md", content);
  return { content, revision };
}

/** 五节必有才算规格。按需章节可以没有。不按字数卡篇幅。 */
function isSpec(content: string): boolean {
  const required = ["为什么做", "这次改什么", "业务规则", "这次不改什么", "怎么验收"];
  return required.every((title) => content.includes(title));
}

function saveDocument(requirementId: number, kind: string, content: string): number {
  const row = db
    .prepare("SELECT COALESCE(MAX(revision), 0) AS maxRevision FROM documents WHERE requirement_id = ? AND kind = ?")
    .get(requirementId, kind) as { maxRevision: number };
  const revision = row.maxRevision + 1;
  db.prepare("INSERT INTO documents (requirement_id, kind, content, revision) VALUES (?, ?, ?, ?)").run(
    requirementId,
    kind,
    content,
    revision,
  );
  return revision;
}

export function latestDocument(requirementId: number, kind: string) {
  const row = db
    .prepare(
      `SELECT content, revision, created_at FROM documents
       WHERE requirement_id = ? AND kind = ?
       ORDER BY revision DESC LIMIT 1`,
    )
    .get(requirementId, kind) as { content: string; revision: number; created_at: string } | undefined;
  return row ?? null;
}

export function documentHistory(requirementId: number, kind: string) {
  return db
    .prepare(
      `SELECT revision, created_at, LENGTH(content) AS length FROM documents
       WHERE requirement_id = ? AND kind = ? ORDER BY revision DESC`,
    )
    .all(requirementId, kind) as { revision: number; created_at: string; length: number }[];
}
