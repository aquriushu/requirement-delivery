import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { db } from "./db.ts";
import { ApiError, storePath } from "./runtime.ts";

export type WorkflowConfig = {
  remoteUrl: string;
  baselineBranch: string;
  verifyBranch: string;
  releasePath: string;
  featurePattern: string;
  mergeMode: string;
  /** 提交信息模板，支持 {author} {ticket} {type} {title} {id}。 */
  commitTemplate: string;
  commitAuthor: string;
  commitTypeFeature: string;
  commitTypeFix: string;
  commitTypeNoPrd: string;
  commitAllowedTypes: string;
  /** 每条验证命令的超时分钟数。 */
  verifyTimeoutMinutes: string;
  /** 开发/修复 AI 单次执行超时分钟数。 */
  agentTimeoutMinutes: string;
  compileCommand: string;
  unitTestCommand: string;
  integrationTestCommand: string;
  /** 旧版通用检查命令，分步命令都为空时在「编译」步骤兜底执行。 */
  verifyCommands: string;
  allowLocalStart: string;
  startCommand: string;
  deployPipeline: string;
};

export type ConfigField = {
  key: keyof WorkflowConfig;
  label: string;
  /** text 用输入框；branch 用分支输入框；merge 用单选。 */
  kind: "text" | "branch" | "merge";
  hint: string;
};

/** 分支名不合法时给用户的提示，前后端共用同一套判断。 */
export const BRANCH_HINT = "这里要填分支名，不是仓库地址。例如 test 或 master。";

/** 像仓库地址、含空白、或明显不是分支名的输入一律不合法。 */
export function isInvalidBranchName(value: string): boolean {
  const text = value.trim();
  if (!text) return false;
  if (/\s/.test(text)) return true;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(text)) return true;
  if (/^git@/i.test(text)) return true;
  if (/\.git$/i.test(text)) return true;
  if (text.includes("@") && text.includes(":")) return true;
  // 反斜杠不是分支名的一部分；斜杠是合法的（feature/xxx、release/1.0）
  if (text.includes("\\")) return true;
  return false;
}

export const CONFIG_FIELDS: ConfigField[] = [
  { key: "baselineBranch", label: "基线分支", kind: "branch", hint: "从哪条分支切 feature，建工作目录只用它" },
  { key: "verifyBranch", label: "验证分支", kind: "branch", hint: "feature 合入到哪条分支做验收" },
  { key: "mergeMode", label: "合并方式", kind: "merge", hint: "直接 merge，还是必须提 MR" },
  { key: "remoteUrl", label: "远程仓库地址", kind: "text", hint: "推送 feature 用的 origin" },
  { key: "releasePath", label: "发版路径", kind: "text", hint: "哪条分支合到哪条分支，要不要打 tag" },
  { key: "featurePattern", label: "feature 命名规则", kind: "text", hint: "默认 feature/<需求id>" },
  { key: "commitTemplate", label: "提交信息模板", kind: "text", hint: "占位符：{author} {ticket} {type} {title} {id}" },
  { key: "commitAuthor", label: "提交人姓名", kind: "text", hint: "默认取项目 git config user.name" },
  { key: "commitTypeFeature", label: "需求开发类型", kind: "text", hint: "需求开发用的 type，默认 feat" },
  { key: "commitTypeFix", label: "Bug 修复类型", kind: "text", hint: "Bug 修复用的 type，默认 fix" },
  { key: "commitTypeNoPrd", label: "无 PRD 小改动类型", kind: "text", hint: "无 PRD 小改动用的 type，默认 chore" },
  { key: "commitAllowedTypes", label: "允许的提交类型", kind: "text", hint: "逗号分隔，校验时限定 type" },
  { key: "verifyTimeoutMinutes", label: "验证命令超时（分钟）", kind: "text", hint: "每条推送前必跑命令最多跑多久，默认 60" },
  { key: "agentTimeoutMinutes", label: "开发 AI 超时（分钟）", kind: "text", hint: "开发和修复 AI 单次最多跑多久，默认 60" },
  { key: "compileCommand", label: "编译命令", kind: "text", hint: "编译步骤执行，留空跳过" },
  { key: "unitTestCommand", label: "单元测试命令", kind: "text", hint: "单元测试步骤执行，留空跳过" },
  { key: "integrationTestCommand", label: "集成测试命令", kind: "text", hint: "集成测试步骤执行，留空跳过" },
  { key: "verifyCommands", label: "推送前必跑命令（旧版兜底）", kind: "text", hint: "分步命令都为空时，在编译步骤执行" },
  { key: "allowLocalStart", label: "能否本地启动", kind: "text", hint: "填「能」或「不能」" },
  { key: "startCommand", label: "启动命令", kind: "text", hint: "端口用 {port} 占位" },
  { key: "deployPipeline", label: "部署 pipeline", kind: "text", hint: "自动部署用的 pipeline 名" },
];

/** 提交规则的默认值。没保存也没从 workflow.md 读到时用它，并标记来源为 default。 */
export const COMMIT_DEFAULTS: Record<string, string> = {
  commitTemplate: "[{author}] #{ticket} {type}: {title}",
  commitAuthor: "",
  commitTypeFeature: "feat",
  commitTypeFix: "fix",
  commitTypeNoPrd: "chore",
  commitAllowedTypes: "feat,fix,refactor,chore,docs,test,style",
  verifyTimeoutMinutes: "60",
  agentTimeoutMinutes: "60",
};

export const DEFAULT_CONFIG: WorkflowConfig = {
  remoteUrl: "",
  baselineBranch: "",
  verifyBranch: "",
  releasePath: "",
  featurePattern: "",
  mergeMode: "",
  commitTemplate: COMMIT_DEFAULTS.commitTemplate,
  commitAuthor: "",
  commitTypeFeature: COMMIT_DEFAULTS.commitTypeFeature,
  commitTypeFix: COMMIT_DEFAULTS.commitTypeFix,
  commitTypeNoPrd: COMMIT_DEFAULTS.commitTypeNoPrd,
  commitAllowedTypes: COMMIT_DEFAULTS.commitAllowedTypes,
  verifyTimeoutMinutes: COMMIT_DEFAULTS.verifyTimeoutMinutes,
  agentTimeoutMinutes: COMMIT_DEFAULTS.agentTimeoutMinutes,
  compileCommand: "",
  unitTestCommand: "",
  integrationTestCommand: "",
  verifyCommands: "",
  allowLocalStart: "",
  startCommand: "",
  deployPipeline: "",
};

const EMPTY: WorkflowConfig = {
  remoteUrl: "",
  baselineBranch: "",
  verifyBranch: "",
  releasePath: "",
  featurePattern: "",
  mergeMode: "",
  commitTemplate: "",
  commitAuthor: "",
  commitTypeFeature: "",
  commitTypeFix: "",
  commitTypeNoPrd: "",
  commitAllowedTypes: "",
  verifyTimeoutMinutes: "",
  agentTimeoutMinutes: "",
  compileCommand: "",
  unitTestCommand: "",
  integrationTestCommand: "",
  verifyCommands: "",
  allowLocalStart: "",
  startCommand: "",
  deployPipeline: "",
};

/** 每个字段在 workflow.md 里可能出现的名字，宽松匹配。 */
const ALIASES: Record<keyof WorkflowConfig, string[]> = {
  remoteUrl: ["远程仓库地址", "远程仓库", "仓库地址"],
  baselineBranch: ["基线分支", "基线"],
  verifyBranch: ["验证分支"],
  releasePath: ["发版路径", "发版"],
  featurePattern: ["feature 分支命名规则", "feature 命名规则", "feature 分支命名", "分支命名规则"],
  mergeMode: ["合并方式"],
  commitTemplate: ["提交信息模板", "提交模板", "提交信息格式", "提交格式"],
  commitAuthor: ["提交人姓名", "提交人", "提交作者"],
  commitTypeFeature: ["需求开发类型", "需求类型"],
  commitTypeFix: ["Bug 修复类型", "Bug 类型"],
  commitTypeNoPrd: ["无 PRD 小改动类型", "无PRD类型"],
  commitAllowedTypes: ["允许的提交类型", "提交类型白名单"],
  verifyTimeoutMinutes: ["验证命令超时", "验证超时分钟", "验证超时"],
  agentTimeoutMinutes: ["开发 AI 超时", "开发超时分钟", "开发超时"],
  compileCommand: ["编译命令", "编译"],
  unitTestCommand: ["单元测试命令", "单元测试"],
  integrationTestCommand: ["集成测试命令", "集成测试"],
  verifyCommands: ["推送前本地必须跑通的命令", "推送前必跑命令", "本地必须跑通的命令"],
  allowLocalStart: ["能否在本地启动并验证功能", "能否在本地启动", "能否本地启动"],
  startCommand: ["启动命令"],
  deployPipeline: ["部署 pipeline", "部署pipeline", "pipeline"],
};

function sectionBody(text: string, titles: string[]): string {
  const parts = text.split(/\r?\n(?=#{1,6}\s)/);
  for (const part of parts) {
    const [head, ...rest] = part.split(/\r?\n/);
    const title = head.replace(/^#{1,6}\s*/, "").trim();
    if (titles.some((item) => title.includes(item))) return rest.join("\n");
  }
  return "";
}

function inlineValue(text: string, titles: string[]): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.replace(/^\s*[-*]\s*/, "").trim();
    for (const title of titles) {
      const match = new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[：:]\\s*(.+)$`).exec(trimmed);
      if (match) return match[1].replace(/^`|`$/g, "").trim();
    }
  }
  return "";
}

function listItems(body: string): string[] {
  return body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /^[-*]\s+/.test(line))
    .map((line) => line.replace(/^[-*]\s+/, "").replace(/^`|`$/g, "").trim())
    .filter((line) => line && line !== "无");
}

/** 读 docs/workflow.md，解析出能确定的配置。读不到就是空。 */
export function parseWorkflowFile(projectPath: string): WorkflowConfig {
  const file = join(projectPath, "docs", "workflow.md");
  if (!existsSync(file)) return { ...EMPTY };
  const text = readFileSync(file, "utf8");
  const parsed = { ...EMPTY };

  for (const field of CONFIG_FIELDS) {
    const aliases = ALIASES[field.key];
    const body = sectionBody(text, aliases);
    if (field.key === "verifyCommands") {
      const items = listItems(body);
      parsed.verifyCommands = items.length > 0 ? items.join("\n") : inlineValue(text, aliases);
      continue;
    }
    if (field.key === "allowLocalStart") {
      const first = body
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find((line) => line && !line.startsWith("-"));
      parsed.allowLocalStart = first === "能" ? "能" : first === "不能" ? "不能" : inlineValue(text, aliases);
      continue;
    }
    const inline = inlineValue(text, aliases);
    const firstLine = body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line && line !== "无");
    const fromBody = firstLine ? firstLine.replace(/^[-*]\s+/, "").replace(/^`|`$/g, "").trim() : "";
    parsed[field.key] = (inline || fromBody).replace(/^`|`$/g, "").trim();
  }
  return parsed;
}

function git(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", args, { cwd, windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

type ProjectRow = {
  id: number;
  name: string;
  path: string;
  baseline_branch: string | null;
  verify_branch: string | null;
  workflow_config: string | null;
};

function getProjectRow(id: number): ProjectRow {
  const row = db
    .prepare(
      "SELECT id, name, path, baseline_branch, verify_branch, workflow_config FROM projects WHERE id = ?",
    )
    .get(id) as ProjectRow | undefined;
  if (!row) throw new ApiError(404, "项目不存在");
  return row;
}

function savedConfig(row: ProjectRow): Partial<WorkflowConfig> {
  if (!row.workflow_config) return {};
  try {
    const parsed = JSON.parse(row.workflow_config) as Record<string, unknown>;
    const result: Partial<WorkflowConfig> = {};
    for (const field of CONFIG_FIELDS) {
      const value = parsed[field.key];
      if (typeof value === "string" && value.trim()) result[field.key] = value.trim();
    }
    return result;
  } catch {
    return {};
  }
}

export type ProjectConfigView = {
  id: number;
  name: string;
  path: string;
  isGit: boolean;
  branches: string[];
  config: WorkflowConfig;
  /** 每一项的实际来源，用于页面提示。 */
  sources: Record<string, "saved" | "workflow" | "default" | "missing">;
  missing: string[];
  /** 基线分支和验证分支都确认了才能开工。 */
  ready: boolean;
};

/** 提交规则的默认值来源：commitAuthor 缺省时取项目 git config user.name。 */
function commitDefaultFor(key: string, gitUserName: string): string {
  if (key === "commitAuthor") return gitUserName;
  return COMMIT_DEFAULTS[key] ?? "";
}

async function gitUserName(projectPath: string): Promise<string> {
  const result = await git(projectPath, ["config", "user.name"]);
  return result.code === 0 ? result.stdout.trim() : "";
}

export async function projectConfig(id: number): Promise<ProjectConfigView> {
  const row = getProjectRow(id);
  const projectPath = storePath(row.path);
  const parsed = parseWorkflowFile(projectPath);
  const saved = savedConfig(row);
  const fallbackAuthor = await gitUserName(projectPath);

  const config = { ...EMPTY };
  const sources: Record<string, "saved" | "workflow" | "default" | "missing"> = {};
  for (const field of CONFIG_FIELDS) {
    const fromDb = (saved[field.key] ?? "").trim();
    const fromFile = (parsed[field.key] ?? "").trim();
    const fallback = commitDefaultFor(field.key, fallbackAuthor);
    if (fromDb) {
      config[field.key] = fromDb;
      sources[field.key] = "saved";
    } else if (fromFile) {
      config[field.key] = fromFile;
      sources[field.key] = "workflow";
    } else if (fallback) {
      // 提交规则有项目级默认值，不算缺失
      config[field.key] = fallback;
      sources[field.key] = "default";
    } else {
      config[field.key] = "";
      sources[field.key] = "missing";
    }
  }
  if (row.baseline_branch?.trim() && sources.baselineBranch !== "saved") {
    config.baselineBranch = row.baseline_branch.trim();
    sources.baselineBranch = "saved";
  }
  if (row.verify_branch?.trim() && sources.verifyBranch !== "saved") {
    config.verifyBranch = row.verify_branch.trim();
    sources.verifyBranch = "saved";
  }

  // 历史存进去的仓库地址等非法值视为缺失，逼用户重新确认
  for (const key of ["baselineBranch", "verifyBranch"] as const) {
    if (config[key] && isInvalidBranchName(config[key])) {
      config[key] = "";
      sources[key] = "missing";
    }
  }

  const isGit = (await git(projectPath, ["rev-parse", "--is-inside-work-tree"])).stdout.trim() === "true";
  // 只读本地分支，远端分支可能上千条，会拖慢接口
  let branches: string[] = [];
  if (isGit) {
    const listed = await git(projectPath, ["for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    if (listed.code === 0) {
      branches = listed.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .sort((left, right) => left.localeCompare(right));
    }
  }

  const missing = CONFIG_FIELDS.filter((field) => !config[field.key]).map((field) => field.key);
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    isGit,
    branches,
    config,
    sources,
    missing,
    ready: Boolean(config.baselineBranch && config.verifyBranch),
  };
}

/** 按字段合并保存：没传的字段保持原值，传空字符串表示清掉该项。 */
export async function saveProjectConfig(id: number, input: Partial<WorkflowConfig>) {
  const row = getProjectRow(id);

  const baseline = input.baselineBranch;
  if (typeof baseline === "string" && isInvalidBranchName(baseline)) {
    throw new ApiError(400, `基线分支${BRANCH_HINT}`);
  }
  const verify = input.verifyBranch;
  if (typeof verify === "string" && isInvalidBranchName(verify)) {
    throw new ApiError(400, `验证分支${BRANCH_HINT}`);
  }

  // 先把现有配置读出来，再只覆盖本次传了的字段
  const current = savedConfig(row);
  const merged: Record<string, string> = {};
  for (const field of CONFIG_FIELDS) {
    const existing = (current[field.key] ?? "").trim();
    if (existing) merged[field.key] = existing;
  }
  for (const field of CONFIG_FIELDS) {
    const value = input[field.key];
    if (typeof value !== "string") continue;
    const text = value.trim();
    if (text) merged[field.key] = text;
    else delete merged[field.key];
  }

  const nextBaseline =
    typeof baseline === "string" ? baseline.trim() : (merged.baselineBranch ?? row.baseline_branch ?? "").trim();
  const nextVerify =
    typeof verify === "string" ? verify.trim() : (merged.verifyBranch ?? row.verify_branch ?? "").trim();

  db.prepare("UPDATE projects SET workflow_config = ?, baseline_branch = ?, verify_branch = ? WHERE id = ?").run(
    JSON.stringify(merged),
    nextBaseline || null,
    nextVerify || null,
    id,
  );
  return projectConfig(id);
}

/** 开发/推送/合入都要用的生效值。 */
export async function effectiveConfig(projectId: number): Promise<WorkflowConfig> {
  return (await projectConfig(projectId)).config;
}

/** 从配置读分钟数，非法或空值回退 60 分钟。 */
export function minutesFrom(config: WorkflowConfig, key: "verifyTimeoutMinutes" | "agentTimeoutMinutes"): number {
  const raw = (config[key] ?? "").trim();
  const value = Number(raw);
  if (!raw || !Number.isFinite(value) || value <= 0) return 60;
  return Math.floor(value);
}

/** 基线分支没确认前，不允许走任何一步。 */
export async function requireBaseline(projectId: number): Promise<WorkflowConfig> {
  const config = await effectiveConfig(projectId);
  if (!config.baselineBranch.trim()) {
    throw new ApiError(400, "请先在项目接入页确认基线分支");
  }
  if (!config.verifyBranch.trim()) {
    throw new ApiError(400, "请先在项目接入页确认验证分支");
  }
  return config;
}

/** 需求所属项目的基线没确认时，直接拦住。 */
export async function requireBaselineForRequirement(requirementId: number): Promise<WorkflowConfig> {
  const row = db
    .prepare("SELECT project_id FROM requirements WHERE id = ?")
    .get(requirementId) as { project_id: number } | undefined;
  if (!row) throw new ApiError(404, "需求不存在");
  return requireBaseline(row.project_id);
}
