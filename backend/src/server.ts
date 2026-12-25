import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import {
  addProject,
  addRequirement,
  board,
  deleteProject,
  listDirectories,
  requirementDetail,
} from "./board.ts";
import { pickFolder, warmWindowsPicker } from "./folder-picker.ts";
import { normalizeKind } from "./commit-message.ts";
import {
  clearAuto,
  continueAfterAnswers,
  continueAfterReopen,
  continueAfterReview,
  recoverStaleAutoRuns,
  startAuto,
} from "./auto.ts";
import { projectConfig, saveProjectConfig } from "./project-config.ts";
import { suggestCheckCommands } from "./check-suggestions.ts";
import { assertProject, listStepRuns, projectStepStats } from "./step-runs.ts";
import { executorStatus, updateExecutorSettings } from "./executor.ts";
import { addSupplement, listSupplements } from "./supplements.ts";
import { startRecon } from "./recon.ts";
import {
  DECISION_MODES,
  answerQuestion,
  decisions,
  questions,
  setDecisionMode,
  startClarify,
} from "./clarify.ts";
import { ApiError, roots } from "./runtime.ts";
import { generatePlan } from "./plan.ts";
import { listReviews, submitReview } from "./review.ts";
import { startDevelop } from "./develop.ts";
import { startVerify } from "./verify.ts";
import {
  addEvidence,
  archiveRequirement,
  completeRequirement,
  confirmDeploy,
  listEvidences,
  mergeToVerifyBranch,
  pushFeature,
  reopenToDevelop,
  deleteRequirement,
} from "./delivery.ts";
import { documentHistory, generateSpec, latestDocument } from "./spec.ts";
import { getUpdateStatus, startUpdate, trackRequirementTask } from "./update.ts";

const here = dirname(fileURLToPath(import.meta.url));
const staticRoot = process.env.STATIC_DIR || join(here, "..", "..", "frontend", "dist");
const port = Number(process.env.PORT || process.env.SERVER_PORT || 18480);

const app = Fastify({ logger: { level: process.env.LOG_LEVEL || "warn" } });

app.setErrorHandler((error, _request, reply) => {
  if (error instanceof ApiError) return reply.status(error.status).send({ message: error.message });
  if ((error as { statusCode?: number }).statusCode === 400) {
    return reply.status(400).send({ message: error.message });
  }
  app.log.error(error);
  return reply.status(500).send({ message: "服务器内部错误" });
});

app.get("/api/board", async () => board());

app.get("/api/runtime", async () => ({ mode: "local", roots: roots() }));

app.get("/api/update/status", async () => getUpdateStatus());

app.post("/api/update", async (_request, reply) => {
  const status = await startUpdate(port);
  return reply.status(202).send(status);
});

app.get("/api/fs", async (request) => {
  const { path } = request.query as { path?: string };
  return listDirectories(path);
});

app.post("/api/projects/pick", async () => ({ path: await pickFolder() }));

app.post("/api/projects", async (request, reply) => {
  const body = request.body as { name?: string; path?: string };
  if (!body?.name?.trim()) throw new ApiError(400, "请填写项目名称");
  if (!body?.path?.trim()) throw new ApiError(400, "请选择目录");
  const project = await addProject(body.name, body.path);
  return reply.status(200).send(project);
});

app.delete("/api/projects/:id", async (request) => {
  deleteProject(Number((request.params as { id: string }).id));
  return { ok: true };
});

app.get("/api/projects/:id/config", async (request) => {
  return projectConfig(Number((request.params as { id: string }).id));
});

app.get("/api/projects/:id/check-suggestions", async (request) => {
  return suggestCheckCommands(Number((request.params as { id: string }).id));
});

app.get("/api/projects/:id/step-stats", async (request) => {
  const id = Number((request.params as { id: string }).id);
  const query = request.query as { limit?: string };
  const limit = Math.max(1, Math.min(50, Number(query.limit) || 5));
  assertProject(id);
  return projectStepStats(id, limit);
});

app.put("/api/projects/:id/config", async (request) => {
  const id = Number((request.params as { id: string }).id);
  const body = (request.body as Partial<Record<string, string>> | undefined) ?? {};
  return saveProjectConfig(id, body as never);
});

app.post("/api/requirements", async (request) => {
  const body = request.body as {
    projectId?: number;
    title?: string;
    prd?: string;
    goal?: string;
    kind?: string;
    ticket?: string;
  };
  if (!body?.projectId) throw new ApiError(400, "请选择所属项目");
  if (!body?.title?.trim()) throw new ApiError(400, "请填写需求标题");
  const created = addRequirement(
    Number(body.projectId),
    body.title,
    body.prd ?? "",
    body.goal ?? "",
    normalizeKind(body.kind),
    body.ticket ?? "",
  );
  // 创建成功后自动开始执行
  startAuto(created.id);
  return created;
});

app.post("/api/requirements/:id/auto", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return startAuto(id);
});

app.delete("/api/requirements/:id", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return deleteRequirement(id);
});

app.get("/api/requirements/:id", async (request) => {
  return requirementDetail(Number((request.params as { id: string }).id));
});

app.get("/api/executors", async () => executorStatus());

app.post("/api/executors", async (request) => {
  const body = (request.body as
    | { id?: string; model?: string; reviewer?: string; reviewerModel?: string }
    | undefined) ?? {};
  try {
    updateExecutorSettings(body);
  } catch {
    throw new ApiError(400, "未知执行器");
  }
  return executorStatus();
});

app.get("/api/requirements/:id/supplements", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return { supplements: listSupplements(id) };
});

app.post("/api/requirements/:id/supplements", async (request) => {
  const id = Number((request.params as { id: string }).id);
  const body = (request.body as { content?: string; kind?: string; section?: string } | undefined) ?? {};
  addSupplement(id, body);
  // 保存后重置流程并自动重新摸底
  startAuto(id);
  return requirementDetail(id);
});

app.post("/api/requirements/:id/recon", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return trackRequirementTask(() => startRecon(id));
});

app.get("/api/decision-modes", async () =>
  Object.entries(DECISION_MODES).map(([id, item]) => ({ id, label: item.label, rule: item.rule })),
);

app.post("/api/requirements/:id/clarify", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return trackRequirementTask(() => startClarify(id));
});

app.get("/api/requirements/:id/questions", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return { questions: questions(id), decisions: decisions(id) };
});

app.post("/api/questions/:id/answer", async (request) => {
  const id = Number((request.params as { id: string }).id);
  const body = request.body as { answer?: string };
  if (!body?.answer?.trim()) throw new ApiError(400, "请填写回答");
  const requirementId = answerQuestion(id, body.answer);
  // 答完最后一题就自动继续生成规格/方案
  if (typeof requirementId === "number") continueAfterAnswers(requirementId);
  return { ok: true };
});

app.post("/api/questions/answers", async (request) => {
  const body = request.body as { answers?: { id?: number; answer?: string }[] };
  const list = Array.isArray(body?.answers) ? body.answers : [];
  if (list.length === 0) throw new ApiError(400, "没有要提交的回答");
  let requirementId: number | undefined;
  for (const item of list) {
    if (!item?.id || !item.answer?.trim()) continue;
    const rid = answerQuestion(Number(item.id), item.answer);
    if (typeof rid === "number") requirementId = rid;
  }
  if (requirementId !== undefined) continueAfterAnswers(requirementId);
  return { ok: true };
});

app.post("/api/requirements/:id/decision-mode", async (request) => {
  const id = Number((request.params as { id: string }).id);
  const body = request.body as { mode?: string };
  if (!body?.mode) throw new ApiError(400, "请选择决策强度");
  setDecisionMode(id, body.mode);
  return { ok: true };
});

app.post("/api/requirements/:id/spec", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return trackRequirementTask(() => generateSpec(id));
});

app.post("/api/requirements/:id/plan", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return trackRequirementTask(() => generatePlan(id));
});

app.get("/api/requirements/:id/reviews", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return { reviews: listReviews(id) };
});

app.post("/api/requirements/:id/review", async (request) => {
  const id = Number((request.params as { id: string }).id);
  const body = request.body as { result?: string; note?: string };
  if (!body?.result) throw new ApiError(400, "请选择通过、打回规格或打回方案");
  const result = submitReview(id, body.result, body.note ?? "");
  continueAfterReview(id);
  return result;
});

app.post("/api/requirements/:id/develop", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return trackRequirementTask(() => startDevelop(id));
});

app.post("/api/requirements/:id/verify", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return trackRequirementTask(() => startVerify(id));
});

app.post("/api/requirements/:id/push", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return trackRequirementTask(() => pushFeature(id));
});

app.post("/api/requirements/:id/merge", async (request) => {
  const id = Number((request.params as { id: string }).id);
  const body = (request.body as { targetBranch?: string } | undefined) ?? {};
  return trackRequirementTask(() => mergeToVerifyBranch(id, body.targetBranch));
});

app.post("/api/requirements/:id/deploy", async (request) => {
  const id = Number((request.params as { id: string }).id);
  const body = (request.body as { deployed?: boolean; note?: string } | undefined) ?? {};
  return confirmDeploy(id, body.deployed !== false, body.note ?? "");
});

app.get("/api/requirements/:id/evidences", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return { evidences: listEvidences(id) };
});

app.post("/api/requirements/:id/evidences", async (request) => {
  const id = Number((request.params as { id: string }).id);
  const body = (request.body as { title?: string; result?: string; detail?: string } | undefined) ?? {};
  return addEvidence(id, body.title ?? "", body.result ?? "pass", body.detail ?? "");
});

app.post("/api/requirements/:id/complete", async (request) => {
  const id = Number((request.params as { id: string }).id);
  return completeRequirement(id);
});

app.post("/api/requirements/:id/reopen", async (request) => {
  const id = Number((request.params as { id: string }).id);
  const body = (request.body as { note?: string } | undefined) ?? {};
  const result = reopenToDevelop(id, body.note ?? "");
  continueAfterReopen(id);
  return result;
});

app.post("/api/requirements/:id/archive", async (request) => {
  const id = Number((request.params as { id: string }).id);
  const result = await archiveRequirement(id);
  clearAuto(id);
  return result;
});

app.get("/api/requirements/:id/documents/:kind", async (request) => {
  const { id, kind } = request.params as { id: string; kind: string };
  const latest = latestDocument(Number(id), kind);
  return { document: latest, history: documentHistory(Number(id), kind) };
});

if (existsSync(staticRoot)) {
  await app.register(fastifyStatic, { root: staticRoot });
  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith("/api/")) return reply.status(404).send({ message: "接口不存在" });
    return reply.sendFile("index.html");
  });
}

await app.listen({ port, host: "0.0.0.0" });

// 服务重启后残留的自动执行状态改成 error，让用户点“继续”
recoverStaleAutoRuns();

// 后台预热 Windows 选目录程序，避免第一次点击才编译或冷启动
void warmWindowsPicker();
