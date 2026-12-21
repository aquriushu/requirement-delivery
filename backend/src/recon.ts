import { join } from "node:path";
import { requirementDir, writeStepFile, writeStepInput, writeStepOutput } from "./artifacts.ts";
import { mapRulesFor } from "./codebase-map.ts";
import { db } from "./db.ts";
import { defaultExecutor, executorMissing } from "./executor.ts";
import { requireBaselineForRequirement } from "./project-config.ts";
import { ApiError, storePath } from "./runtime.ts";

/** 摸底提示词。只读，不改代码，产出 PRD 草稿。 */
function reconPrompt(input: { title: string; goal: string; prd: string; mapRules: string }) {
  const parts = [
    "你是一个资深的需求分析师。现在要对这个项目做一次摸底，然后产出一份 PRD 草稿。",
    "",
    "## 需求",
    `标题：${input.title}`,
  ];
  if (input.prd.trim()) {
    parts.push("", "## 已有的 PRD", input.prd.trim());
  }
  if (input.goal.trim()) {
    parts.push("", "## 用户给的一句话目标", input.goal.trim());
  }
  if (input.mapRules) parts.push("", input.mapRules);
  parts.push(
    "",
    "## 你要做的",
    "1. 读这个项目的代码，弄清楚它现在做什么、结构怎么分、技术栈是什么。",
    "2. 判断用户的目标落在哪些模块上。",
    "3. 产出一份 PRD 草稿。",
    "",
    "## 输出格式",
    "只输出 PRD 正文，用 Markdown。不要写任何解释、前言、结语。按这个结构：",
    "",
    "### 背景",
    "这个项目现在是什么，用户为什么要改。",
    "",
    "### 目标",
    "这次要达成什么，一句话能说清。",
    "",
    "### 现状",
    "代码里现在是怎么做的，涉及哪些文件（写真实路径）。",
    "",
    "### 改动范围",
    "要改哪些地方。分「必须改」和「可能涉及」。",
    "",
    "### 验收标准",
    "编号列出，每条要能判断通过与否。",
    "",
    "### 待确认",
    "你读代码读不出来、需要用户回答的问题。没有就写「无」。",
    "",
    "## 硬性要求",
    "- 只读代码，不要修改任何文件。",
    "- 不要编造代码里没有的东西。读不到就写进「待确认」。",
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
      `SELECT r.id, r.title, r.prd, r.goal, r.status, p.path AS project_path, p.name AS project_name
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
        project_path: string;
        project_name: string;
      }
    | undefined;
  if (!row) throw new ApiError(404, "需求不存在");

  await requireBaselineForRequirement(requirementId);

  const executor = defaultExecutor();
  if (!executor.command()) {
    throw new ApiError(400, executorMissing(executor.id));
  }

  const prompt = reconPrompt({
    title: row.title,
    goal: row.goal ?? "",
    prd: row.prd ?? "",
    mapRules: mapRulesFor(storePath(row.project_path)),
  });
  const projectPath = storePath(row.project_path);
  writeStepInput(projectPath, requirementId, "recon", prompt);
  const outputFile = join(requirementDir(projectPath, requirementId), "recon-output.md");

  db.prepare("UPDATE requirements SET status = ?, recon_state = ? WHERE id = ?").run(
    "摸底",
    "running",
    requirementId,
  );

  const result = await executor.run({ prompt, workspace: projectPath, outputFile });
  writeStepOutput(projectPath, requirementId, "recon", result.text || result.error || "");

  if (!result.ok) {
    db.prepare("UPDATE requirements SET recon_state = ?, recon_error = ? WHERE id = ?").run(
      "failed",
      result.error ?? "执行失败",
      requirementId,
    );
    throw new ApiError(502, result.error ?? "摸底失败");
  }

  const draft = unwrap(result.text);
  writeStepFile(projectPath, requirementId, "prd-draft.md", draft);

  db.prepare(
    "UPDATE requirements SET status = ?, recon_state = ?, recon_draft = ?, recon_error = NULL WHERE id = ?",
  ).run("澄清", "done", draft, requirementId);

  return { draft };
}
