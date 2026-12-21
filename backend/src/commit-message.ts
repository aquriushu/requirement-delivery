import { execFile } from "node:child_process";
import { hostname, userInfo } from "node:os";
import type { WorkflowConfig } from "./project-config.ts";

export type RequirementKind = "feature" | "bugfix" | "no_prd";

export const KINDS: RequirementKind[] = ["feature", "bugfix", "no_prd"];

export function normalizeKind(value: unknown): RequirementKind {
  return value === "bugfix" || value === "no_prd" ? value : "feature";
}

/** 单行化：去掉换行和多余空白。 */
function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** 提交人：项目配置 > 系统用户名 > N/A。 */
export function resolveAuthor(config: WorkflowConfig): string {
  const configured = (config.commitAuthor ?? "").trim();
  if (configured) return configured;
  try {
    const info = userInfo();
    if (info?.username) return info.username;
  } catch {
    // 取不到就用主机名
  }
  try {
    return hostname() || "N/A";
  } catch {
    return "N/A";
  }
}

/** 按需求类型映射提交 type。 */
export function typeForKind(kind: RequirementKind, config: WorkflowConfig): string {
  if (kind === "bugfix") return (config.commitTypeFix ?? "").trim() || "fix";
  if (kind === "no_prd") return (config.commitTypeNoPrd ?? "").trim() || "chore";
  return (config.commitTypeFeature ?? "").trim() || "feat";
}

export function allowedTypes(config: WorkflowConfig): string[] {
  const raw = (config.commitAllowedTypes ?? "").trim() || "feat,fix,refactor,chore,docs,test,style";
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

export type RenderInput = {
  config: WorkflowConfig;
  kind: RequirementKind;
  ticket?: string | null;
  title: string;
  id?: number | string;
  /** 覆盖 type，例如代码地图用 docs。 */
  typeOverride?: string;
};

/** 生成提交主题。 */
export function renderCommitMessage(input: RenderInput): string {
  const template = (input.config.commitTemplate ?? "").trim() || "[{author}] #{ticket} {type}: {title}";
  const ticket = (input.ticket ?? "").trim() || "N/A";
  const type = (input.typeOverride ?? typeForKind(input.kind, input.config)).trim() || "feat";
  const values: Record<string, string> = {
    author: oneLine(resolveAuthor(input.config)),
    ticket: oneLine(ticket),
    type: oneLine(type),
    title: oneLine(input.title),
    id: input.id === undefined ? "" : String(input.id),
  };
  return oneLine(
    template.replace(/\{(author|ticket|type|title|id)\}/g, (_match, key: string) => values[key] ?? ""),
  );
}

const SKIP_PREFIX = /^(Merge |Revert |fixup! |squash! )/i;

/** 模板转正则：占位符是变量，{type} 限定在白名单里。 */
function templateToRegExp(template: string, allowed: string[]): RegExp {
  const source = template
    .replace(/\{(author|ticket|title|id)\}/g, "\u0000VAR\u0000")
    .replace(/\{type\}/g, "\u0000TYPE\u0000");
  const escaped = source
    .split(/(\u0000VAR\u0000|\u0000TYPE\u0000)/)
    .map((part) => {
      if (part === "\u0000VAR\u0000") return ".+?";
      if (part === "\u0000TYPE\u0000") {
        const list = allowed.length > 0 ? allowed : ["feat", "fix", "chore"];
        return `(?:${list.map((item) => item.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`;
      }
      return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("");
  return new RegExp(`^${escaped}$`);
}

export type ValidateResult = { ok: boolean; reason?: string };

/** 校验一条提交主题是否符合项目规则。 */
export function validateCommitSubject(subject: string, config: WorkflowConfig): ValidateResult {
  const text = subject.trim();
  if (!text) return { ok: true };
  if (SKIP_PREFIX.test(text)) return { ok: true };

  const template = (config.commitTemplate ?? "").trim() || "[{author}] #{ticket} {type}: {title}";
  const allowed = allowedTypes(config);
  if (!templateToRegExp(template, allowed).test(text)) {
    return { ok: false, reason: "不符合提交信息规则" };
  }
  // 模板里没有 {type} 时，额外检查是否以白名单外的 type 开头
  if (!template.includes("{type}")) {
    const head = /^\[?[^\]]*\]?\s*#\S+\s+([A-Za-z]+):/.exec(text);
    if (head && !allowed.includes(head[1])) return { ok: false, reason: "提交类型不在允许列表" };
  }
  return { ok: true };
}

export function describeRule(config: WorkflowConfig): { template: string; example: string } {
  const template = (config.commitTemplate ?? "").trim() || "[{author}] #{ticket} {type}: {title}";
  const example = renderCommitMessage({
    config,
    kind: "feature",
    ticket: "N/A",
    title: "一句话说明这次改动",
    id: "<需求id>",
  });
  return { template, example };
}

function git(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, windowsHide: true, maxBuffer: 20 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        resolve({ code: error ? 1 : 0, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

/** 取某个范围内的提交主题。取不到范围时校验 HEAD 一个提交。 */
export async function commitSubjects(cwd: string, range: string | null): Promise<string[]> {
  const args = range
    ? ["log", "--format=%s", range]
    : ["log", "-1", "--format=%s"];
  const result = await git(cwd, args);
  if (result.code !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

/** 找出不符合规则的主题，附带说明。 */
export function findViolations(subjects: string[], config: WorkflowConfig): string[] {
  return subjects.filter((subject) => !validateCommitSubject(subject, config).ok);
}
