import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative, sep } from "node:path";
import { defaultExecutor, executorMissing } from "./executor.ts";
import { ApiError } from "./runtime.ts";

/** 地图目录，相对业务项目根目录。 */
export const MAP_DIR = "docs/codebase-map";
const INDEX_FILE = "INDEX.md";
const META_FILE = "meta.json";
const TOPIC_DIRS = ["domain", "impl"] as const;

/**
 * 预算集中在这里读取，可被环境变量覆盖，不散落在各处。
 * token 估算：中文约 1 字 1 token，ASCII 约 4 字符 1 token。
 */
export type MapBudget = {
  index: { target: number; hard: number };
  topic: { target: number; hard: number };
  total: { hard: number };
};

function numberFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback;
}

export function mapBudget(): MapBudget {
  return {
    index: { target: numberFromEnv("MAP_BUDGET_INDEX", 1000), hard: numberFromEnv("MAP_BUDGET_INDEX_HARD", 1500) },
    topic: { target: numberFromEnv("MAP_BUDGET_TOPIC", 1500), hard: numberFromEnv("MAP_BUDGET_TOPIC_HARD", 2500) },
    total: { hard: numberFromEnv("MAP_BUDGET_TOTAL", 15000) },
  };
}

/** 中文按字计 1 token，其余按 4 字符 1 token。 */
export function estimateTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const isCjk =
      (code >= 0x3000 && code <= 0x303f) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0x9fff) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xff00 && code <= 0xffef);
    if (isCjk) cjk += 1;
    else other += 1;
  }
  return cjk + Math.ceil(other / 4);
}

function git(cwd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd, windowsHide: true, maxBuffer: 20 * 1024 * 1024, encoding: "utf8", env: { ...process.env, LC_ALL: "C", LANG: "C" } },
      (error, stdout, stderr) => {
        if (error && (error as NodeJS.ErrnoException).code === "ENOENT") {
          reject(new ApiError(400, "没有找到 git 命令"));
          return;
        }
        resolve({ code: error ? 1 : 0, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

async function gitOk(cwd: string, args: string[]): Promise<string> {
  const result = await git(cwd, args);
  if (result.code !== 0) {
    throw new ApiError(400, (result.stderr || result.stdout).trim() || `git ${args[0]} 失败`);
  }
  return result.stdout.trim();
}

function toPosix(value: string): string {
  return value.split(sep).join("/");
}

export type Anchor = { path: string; symbol: string };

export type TopicInfo = {
  id: string;
  file: string;
  title: string;
  sources: string[];
  anchors: Anchor[];
  content: string;
  tokens: number;
  hasOpen: boolean;
  openQuestions: string[];
};

function parseFrontmatter(text: string): { title: string; sources: string[]; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { title: "", sources: [], body: text };
  const header = match[1];
  let title = "";
  let sources: string[] = [];
  for (const line of header.split(/\r?\n/)) {
    const pair = /^([A-Za-z_]+)\s*:\s*(.*)$/.exec(line.trim());
    if (!pair) continue;
    const key = pair[1];
    const value = pair[2].trim();
    if (key === "title") title = value.replace(/^["']|["']$/g, "");
    if (key === "sources") {
      const array = /^\[(.*)\]$/.exec(value);
      if (array) {
        sources = array[1]
          .split(",")
          .map((item) => item.trim().replace(/^["']|["']$/g, ""))
          .filter(Boolean);
      } else if (value) {
        sources = [value.replace(/^["']|["']$/g, "")];
      }
    }
  }
  return { title, sources, body: text.slice(match[0].length) };
}

function parseAnchors(body: string): Anchor[] {
  const anchors: Anchor[] = [];
  for (const line of body.split(/\r?\n/)) {
    const match = /^\s*-\s+([^\s#`]+)#([^\s`]+)\s*$/.exec(line);
    if (match) anchors.push({ path: toPosix(match[1].trim()), symbol: match[2].trim() });
  }
  return anchors;
}

/** 取 `## 待确认` 小节内容；没有该小节返回空。 */
function openSection(body: string): string[] {
  const lines = body.split(/\r?\n/);
  const items: string[] = [];
  let inside = false;
  for (const line of lines) {
    const heading = /^##\s+(.*)$/.exec(line.trim());
    if (heading) {
      inside = heading[1].trim() === "待确认";
      continue;
    }
    if (inside) {
      const value = line.replace(/^\s*[-*]\s*/, "").trim();
      if (value && value !== "无") items.push(value);
    }
  }
  return items;
}

function readTopicFile(workspace: string, file: string): TopicInfo | null {
  const full = join(workspace, file);
  if (!existsSync(full)) return null;
  const text = readFileSync(full, "utf8");
  const { title, sources, body } = parseFrontmatter(text);
  const openQuestions = openSection(body);
  const id = file.replace(/^docs\/codebase-map\//, "").replace(/\.md$/, "");
  return {
    id,
    file,
    title: title || id,
    sources,
    anchors: parseAnchors(body),
    content: text,
    tokens: estimateTokens(text),
    hasOpen: openQuestions.length > 0,
    openQuestions,
  };
}

function listTopicFiles(workspace: string): string[] {
  const files: string[] = [];
  for (const dir of TOPIC_DIRS) {
    const full = join(workspace, MAP_DIR, dir);
    if (!existsSync(full)) continue;
    for (const name of readdirSync(full)) {
      if (name.endsWith(".md")) files.push(`${MAP_DIR}/${dir}/${name}`);
    }
  }
  return files.sort();
}

export function mapExists(workspace: string): boolean {
  return existsSync(join(workspace, MAP_DIR, INDEX_FILE));
}

export function readMapIndex(workspace: string): string {
  const file = join(workspace, MAP_DIR, INDEX_FILE);
  return existsSync(file) ? readFileSync(file, "utf8") : "";
}

function globToRegExp(pattern: string): RegExp {
  let out = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        out += ".*";
        i += 1;
        if (pattern[i + 1] === "/") i += 1;
      } else {
        out += "[^/]*";
      }
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

function matchSources(path: string, sources: string[]): boolean {
  return sources.some((pattern) => globToRegExp(pattern).test(path));
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 32);
}

type MetaTopic = {
  id: string;
  file: string;
  title: string;
  sources: string[];
  anchors: Anchor[];
  anchorHashes: Record<string, string>;
  contentHash: string;
  verifiedCommit: string;
};

type Meta = {
  schemaVersion: number;
  budgetTokens: MapBudget;
  indexTokens: number;
  totalTokens: number;
  topics: MetaTopic[];
  generatedAt: string;
};

function readMeta(workspace: string): Meta | null {
  const file = join(workspace, MAP_DIR, META_FILE);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Meta;
  } catch {
    return null;
  }
}

function writeMeta(workspace: string, meta: Meta) {
  const dir = join(workspace, MAP_DIR);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, META_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  renameSync(tmp, file);
}

async function blobHash(workspace: string, path: string): Promise<string> {
  const full = join(workspace, path);
  if (!existsSync(full)) return "";
  try {
    return await gitOk(workspace, ["hash-object", "--", path]);
  } catch {
    return "";
  }
}

function symbolExists(workspace: string, anchor: Anchor): boolean {
  const full = join(workspace, anchor.path);
  if (!existsSync(full)) return false;
  const text = readFileSync(full, "utf8");
  return text.includes(anchor.symbol);
}

export type ReconcileResult = {
  ok: boolean;
  errors: string[];
  meta: Meta | null;
};

/** 校验地图并把 meta.json 重算写入。AI 只改 Markdown，meta 永远由这里生成。 */
export async function reconcileMap(workspace: string): Promise<ReconcileResult> {
  const budget = mapBudget();
  const errors: string[] = [];

  if (!mapExists(workspace)) {
    return { ok: false, errors: [`缺少 ${MAP_DIR}/${INDEX_FILE}`], meta: null };
  }

  const indexText = readMapIndex(workspace);
  const indexTokens = estimateTokens(indexText);
  if (indexTokens > budget.index.hard) {
    errors.push(
      `INDEX.md 估算 ${indexTokens} tokens，超过硬上限 ${budget.index.hard}，请精简导航或拆分主题`,
    );
  }

  const files = listTopicFiles(workspace);
  if (files.length === 0) errors.push(`缺少主题文件，至少需要一个 ${MAP_DIR}/domain/*.md`);

  let verifiedCommit = "";
  try {
    verifiedCommit = await gitOk(workspace, ["rev-parse", "HEAD"]);
  } catch {
    errors.push("取不到当前 commit（项目还没有提交？）");
  }

  const topics: MetaTopic[] = [];
  let totalTokens = indexTokens;

  for (const file of files) {
    const topic = readTopicFile(workspace, file);
    if (!topic) continue;
    totalTokens += topic.tokens;

    if (topic.tokens > budget.topic.hard) {
      errors.push(
        `主题 ${file} 估算 ${topic.tokens} tokens，超过硬上限 ${budget.topic.hard}，请拆成更聚焦的主题，不要截断`,
      );
    }
    if (topic.sources.length === 0) errors.push(`主题 ${file} 的 frontmatter 缺少 sources`);
    if (topic.anchors.length === 0) errors.push(`主题 ${file} 没有锚点，至少列一个 path#symbol`);

    const anchorHashes: Record<string, string> = {};
    for (const anchor of topic.anchors) {
      if (!existsSync(join(workspace, anchor.path))) {
        errors.push(`主题 ${file} 的锚点路径不存在：${anchor.path}`);
        continue;
      }
      if (!symbolExists(workspace, anchor)) {
        errors.push(`主题 ${file} 的锚点符号找不到：${anchor.path}#${anchor.symbol}`);
        continue;
      }
      if (!(anchor.path in anchorHashes)) anchorHashes[anchor.path] = await blobHash(workspace, anchor.path);
    }

    topics.push({
      id: topic.id,
      file: topic.file,
      title: topic.title,
      sources: topic.sources,
      anchors: topic.anchors,
      anchorHashes,
      contentHash: sha256(topic.content),
      verifiedCommit,
    });
  }

  if (totalTokens > budget.total.hard) {
    errors.push(`地图估算 ${totalTokens} tokens，超过全项目上限 ${budget.total.hard}，请先删重复和低价值细节`);
  }

  if (errors.length > 0) return { ok: false, errors, meta: null };

  const meta: Meta = {
    schemaVersion: 1,
    budgetTokens: budget,
    indexTokens,
    totalTokens,
    topics,
    generatedAt: new Date().toISOString(),
  };
  writeMeta(workspace, meta);
  return { ok: true, errors: [], meta };
}

export type TopicStatus = {
  id: string;
  file: string;
  status: "ok" | "stale" | "invalid" | "has_open";
  reasons: string[];
  openQuestions: string[];
};

export type CheckResult = {
  hasMap: boolean;
  topics: TopicStatus[];
  uncovered: string[];
  errors: string[];
};

/** 零 AI 检查：只看代码内容和路径，不看提交信息。 */
export async function checkMap(workspace: string): Promise<CheckResult> {
  const errors: string[] = [];
  if (!mapExists(workspace)) {
    return { hasMap: false, topics: [], uncovered: [], errors: ["还没有代码地图"] };
  }
  const meta = readMeta(workspace);
  if (!meta) {
    return { hasMap: true, topics: [], uncovered: [], errors: [`${MAP_DIR}/${META_FILE} 缺失或损坏，需要重算`] };
  }

  let head = "";
  try {
    head = await gitOk(workspace, ["rev-parse", "HEAD"]);
  } catch {
    errors.push("取不到当前 commit");
  }

  const topics: TopicStatus[] = [];
  for (const item of meta.topics) {
    const reasons: string[] = [];
    const topic = readTopicFile(workspace, item.file);
    if (!topic) {
      topics.push({ id: item.id, file: item.file, status: "invalid", reasons: ["主题文件不存在"], openQuestions: [] });
      continue;
    }

    const invalidReasons: string[] = [];
    for (const anchor of topic.anchors) {
      if (!existsSync(join(workspace, anchor.path))) invalidReasons.push(`锚点路径已不存在：${anchor.path}`);
      else if (!symbolExists(workspace, anchor)) invalidReasons.push(`锚点符号已找不到：${anchor.path}#${anchor.symbol}`);
    }

    let changed = false;
    const ancestor = await git(workspace, ["merge-base", "--is-ancestor", item.verifiedCommit, "HEAD"]);
    if (head && item.verifiedCommit && ancestor.code === 0) {
      const diff = await git(workspace, [
        "diff",
        "--name-status",
        `${item.verifiedCommit}..HEAD`,
        "--",
        ...item.sources,
      ]);
      if (diff.code === 0 && diff.stdout.trim()) {
        changed = true;
        const files = diff.stdout
          .split(/\r?\n/)
          .map((line) => line.split(/\s+/).slice(1).join(" ").trim())
          .filter(Boolean);
        reasons.push(`sources 覆盖的文件有改动：${files.slice(0, 5).join(", ")}${files.length > 5 ? " 等" : ""}`);
      }
    } else {
      for (const [path, hash] of Object.entries(item.anchorHashes)) {
        const current = await blobHash(workspace, path);
        if (!current || current !== hash) {
          changed = true;
          reasons.push(`锚点文件内容变了（非祖先提交，用 blob 比对）：${path}`);
        }
      }
    }

    if (invalidReasons.length > 0) {
      topics.push({ id: item.id, file: item.file, status: "invalid", reasons: invalidReasons, openQuestions: topic.openQuestions });
      continue;
    }
    if (changed) {
      topics.push({ id: item.id, file: item.file, status: "stale", reasons, openQuestions: topic.openQuestions });
      continue;
    }
    if (topic.hasOpen) {
      topics.push({
        id: item.id,
        file: item.file,
        status: "has_open",
        reasons: [`还有 ${topic.openQuestions.length} 条待确认`],
        openQuestions: topic.openQuestions,
      });
      continue;
    }
    topics.push({ id: item.id, file: item.file, status: "ok", reasons: [], openQuestions: [] });
  }

  // 没被任何主题 sources 覆盖的改动路径，作为提示
  const uncovered: string[] = [];
  const changedFiles = new Set<string>();
  const oldest = meta.topics
    .map((item) => item.verifiedCommit)
    .filter(Boolean)
    .sort()[0];
  if (oldest) {
    const diff = await git(workspace, ["diff", "--name-only", `${oldest}..HEAD`]);
    if (diff.code === 0) {
      for (const line of diff.stdout.split(/\r?\n/)) {
        const value = line.trim();
        if (value) changedFiles.add(toPosix(value));
      }
    }
  }
  const status = await git(workspace, ["status", "--porcelain"]);
  if (status.code === 0) {
    for (const line of status.stdout.split(/\r?\n/)) {
      const value = line.slice(3).trim();
      if (value) changedFiles.add(toPosix(value));
    }
  }
  for (const file of changedFiles) {
    if (file.startsWith(`${MAP_DIR}/`)) continue;
    if (file.startsWith(".local/") || file.startsWith(".worktrees/")) continue;
    if (matchSources(file, meta.topics.flatMap((item) => item.sources))) continue;
    uncovered.push(file);
  }

  return { hasMap: true, topics, uncovered: uncovered.sort(), errors };
}

/** 只挑本次需求真正会用到的主题。 */
export function topicsNeedingWork(result: CheckResult): TopicStatus[] {
  return result.topics.filter((item) => item.status !== "ok");
}

function mapRulesText(): string {
  return [
    "## 代码地图读法",
    `这个项目有 ${MAP_DIR}/${INDEX_FILE}。先读它，再按本次需求最多读 1~2 个直接相关的主题。`,
    "不要一次读完整个地图，也不要因为地图存在就跳过必要的锚点源码。",
    "地图是导航和业务上下文，涉及具体代码仍要打开锚点确认。",
    "状态为 stale 的主题必须先刷新再用；含「待确认」的主题不能作为分析或决策依据。",
  ].join("\n");
}

/** 有地图才返回读法规则，没有地图保持原逻辑。 */
export function mapRulesFor(workspace: string): string {
  return mapExists(workspace) ? mapRulesText() : "";
}

export function mapFileList(workspace: string): { file: string; title: string; tokens: number; status: string }[] {
  const meta = readMeta(workspace);
  if (!meta) return [];
  return meta.topics.map((item) => {
    const topic = readTopicFile(workspace, item.file);
    return { file: item.file, title: item.title, tokens: topic?.tokens ?? 0, status: topic?.hasOpen ? "has_open" : "ok" };
  });
}

function budgetText(): string {
  const budget = mapBudget();
  return [
    `- INDEX.md：目标 ≤${budget.index.target} tokens，硬上限 ${budget.index.hard}。只放导航，细节放主题。`,
    `- 单个主题：目标 ≤${budget.topic.target} tokens，硬上限 ${budget.topic.hard}。超了就拆成更聚焦的主题，不要截断丢内容。`,
    `- 全项目合计：上限 ${budget.total.hard} tokens。超了先删重复和低价值细节。`,
    "- token 估算：中文约 1 字 1 token，ASCII 约 4 字符 1 token。",
  ].join("\n");
}

export function fullMapPrompt(input: { projectName: string }): string {
  return [
    "你是这个项目的资深架构师。请为它建立一份「给 AI 用的代码/业务地图」，写进仓库。",
    "",
    "## 目标",
    "让后续做需求的 AI 只读少量文件就能掌握业务规则和改动路径，避免每次通读全仓。",
    "地图同时包含业务和实现：不只是结构和位置，还要有业务概念、规则、流程、状态、边界，以及「这类需求怎么设计、改哪里、怎么验」。",
    "",
    "## 硬性约束",
    "- 只写知识，不贴代码正文（最多路径和符号名）。",
    "- 不写行号，不写密钥、账号、登录态，不写临时需求假设，不写猜测。",
    "- 代码是最终事实。读代码核实后再写，确认不了的不要写进正文。",
    "- 不确定的信息只放在主题末尾的 `## 待确认` 小节，每条只写：问题 + 涉及位置（path#symbol）+ 缺少的信息。",
    "",
    "## 要产出的文件",
    `1. ${MAP_DIR}/${INDEX_FILE}：项目一句话定位与核心业务目标；3~6 个顶层模块及路径/职责一句话；核心业务概念/流程索引；常见改动类型导航（加接口/加字段/改状态流转/加页面/加定时任务等）；主题清单（文件 + 一句话何时读）。只放导航。`,
    `2. ${MAP_DIR}/domain/<主题>.md：业务知识。开头写 frontmatter：`,
    "```",
    "---",
    "title: 主题名",
    'sources: ["src/xxx/**"]',
    "---",
    "```",
    "正文包含：业务术语/参与者；核心规则与不变量；状态流转；主流程与异常/边界；末尾锚点列表，每行 `- path#symbol`。",
    `3. ${MAP_DIR}/impl/<主题>.md：实现导航。同样 frontmatter。正文包含：能力/入口 → 服务 → 数据访问 → 外部依赖 → 测试的定位链；实现模式与扩展点；典型需求改动步骤、涉及文件/符号与检查点；坑与测试注意点；末尾锚点列表。`,
    "",
    "## 预算",
    budgetText(),
    "",
    "## 锚点要求",
    "- 每条业务规则、每个改动步骤都要能落到真实文件和符号上。",
    "- `path` 用仓库相对路径，`symbol` 必须是文件里真实出现的函数名、类名、常量名或路由字符串。",
    "- 锚点写不出符号就别写这条，或者放进 `## 待确认`。",
    "",
    "## AGENTS.md",
    "如果仓库根目录有 AGENTS.md，保留原有内容，补充引导：做需求和分支操作前先读 docs/workflow.md，并先读 docs/codebase-map/INDEX.md。没有 AGENTS.md 就新建一个只含这条引导的文件。",
    "",
    "## 输出",
    "直接创建/覆盖上述文件，不要输出解释。写完不要提交，也不要推送。",
    `项目名：${input.projectName}`,
  ].join("\n");
}

export function refreshMapPrompt(input: {
  topics: { file: string; content: string; openQuestions: string[] }[];
  changedFiles: string[];
  diffSummary: string;
  context: string;
  answers: string[];
}): string {
  const parts = [
    "你要增量刷新这个项目的代码地图，只改受影响的部分。",
    "",
    "## 规则",
    "- 只修改下面列出的主题文件，不要动其他主题，不要重读整个仓库。",
    "- 保持原有 frontmatter 的 title/sources 有效，锚点必须仍能对应真实文件与符号。",
    "- 业务规则、流程、状态、实现步骤这类有价值的内容不要删。",
    "- 遵守预算：",
    budgetText(),
    "",
    "## 待确认处理",
    "- 能从代码或测试确认的，写成事实正文并加锚点，同时从 `## 待确认` 删除该条。",
    "- 下面「已确认的问答」里的结论可以直接作为事实写入，并从待确认删除。",
    "- 仍无法从代码确认的业务口径或意图问题，不要猜，继续留在 `## 待确认`。",
    "",
    "## 变更文件",
    input.changedFiles.length > 0 ? input.changedFiles.map((file) => `- ${file}`).join("\n") : "- 无",
    "",
    "## 变更摘要",
    input.diffSummary.trim() || "（无 diff 摘要）",
    "",
    "## 本次需求背景",
    input.context.trim() || "（无）",
  ];
  if (input.answers.length > 0) {
    parts.push("", "## 已确认的问答", ...input.answers.map((item) => `- ${item}`));
  }
  parts.push("", "## 要刷新的主题");
  for (const topic of input.topics) {
    parts.push("", `### ${topic.file}`, "```markdown", topic.content.trim(), "```");
  }
  parts.push("", "直接改文件，不要输出解释，不要提交。");
  return parts.join("\n");
}

export function selectTopicsPrompt(input: {
  candidates: { file: string; title: string; sources: string[]; anchors: Anchor[]; status: string }[];
  requirement: string;
}): string {
  return [
    "判断下面这次需求会用到代码地图里的哪些主题。",
    "",
    "## 需求",
    input.requirement.trim(),
    "",
    "## 候选主题",
    ...input.candidates.map((item) =>
      [
        `- id: ${item.file}`,
        `  title: ${item.title}`,
        `  status: ${item.status}`,
        `  sources: ${item.sources.join(", ")}`,
        `  anchors: ${item.anchors.slice(0, 6).map((a) => `${a.path}#${a.symbol}`).join(", ")}`,
      ].join("\n"),
    ),
    "",
    "## 输出",
    '只输出 JSON：{"topics":["主题文件路径"]}，最多选 2 个。一个都不需要就输出 {"topics":[]}。',
    "不要输出解释，不要代码块标记。",
  ].join("\n");
}

export function writeBackPrompt(input: {
  topics: { file: string; content: string }[];
  summary: string;
  changedFiles: string[];
}): string {
  return [
    "开发已经完成。请把这次新增或改变的业务规则、流程、设计决策、实现方式写回代码地图。",
    "",
    "## 规则",
    "- 只更新下面列出的主题文件，不要动其他主题。",
    "- 不写临时假设、不写猜测、不写代码正文和行号，不写密钥账号登录态。",
    "- 新增内容要带锚点（`- path#symbol`），symbol 必须是文件里真实出现的符号。",
    "- 已有内容仍然成立就保留。",
    "- 遵守预算：",
    budgetText(),
    "",
    "## 本次改动摘要",
    input.summary.trim() || "（无）",
    "",
    "## 改过的文件",
    input.changedFiles.length > 0 ? input.changedFiles.map((file) => `- ${file}`).join("\n") : "- 无",
    "",
    "## 要更新的主题",
    ...input.topics.map((topic) => `\n### ${topic.file}\n\`\`\`markdown\n${topic.content.trim()}\n\`\`\``),
    "",
    "直接改文件，不要输出解释，不要提交。",
  ].join("\n");
}

export function ensureAgentsGuidance(workspace: string): boolean {
  const file = join(workspace, "AGENTS.md");
  const guide = [
    "## 做需求前必读",
    "",
    "- 做需求和分支操作前，先读并遵守 `docs/workflow.md`。",
    `- 先读 \`${MAP_DIR}/${INDEX_FILE}\`，再按需读相关主题。`,
  ].join("\n");
  if (!existsSync(file)) {
    writeFileSync(file, `${guide}\n`, "utf8");
    return true;
  }
  const current = readFileSync(file, "utf8");
  if (current.includes(`${MAP_DIR}/${INDEX_FILE}`) && current.includes("docs/workflow.md")) return false;
  const prefix = current.endsWith("\n") ? `${current}\n` : `${current}\n\n`;
  writeFileSync(file, `${prefix}${guide}\n`, "utf8");
  return true;
}

function executorReady() {
  const executor = defaultExecutor();
  if (!executor.command()) throw new ApiError(400, executorMissing(executor.id));
  return executor;
}

async function runAgent(workspace: string, prompt: string, mode: "ask" | "write", outputFile?: string) {
  const executor = executorReady();
  const result = await executor.run({ prompt, workspace, mode, outputFile });
  if (!result.ok) throw new ApiError(502, result.error ?? "地图生成失败");
  return result.text;
}

function removeMap(workspace: string) {
  rmSync(join(workspace, MAP_DIR), { recursive: true, force: true });
}

export type MapPreparation = {
  action: "none" | "generated" | "refreshed";
  refreshedTopics: string[];
  blocked: boolean;
  message: string;
};

/**
 * 开发前准备地图：没有就全量生成；有但本次要用的主题 stale/invalid/has_open 就局部刷新。
 * 返回 blocked 表示需要人回答，调用方应退回澄清。
 */
export async function prepareMapForRequirement(input: {
  workspace: string;
  projectName: string;
  requirement: string;
  changedFiles: string[];
  diffSummary: string;
  answers: string[];
}): Promise<MapPreparation> {
  const { workspace } = input;

  if (!mapExists(workspace)) {
    ensureAgentsGuidance(workspace);
    const prompt = fullMapPrompt({ projectName: input.projectName });
    await runAgent(workspace, prompt, "write");
    let result = await reconcileMap(workspace);
    if (!result.ok) {
      const retry = [
        prompt,
        "",
        "## 上一次校验没通过，请修正这些问题后重写地图",
        ...result.errors.map((item) => `- ${item}`),
      ].join("\n");
      await runAgent(workspace, retry, "write");
      result = await reconcileMap(workspace);
    }
    if (!result.ok) {
      removeMap(workspace);
      throw new ApiError(502, `代码地图校验没通过，已删除这次生成的内容：\n${result.errors.join("\n")}`);
    }
    return { action: "generated", refreshedTopics: [], blocked: false, message: "已生成代码地图" };
  }

  const check = await checkMap(workspace);
  const pending = topicsNeedingWork(check);
  if (pending.length === 0) {
    return { action: "none", refreshedTopics: [], blocked: false, message: "代码地图已是最新" };
  }

  const meta = readMeta(workspace);
  const candidates = pending.map((item) => {
    const topic = readTopicFile(workspace, item.file);
    return {
      file: item.file,
      title: topic?.title ?? item.id,
      sources: topic?.sources ?? [],
      anchors: topic?.anchors ?? [],
      status: item.status,
    };
  });

  let selected: string[] = [];
  try {
    const answer = await runAgent(workspace, selectTopicsPrompt({ candidates, requirement: input.requirement }), "ask");
    const parsed = JSON.parse(/\{[\s\S]*\}/.exec(answer)?.[0] ?? "{}") as { topics?: unknown };
    if (Array.isArray(parsed.topics)) {
      selected = parsed.topics.filter((item): item is string => typeof item === "string");
    }
  } catch {
    selected = [];
  }
  selected = selected.filter((file) => candidates.some((item) => item.file === file));

  if (selected.length === 0) {
    // 选不出就直接用需求文本匹配，宁可多刷一个也不要漏
    selected = candidates
      .filter((item) => item.sources.some((source) => input.requirement.includes(source.replace(/\*.*$/, ""))))
      .slice(0, 2)
      .map((item) => item.file);
  }

  if (selected.length === 0) {
    return { action: "none", refreshedTopics: [], blocked: false, message: "本次需求不涉及待刷新主题" };
  }

  const topics = selected
    .map((file) => readTopicFile(workspace, file))
    .filter((item): item is TopicInfo => Boolean(item))
    .map((item) => ({ file: item.file, content: item.content, openQuestions: item.openQuestions }));

  const prompt = refreshMapPrompt({
    topics,
    changedFiles: input.changedFiles,
    diffSummary: input.diffSummary,
    context: input.requirement,
    answers: input.answers,
  });
  await runAgent(workspace, prompt, "write");
  let result = await reconcileMap(workspace);
  if (!result.ok) {
    const retry = [prompt, "", "## 上一次校验没通过，请修正", ...result.errors.map((item) => `- ${item}`)].join("\n");
    await runAgent(workspace, retry, "write");
    result = await reconcileMap(workspace);
  }
  if (!result.ok) {
    throw new ApiError(502, `代码地图刷新后校验没通过：\n${result.errors.join("\n")}`);
  }

  const after = await checkMap(workspace);
  const stillBlocked = after.topics.filter(
    (item) => selected.includes(item.file) && (item.status === "invalid" || item.status === "has_open"),
  );
  if (stillBlocked.length > 0) {
    return {
      action: "refreshed",
      refreshedTopics: selected,
      blocked: true,
      message: stillBlocked
        .map((item) => `${item.file}：${[...item.reasons, ...item.openQuestions].join("；")}`)
        .join("\n"),
    };
  }

  return { action: "refreshed", refreshedTopics: selected, blocked: false, message: "已刷新相关主题" };
}

/** 开发完成后把改动写回地图。 */
export async function writeBackToMap(input: {
  workspace: string;
  summary: string;
  changedFiles: string[];
}): Promise<boolean> {
  if (!mapExists(input.workspace)) return false;
  const meta = readMeta(input.workspace);
  if (!meta) return false;

  const related = meta.topics.filter((item) => input.changedFiles.some((file) => matchSources(file, item.sources)));
  if (related.length === 0) return false;

  const topics = related
    .map((item) => readTopicFile(input.workspace, item.file))
    .filter((item): item is TopicInfo => Boolean(item))
    .map((item) => ({ file: item.file, content: item.content }));

  const prompt = writeBackPrompt({ topics, summary: input.summary, changedFiles: input.changedFiles });
  await runAgent(input.workspace, prompt, "write");
  let result = await reconcileMap(input.workspace);
  if (!result.ok) {
    const retry = [prompt, "", "## 上一次校验没通过，请修正", ...result.errors.map((item) => `- ${item}`)].join("\n");
    await runAgent(input.workspace, retry, "write");
    result = await reconcileMap(input.workspace);
  }
  if (!result.ok) {
    throw new ApiError(502, `地图写回校验没通过：\n${result.errors.join("\n")}`);
  }
  return true;
}

/** 工作区相对某个 commit 的改动文件与摘要，用于增量刷新输入。 */
export async function describeChanges(workspace: string, sinceCommit: string): Promise<{ files: string[]; summary: string }> {
  const files: string[] = [];
  if (sinceCommit) {
    const diff = await git(workspace, ["diff", "--name-only", `${sinceCommit}..HEAD`]);
    if (diff.code === 0) {
      for (const line of diff.stdout.split(/\r?\n/)) {
        const value = line.trim();
        if (value && !value.startsWith(`${MAP_DIR}/`)) files.push(toPosix(value));
      }
    }
  }
  const status = await git(workspace, ["status", "--porcelain"]);
  if (status.code === 0) {
    for (const line of status.stdout.split(/\r?\n/)) {
      const value = line.slice(3).trim();
      if (value && !value.startsWith(`${MAP_DIR}/`) && !files.includes(toPosix(value))) files.push(toPosix(value));
    }
  }
  let summary = "";
  if (sinceCommit) {
    const stat = await git(workspace, ["diff", "--stat", `${sinceCommit}..HEAD`]);
    if (stat.code === 0) summary = stat.stdout.trim();
  }
  return { files, summary };
}

/** 只把地图目录提交进当前分支。 */
export async function commitMap(workspace: string, message: string): Promise<boolean> {
  const add = await git(workspace, ["add", "--", MAP_DIR, "AGENTS.md"]);
  if (add.code !== 0) return false;
  const staged = await git(workspace, ["diff", "--cached", "--name-only"]);
  if (staged.code !== 0 || !staged.stdout.trim()) return false;
  const commit = await git(workspace, ["commit", "-m", message]);
  return commit.code === 0;
}

export function mapDirPath(workspace: string): string {
  return join(workspace, MAP_DIR);
}

export function relativeTo(workspace: string, path: string): string {
  return toPosix(relative(workspace, path));
}
