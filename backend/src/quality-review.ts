import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { requirementDir } from "./artifacts.ts";
import { db } from "./db.ts";
import { defaultExecutor, executorMissing, reviewerExecutor } from "./executor.ts";
import { ApiError } from "./runtime.ts";

export type ReviewStage = "recon" | "clarify" | "spec" | "plan";

export const STAGE_LABEL: Record<ReviewStage, string> = {
  recon: "摸底",
  clarify: "澄清",
  spec: "规格",
  plan: "方案",
};

const MAX_ROUNDS = 6;

export type QualityReview = {
  id: number;
  stage: string;
  round: number;
  verdict: string;
  summary: string;
  issues: string[];
  reviewer: string;
  reviewerModel: string;
  createdAt: string;
};

function listByStage(requirementId: number, stage: ReviewStage) {
  const rows = db
    .prepare(
      `SELECT id, stage, round, verdict, summary, issues, reviewer, reviewer_model AS reviewerModel,
              created_at AS createdAt
       FROM quality_reviews WHERE requirement_id = ? AND stage = ? ORDER BY round`,
    )
    .all(requirementId, stage) as (Omit<QualityReview, "issues"> & { issues: string })[];
  return rows.map((row) => ({
    ...row,
    issues: safeIssues(row.issues),
  }));
}

function safeIssues(value: string): string[] {
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((item) => String(item)) : [];
  } catch {
    return [];
  }
}

export function qualityReviews(requirementId: number): QualityReview[] {
  const rows = db
    .prepare(
      `SELECT id, stage, round, verdict, summary, issues, reviewer, reviewer_model AS reviewerModel,
              created_at AS createdAt
       FROM quality_reviews WHERE requirement_id = ? ORDER BY id`,
    )
    .all(requirementId) as (Omit<QualityReview, "issues"> & { issues: string })[];
  return rows.map((row) => ({ ...row, issues: safeIssues(row.issues) }));
}

/** 某阶段最新一轮评审通过就返回它。 */
export function latestPass(requirementId: number, stage: ReviewStage): QualityReview | null {
  const list = listByStage(requirementId, stage);
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].verdict === "pass") return list[i];
  }
  return null;
}

export function clearReviews(requirementId: number, stages?: ReviewStage[]) {
  if (stages && stages.length > 0) {
    const placeholders = stages.map(() => "?").join(",");
    db.prepare(`DELETE FROM quality_reviews WHERE requirement_id = ? AND stage IN (${placeholders})`).run(
      requirementId,
      ...stages,
    );
    return;
  }
  db.prepare("DELETE FROM quality_reviews WHERE requirement_id = ?").run(requirementId);
}

function nextRound(requirementId: number, stage: ReviewStage): number {
  const row = db
    .prepare("SELECT COALESCE(MAX(round), 0) AS maxRound FROM quality_reviews WHERE requirement_id = ? AND stage = ?")
    .get(requirementId, stage) as { maxRound: number };
  return row.maxRound + 1;
}

function saveReview(input: {
  requirementId: number;
  stage: ReviewStage;
  round: number;
  passed: boolean;
  summary: string;
  issues: string[];
  reviewer: string;
  reviewerModel: string;
}) {
  db.prepare(
    `INSERT INTO quality_reviews (requirement_id, stage, round, verdict, summary, issues, reviewer, reviewer_model)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    input.requirementId,
    input.stage,
    input.round,
    input.passed ? "pass" : "fail",
    input.summary,
    JSON.stringify(input.issues),
    input.reviewer,
    input.reviewerModel,
  );
}

/** 每轮评审在 .local/<id>/reviews/ 留痕。 */
function trace(projectPath: string, requirementId: number, stage: ReviewStage, round: number, name: string, text: string) {
  try {
    const dir = join(requirementDir(projectPath, requirementId), "reviews");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${stage}-r${round}-${name}.md`), text, "utf8");
  } catch {
    // 留痕失败不影响主流程
  }
}

type ReviewVerdict = { passed: boolean; summary: string; issues: string[] };

/** 严格解析评审输出：容忍代码块和前后废话。 */
export function parseVerdict(text: string): ReviewVerdict | null {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const candidate = (fenced ? fenced[1] : text).trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as {
      passed?: unknown;
      summary?: unknown;
      issues?: unknown;
    };
    if (typeof parsed.passed !== "boolean") return null;
    const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
    const issues = Array.isArray(parsed.issues) ? parsed.issues.map((item) => String(item).trim()).filter(Boolean) : [];
    // passed=false 时 issues 至少一条
    if (!parsed.passed && issues.length === 0) {
      issues.push(summary || "评审未通过，但没给出具体问题");
    }
    return { passed: parsed.passed, summary, issues };
  } catch {
    return null;
  }
}

/** 评审标准提示词，按阶段不同。 */
function reviewCriteria(stage: ReviewStage): string {
  if (stage === "recon") {
    return [
      "核对代码、原始需求和业务方补充是否支持草稿里的关键业务事实，禁止编造。",
      "检查是否用 BA 业务语言，不能堆技术栈、框架、类名、函数路径或代码。",
      "检查结构是否完整：业务背景 / 目标 / 业务现状 / 这次要解决的问题与影响范围 / 业务规则与验收标准 / 待确认。",
      "检查业务方补充是否逐条落实。",
      "不确定的事必须写进待确认，不能当成事实。",
    ].join("\n");
  }
  if (stage === "clarify") {
    return [
      "检查每个 needs_user_input 是否真正必须业务方拍板、且答案会改变范围/行为/验收。",
      "不能把可从代码/PRD/规则确定的问题、研发技术选择抛给业务方。",
      "检查问题准确性、业务语言、options（2~4 个互斥业务选项，或开放填空用空数组，恰好一个推荐）。",
      "检查自决项是否有依据、是否重复提问、是否与业务方补充和已回答历史冲突。",
      "检查问题数量是否克制。",
    ].join("\n");
  }
  if (stage === "spec") {
    return [
      "五节必须都有：为什么做 / 这次改什么 / 业务规则 / 这次不改什么 / 怎么验收。",
      "与原始需求、摸底草稿、已澄清问答、已确定事项、业务方补充一致，不引入未确认的新决定。",
      "必须与已确定事项一致：不得矛盾、不得重复引入已确定事项之外的新决定、不得遗漏这些事项影响到的业务规则。",
      "不得出现类名、函数名、表结构、框架名。",
      "验收标准可测。业务方补充必须落实。",
    ].join("\n");
  }
  return [
    "三节必须都有：改动清单 / 实施步骤 / 本地验证。",
    "文件路径、函数名、表名必须真实。",
    "覆盖规格里的全部行为、规则、范围和验收。",
    "步骤可执行且唯一。本地验证能覆盖验收。",
    "影响业务结果的技术选择要用业务语言写清业务影响。业务方补充必须一致。",
    "必须与已确定事项一致，不得矛盾。",
  ].join("\n");
}

function reviewPrompt(input: {
  stage: ReviewStage;
  draft: string;
  requirement: string;
  supplements: string;
  answered: string;
  decisions?: string;
  extra?: string;
}): string {
  return [
    `你是独立评审员，负责评审这次需求的「${STAGE_LABEL[input.stage]}」产物。`,
    "你没有参与生成，只做只读核对，不要修改任何文件。",
    "",
    "## 原始需求",
    input.requirement.trim() || "（无）",
    "",
    "## 业务方补充（最新优先）",
    input.supplements.trim() || "（无）",
    "",
    "## 已回答的澄清问答（作为已确定事实）",
    input.answered.trim() || "（无）",
    "",
    input.decisions?.trim() ? `## 已确定事项（必须一致，不得矛盾或重复引入新决定）\n${input.decisions.trim()}\n` : "",
    input.extra ? `## 额外上下文\n${input.extra}\n` : "",
    "## 评审标准",
    reviewCriteria(input.stage),
    "",
    "## 待评审产物",
    "```markdown",
    input.draft.trim(),
    "```",
    "",
    "## 输出格式",
    '只输出一个 JSON 对象，不要解释、不要代码块标记：{"passed":true,"summary":"一句话结论","issues":["具体问题"]}',
    "passed 为 false 时 issues 至少要有一条，每条写清哪里不对、怎么改。",
  ]
    .filter(Boolean)
    .join("\n");
}

function revisePrompt(input: {
  stage: ReviewStage;
  draft: string;
  issues: string[];
  decisions?: string;
  extra?: string;
}): string {
  return [
    `你之前生成的「${STAGE_LABEL[input.stage]}」产物没有通过独立评审。`,
    "请根据下面的评审意见修改，只输出修改后的完整产物，不要解释。",
    "",
    "## 评审意见",
    ...input.issues.map((item) => `- ${item}`),
    "",
    input.decisions?.trim() ? `## 已确定事项（修改时必须遵守，不得矛盾）\n${input.decisions.trim()}\n` : "",
    input.extra ? `## 额外要求\n${input.extra}\n` : "",
    "## 当前产物",
    "```markdown",
    input.draft.trim(),
    "```",
  ]
    .filter(Boolean)
    .join("\n");
}

/** 把 decisions 拼成评审和修改用的文本。 */
export function decisionsText(requirementId: number): string {
  const rows = db
    .prepare(
      "SELECT title, decision, reason, authority, source FROM decisions WHERE requirement_id = ? ORDER BY id",
    )
    .all(requirementId) as {
    title: string;
    decision: string;
    reason: string;
    authority: string;
    source: string | null;
  }[];
  if (rows.length === 0) return "";
  return rows
    .map((row, index) => {
      const source = row.source ? `（出处：${row.source}）` : "";
      return `${index + 1}. ${row.title}：${row.decision}\n   依据：${row.reason}｜归属：${row.authority}${source}`;
    })
    .join("\n");
}

export type ReviewLoopResult = {
  text: string;
  rounds: number;
  review: QualityReview;
};

/**
 * 生成 → 评审 → 不通过就带着意见改 → 再评审，直到通过。
 * 超过 MAX_ROUNDS 抛 502，错误里带最后一轮 summary。
 */
export async function runWithReview(input: {
  requirementId: number;
  projectPath: string;
  stage: ReviewStage;
  workspace: string;
  mode: "plan" | "ask" | "write";
  timeoutMs: number;
  requirement: string;
  supplements: string;
  answered: string;
  /** 已确定事项（decisions），规格/方案评审要能看到。 */
  decisions?: string;
  extra?: string;
  /** 格式校验：返回错误字符串表示不合格。 */
  validate?: (draft: string) => string | null;
  generate: (prompt: string) => Promise<string>;
}): Promise<ReviewLoopResult> {
  const main = defaultExecutor();
  const reviewer = reviewerExecutor();
  if (!main.command()) throw new ApiError(400, executorMissing(main.id));
  if (!reviewer.command()) {
    throw new ApiError(400, `没有找到评审执行器 ${reviewer.label}。请先安装或改选评审执行器。`);
  }

  const settings = (db.prepare("SELECT key, value FROM settings").all() as { key: string; value: string }[]).reduce(
    (acc, row) => {
      acc[row.key] = row.value;
      return acc;
    },
    {} as Record<string, string>,
  );
  const reviewerModel = settings.reviewerModel ?? "";

  let draft = await input.generate("initial");
  let lastSummary = "";
  let lastIssues: string[] = [];

  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    // 先做格式校验；不合格就记一条 format-check fail，直接进入修改步骤
    const formatError = input.validate ? input.validate(draft) : null;
    if (formatError) {
      lastSummary = `格式校验未通过：${formatError}`;
      lastIssues = [formatError];
      saveReview({
        requirementId: input.requirementId,
        stage: input.stage,
        round,
        passed: false,
        summary: lastSummary,
        issues: lastIssues,
        reviewer: "format-check",
        reviewerModel: "",
      });
      trace(input.projectPath, input.requirementId, input.stage, round, "format-fail", formatError);

      if (round === MAX_ROUNDS) break;
      const fixPrompt = revisePrompt({
        stage: input.stage,
        draft,
        issues: lastIssues,
        decisions: input.decisions,
        extra: input.extra,
      });
      trace(input.projectPath, input.requirementId, input.stage, round, "revise-input", fixPrompt);
      draft = await input.generate(fixPrompt);
      trace(input.projectPath, input.requirementId, input.stage, round, "revise-output", draft);
      continue;
    }

    const prompt = reviewPrompt({
      stage: input.stage,
      draft,
      requirement: input.requirement,
      supplements: input.supplements,
      answered: input.answered,
      decisions: input.decisions,
      extra: input.extra,
    });
    trace(input.projectPath, input.requirementId, input.stage, round, "input", prompt);

    let verdict: ReviewVerdict | null = null;
    for (let attempt = 1; attempt <= 2 && !verdict; attempt += 1) {
      const result = await reviewer.run({
        prompt,
        workspace: input.workspace,
        mode: "ask",
        timeoutMs: input.timeoutMs,
        model: reviewerModel,
      });
      if (!result.ok) {
        throw new ApiError(502, `评审执行失败：${result.error ?? "没有拿到输出"}`);
      }
      trace(input.projectPath, input.requirementId, input.stage, round, `output-${attempt}`, result.text);
      verdict = parseVerdict(result.text);
    }
    if (!verdict) {
      throw new ApiError(502, "评审输出不是合法 JSON，已重试一次仍未通过");
    }

    lastSummary = verdict.summary;
    lastIssues = verdict.issues;

    saveReview({
      requirementId: input.requirementId,
      stage: input.stage,
      round,
      passed: verdict.passed,
      summary: verdict.summary,
      issues: verdict.issues,
      reviewer: reviewer.id,
      reviewerModel,
    });

    if (verdict.passed) {
      const review = latestPass(input.requirementId, input.stage);
      return { text: draft, rounds: round, review: review as QualityReview };
    }

    if (round === MAX_ROUNDS) break;

    const revise = revisePrompt({
      stage: input.stage,
      draft,
      issues: verdict.issues,
      decisions: input.decisions,
      extra: input.extra,
    });
    trace(input.projectPath, input.requirementId, input.stage, round, "revise-input", revise);
    draft = await input.generate(revise);
    trace(input.projectPath, input.requirementId, input.stage, round, "revise-output", draft);
  }

  throw new ApiError(
    502,
    `「${STAGE_LABEL[input.stage]}」连续 ${MAX_ROUNDS} 轮评审未通过：${lastSummary}\n${
      lastIssues.length > 0 ? `最后的问题：\n${lastIssues.map((item) => `- ${item}`).join("\n")}` : ""
    }\n评审记录已保存，可以点「继续自动执行」重试。`,
  );
}
