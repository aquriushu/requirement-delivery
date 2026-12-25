import { join } from "node:path";
import { requirementDir, writeStepFile, writeStepInput, writeStepOutput } from "./artifacts.ts";
import { mapRulesFor } from "./codebase-map.ts";
import { db } from "./db.ts";
import { defaultExecutor, executorMissing } from "./executor.ts";
import { requireBaselineForRequirement, minutesFrom } from "./project-config.ts";
import { runWithReview, decisionsText } from "./quality-review.ts";
import { answeredHistory } from "./clarify.ts";
import { supplementsText } from "./supplements.ts";
import { ApiError, storePath } from "./runtime.ts";
import { latestDocument, unwrap } from "./spec.ts";

function projectPathOf(requirementId: number): string {
  const row = db
    .prepare(
      `SELECT p.path AS project_path
       FROM requirements r JOIN projects p ON p.id = r.project_id
       WHERE r.id = ?`,
    )
    .get(requirementId) as { project_path: string } | undefined;
  if (!row) throw new ApiError(404, "需求不存在");
  return storePath(row.project_path);
}

function planPrompt(spec: string, mapRules: string, supplements: string): string {
  const parts = [
    "你是一个资深的技术负责人。根据下面这一份需求规格，对照当前项目真实代码，写技术方案（plan）。",
    "",
    "只读与本次改动直接相关的代码文件，不要修改任何文件，也不要为了写方案把整个仓库无关目录都扫一遍。",
    "不要把规格再抄一遍。规格里的背景、改什么、不改什么、验收原文，方案里都不要重复。",
  ];
  if (mapRules) parts.push("", mapRules);
  if (supplements.trim()) {
    parts.push("", "## 业务方补充（最新优先，方案必须与之一致）", supplements.trim());
  }
  parts.push(
    "## 需求规格",
    spec.trim(),
    "",
    "## 必有章节",
    "下面三节都要有，按这个顺序。",
    "",
    "### 1. 改动清单",
    "精确到真实文件路径，说明每个文件改什么。",
    "如果涉及接口契约或表结构变化，在这里写清字段/接口定义；不涉及就不写。",
    "",
    "### 2. 实施步骤",
    "按顺序拆成可执行的小步，每步指明涉及的文件与具体做法。",
    "同一种做法只定一套，不要并列两套二选一的实现。",
    "",
    "### 3. 本地验证",
    "改完后跑什么命令、怎么测，对应覆盖规格里的验收项。",
    "",
    "## 按需章节",
    "没有内容就整节不要写，不要写「无」。",
    "",
    "### 4. 会影响业务结果的技术选择",
    "只有某个做法会改变用户看到的结果，或改变规格里的规则时才写。",
    "每条写清：选择了什么、为什么、错了业务上会怎样。",
    "",
    "## 硬性要求",
    "- 只读代码，不要修改任何文件。",
    "- 提到的文件路径、函数名、表名必须来自真实代码，不要编造。",
    "- 直接从「### 1. 改动清单」开始。不要写开场白、前言、结语。",
    "- 不要把方案缩成一两句摘要，也不要把规格换个说法再写一遍。",
    "- 只输出方案正文，用 Markdown。不要用代码块包裹整体。",
    "- 用中文。",
  );
  return parts.join("\n");
}

/** 三节必有才算方案。按需章节可以没有。不按字数卡篇幅。 */
function isPlan(content: string): boolean {
  const required = ["改动清单", "实施步骤", "本地验证"];
  return required.every((title) => content.includes(title));
}

export async function generatePlan(requirementId: number) {
  const spec = latestDocument(requirementId, "spec");
  if (!spec?.content.trim()) throw new ApiError(400, "还没有规格，不能写方案");

  const config = await requireBaselineForRequirement(requirementId);

  const executor = defaultExecutor();
  if (!executor.command()) {
    throw new ApiError(400, executorMissing(executor.id));
  }

  const projectPath = projectPathOf(requirementId);
  const agentTimeout = minutesFrom(config, "agentTimeoutMinutes") * 60 * 1000;
  const supplements = supplementsText(requirementId);
  const answered = answeredHistory(requirementId);
  const outputFile = join(requirementDir(projectPath, requirementId), "plan-output.md");
  const mapRules = mapRulesFor(projectPath);

  const buildPrompt = (mode: string) => {
    const base = planPrompt(spec.content, mapRules, supplements);
    if (mode === "initial") return base;
    return `${base}\n\n## 评审意见（请据此修改输出）\n${mode}`;
  };

  const loop = await runWithReview({
    requirementId,
    projectPath,
    stage: "plan",
    workspace: projectPath,
    mode: "plan",
    timeoutMs: agentTimeout,
    requirement: [spec.content].join("\n\n"),
    supplements,
    answered,
    decisions: decisionsText(requirementId),
    extra: "方案必须包含三节：改动清单 / 实施步骤 / 本地验证。",
    validate: (draft) => (isPlan(draft) ? null : "缺少必有章节（改动清单 / 实施步骤 / 本地验证）"),
    generate: async (mode) => {
      const prompt = buildPrompt(mode);
      if (mode === "initial") writeStepInput(projectPath, requirementId, "plan", prompt);
      const result = await executor.run({
        prompt,
        workspace: projectPath,
        mode: "plan",
        timeoutMs: agentTimeout,
        outputFile,
      });
      writeStepOutput(projectPath, requirementId, "plan", result.text || result.error || "");
      if (!result.ok) throw new ApiError(502, result.error ?? "生成方案失败");
      // 格式交给 validate 处理，不在这里抛 502
      return unwrap(result.text);
    },
  });

  const content = loop.text;
  if (!isPlan(content)) {
    throw new ApiError(502, "方案缺少必有章节，未保存");
  }
  const revision = savePlan(requirementId, content);
  db.prepare("UPDATE requirements SET status = ? WHERE id = ?").run("方案", requirementId);
  writeStepFile(projectPath, requirementId, "plan.md", content);
  return { content, revision };
}

function savePlan(requirementId: number, content: string): number {
  const row = db
    .prepare("SELECT COALESCE(MAX(revision), 0) AS maxRevision FROM documents WHERE requirement_id = ? AND kind = ?")
    .get(requirementId, "plan") as { maxRevision: number };
  const revision = row.maxRevision + 1;
  db.prepare("INSERT INTO documents (requirement_id, kind, content, revision) VALUES (?, ?, ?, ?)").run(
    requirementId,
    "plan",
    content,
    revision,
  );
  return revision;
}
