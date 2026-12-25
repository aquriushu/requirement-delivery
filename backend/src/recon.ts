import { join } from "node:path";
import { requirementDir, writeStepFile, writeStepInput, writeStepOutput } from "./artifacts.ts";
import { mapRulesFor } from "./codebase-map.ts";
import { db } from "./db.ts";
import { defaultExecutor, executorMissing } from "./executor.ts";
import { requireBaselineForRequirement, effectiveConfig, minutesFrom } from "./project-config.ts";
import { runWithReview } from "./quality-review.ts";
import { answeredHistory } from "./clarify.ts";
import { supplementsText } from "./supplements.ts";
import { ApiError, storePath } from "./runtime.ts";

/** 摸底提示词：面向 BA，只讲业务，不讲技术。 */
function reconPrompt(input: {
  title: string;
  goal: string;
  prd: string;
  supplements: string;
  previousDraft: string;
  mapRules: string;
}) {
  const parts = [
    "你是业务分析师，正在为不懂技术的业务方（BA）做需求摸底。",
    "你要读这个项目的代码，确认业务事实，然后写一份业务语言的 PRD 草稿。",
    "",
    "## 需求",
    `标题：${input.title}`,
  ];
  if (input.prd.trim()) parts.push("", "## 原始 PRD", input.prd.trim());
  if (input.goal.trim()) parts.push("", "## 原始一句话目标", input.goal.trim());

  if (input.supplements.trim()) {
    parts.push(
      "",
      "## 业务方补充（最新优先，冲突时以这里为准）",
      input.supplements.trim(),
      "",
      "注意：补充是业务方后补的上游事实/纠正/验收要求，不是 PRD，不要覆盖原始目标。",
    );
  }

  if (input.previousDraft.trim()) {
    parts.push(
      "",
      "## 上一版摸底草稿（作为修订底稿，不是原始事实）",
      input.previousDraft.trim(),
      "",
      "以上一版草稿为底稿，保留仍然正确的内容；按业务方补充修订或增补；与补充冲突时以补充为准。",
    );
  }

  if (input.mapRules) parts.push("", input.mapRules);

  parts.push(
    "",
    "## 输出要求",
    "只输出 PRD 草稿正文，用 Markdown，不要任何解释、前言、结语。结构固定如下：",
    "",
    "## 业务背景",
    "这个业务现在是怎么运转的，为什么要改。用业务语言。",
    "",
    "## 目标",
    "这次业务上要达成什么，一句话说清。",
    "",
    "## 业务现状",
    "现在业务上怎么处理这件事，谁在做什么，有什么限制。",
    "",
    "## 这次要解决的问题与影响范围",
    "要解决什么问题，影响哪些业务场景和角色。",
    "",
    "## 业务规则与验收标准",
    "编号列出业务规则和可判断的验收标准。",
    "",
    "## 待确认",
    "读代码确认不了的业务口径，写在这里。没有就写「无」。",
    "",
    "## 硬性要求",
    "- 只读代码，不要修改任何文件。",
    "- 全部用业务语言。禁止罗列技术栈、框架、类名、函数名、表结构、代码片段、文件路径清单。",
    "- 必要的页面名或系统名最多提 1~2 个。",
    "- 不要编造。代码里确认不了的写进「待确认」。",
    "- 用中文。",
  );
  return parts.join("\n");
}

/** 从 agent 输出里剥掉代码块包裹。 */
function unwrap(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:markdown|md)?\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  return match ? match[1].trim() : trimmed;
}

export async function startRecon(requirementId: number) {
  const row = db
    .prepare(
      `SELECT r.id, r.title, r.prd, r.goal, r.status, r.recon_draft, r.recon_state,
              p.path AS project_path, p.name AS project_name, r.project_id
       FROM requirements r JOIN projects p ON p.id = r.project_id
       WHERE r.id = ?`,
    )
    .get(requirementId) as
    | {
        id: number;
        title: string;
        prd: string | null;
        goal: string | null;
        status: string;
        recon_draft: string | null;
        recon_state: string | null;
        project_path: string;
        project_name: string;
        project_id: number;
      }
    | undefined;
  if (!row) throw new ApiError(404, "需求不存在");

  await requireBaselineForRequirement(requirementId);

  const executor = defaultExecutor();
  if (!executor.command()) {
    throw new ApiError(400, executorMissing(executor.id));
  }

  const projectPath = storePath(row.project_path);
  const config = await effectiveConfig(row.project_id);
  const agentTimeout = minutesFrom(config, "agentTimeoutMinutes") * 60 * 1000;
  const supplements = supplementsText(requirementId);
  const previousDraft = row.recon_draft ?? "";

  const buildPrompt = (mode: string) => {
    const base = reconPrompt({
      title: row.title,
      goal: row.goal ?? "",
      prd: row.prd ?? "",
      supplements,
      previousDraft,
      mapRules: mapRulesFor(projectPath),
    });
    if (mode === "initial") return base;
    // 修改稿：把评审意见拼在最后
    return `${base}\n\n## 评审意见（请据此修改）\n${mode}`;
  };

  db.prepare("UPDATE requirements SET status = ?, recon_state = ? WHERE id = ?").run(
    "摸底",
    "running",
    requirementId,
  );

  const outputFile = join(requirementDir(projectPath, requirementId), "recon-output.md");

  try {
    const loop = await runWithReview({
      requirementId,
      projectPath,
      stage: "recon",
      workspace: projectPath,
      mode: "plan",
      timeoutMs: agentTimeout,
      requirement: [row.title, row.prd ?? "", row.goal ?? ""].filter(Boolean).join("\n\n"),
      supplements,
      answered: answeredHistory(requirementId),
      extra: previousDraft ? `## 上一版草稿（修订底稿）\n${previousDraft}` : undefined,
      generate: async (mode) => {
        const prompt = buildPrompt(mode);
        if (mode === "initial") writeStepInput(projectPath, requirementId, "recon", prompt);
        const result = await executor.run({ prompt, workspace: projectPath, timeoutMs: agentTimeout, outputFile });
        writeStepOutput(projectPath, requirementId, "recon", result.text || result.error || "");
        if (!result.ok) throw new ApiError(502, result.error ?? "摸底失败");
        return unwrap(result.text);
      },
    });

    const draft = loop.text;
    writeStepFile(projectPath, requirementId, "prd-draft.md", draft);

    db.prepare(
      "UPDATE requirements SET status = ?, recon_state = ?, recon_draft = ?, recon_error = NULL WHERE id = ?",
    ).run("澄清", "done", draft, requirementId);

    return { draft, rounds: loop.rounds };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    db.prepare("UPDATE requirements SET recon_state = ?, recon_error = ? WHERE id = ?").run(
      "failed",
      message,
      requirementId,
    );
    throw error;
  }
}
