import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { db } from "./db.ts";
import { qualityReviews } from "./quality-review.ts";
import { listStepRuns } from "./step-runs.ts";
import { listSupplements } from "./supplements.ts";
import { ApiError, parentPath, roots, storePath } from "./runtime.ts";

export const STEPS = [
  "立项",
  "摸底",
  "澄清",
  "规格",
  "方案",
  "检查",
  "开发",
  "编译",
  "单元测试",
  "集成测试",
  "本地启动验证",
  "推送",
  "等待合入",
  "部署",
  "真机验证",
  "完成",
];

type ProjectRow = { id: number; name: string; path: string };
type RequirementRow = {
  id: number;
  project_id: number;
  title: string;
  status: string;
  prd: string | null;
  goal: string | null;
  kind: string | null;
  ticket: string | null;
  auto_state: string | null;
  auto_step: string | null;
  auto_message: string | null;
  recon_state: string | null;
  recon_draft: string | null;
  recon_error: string | null;
  clarify_state: string | null;
  clarify_error: string | null;
  decision_mode: string | null;
  develop_error: string | null;
  verify_error: string | null;
  delivery_error: string | null;
};

export function board() {
  const projects = db.prepare("SELECT id, name, path FROM projects ORDER BY id").all() as ProjectRow[];
  const requirements = db
    .prepare("SELECT id, project_id, title, status FROM requirements ORDER BY id")
    .all() as RequirementRow[];

  const grouped = new Map<number, { id: number; title: string; status: string }[]>();
  for (const requirement of requirements) {
    const list = grouped.get(requirement.project_id) ?? [];
    list.push({ id: requirement.id, title: requirement.title, status: requirement.status });
    grouped.set(requirement.project_id, list);
  }

  return projects.map((project) => ({
    id: project.id,
    name: project.name,
    path: project.path,
    requirements: grouped.get(project.id) ?? [],
  }));
}

export async function addProject(name: string, pathText: string) {
  const stored = storePath(pathText);
  const info = await stat(stored).catch(() => null);
  if (!info?.isDirectory()) throw new ApiError(400, "目录不存在");

  const existing = db.prepare("SELECT id FROM projects WHERE path = ?").get(stored);
  if (existing) throw new ApiError(400, "这个目录已经登记过");

  const result = db
    .prepare("INSERT INTO projects (name, path) VALUES (?, ?)")
    .run(name.trim(), stored);
  return { id: Number(result.lastInsertRowid), name: name.trim(), path: stored };
}

export function deleteProject(id: number) {
  const existing = db.prepare("SELECT id FROM projects WHERE id = ?").get(id);
  if (!existing) throw new ApiError(404, "项目不存在");
  db.prepare("DELETE FROM requirements WHERE project_id = ?").run(id);
  db.prepare("DELETE FROM projects WHERE id = ?").run(id);
}

export function addRequirement(
  projectId: number,
  title: string,
  prd: string,
  goal: string,
  kind: string = "feature",
  ticket: string = "",
) {
  const project = db.prepare("SELECT id FROM projects WHERE id = ?").get(projectId);
  if (!project) throw new ApiError(404, "项目不存在");

  const prdText = (prd ?? "").trim();
  const goalText = (goal ?? "").trim();
  // 无 PRD 的小改动只要求标题；其余类型仍需 PRD 或目标之一
  if (kind !== "no_prd" && !prdText && !goalText) throw new ApiError(400, "请填写 PRD 或一句话目标");

  const ticketText = (ticket ?? "").trim();
  const result = db
    .prepare(
      "INSERT INTO requirements (project_id, title, status, prd, goal, kind, ticket) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      projectId,
      title.trim(),
      "立项",
      prdText || null,
      goalText || null,
      kind,
      ticketText || null,
    );
  return { id: Number(result.lastInsertRowid), title: title.trim(), status: "立项", kind, ticket: ticketText };
}

export function requirementDetail(id: number) {
  const row = db
    .prepare(
      `SELECT r.id, r.project_id, r.title, r.status, r.prd, r.goal, r.kind, r.ticket,
              r.recon_state, r.recon_draft, r.recon_error,
              r.clarify_state, r.clarify_error, r.decision_mode, r.develop_error, r.verify_error, r.delivery_error,
              r.auto_state, r.auto_step, r.auto_message,
              p.name AS project_name
       FROM requirements r JOIN projects p ON p.id = r.project_id
       WHERE r.id = ?`,
    )
    .get(id) as (RequirementRow & { project_name: string }) | undefined;
  if (!row) throw new ApiError(404, "需求不存在");

  return {
    id: row.id,
    projectId: row.project_id,
    projectName: row.project_name,
    title: row.title,
    status: row.status,
    prd: row.prd ?? "",
    goal: row.goal ?? "",
    kind: row.kind ?? "feature",
    ticket: row.ticket ?? "",
    autoState: row.auto_state ?? "",
    autoStep: row.auto_step ?? "",
    autoMessage: row.auto_message ?? "",
    stepRuns: listStepRuns(row.id),
    qualityReviews: qualityReviews(row.id),
    supplements: listSupplements(row.id),
    reconState: row.recon_state ?? "",
    reconDraft: row.recon_draft ?? "",
    reconError: row.recon_error ?? "",
    clarifyState: row.clarify_state ?? "",
    clarifyError: row.clarify_error ?? "",
    decisionMode: row.decision_mode ?? "balanced",
    developError: row.develop_error ?? "",
    verifyError: row.verify_error ?? "",
    deliveryError: row.delivery_error ?? "",
    steps: STEPS,
  };
}

export async function listDirectories(pathText: string | undefined) {
  if (!pathText?.trim()) return { path: "", parent: "", directories: roots() };

  const hostPath = storePath(pathText);
  const info = await stat(hostPath).catch(() => null);
  if (!info?.isDirectory()) throw new ApiError(400, "目录不存在");

  const entries = await readdir(hostPath, { withFileTypes: true });
  const directories = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right))
    .map((name) => join(hostPath, name));

  return { path: hostPath, parent: parentPath(hostPath), directories };
}
