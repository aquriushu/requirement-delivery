import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { db } from "./db.ts";

export type RunOptions = {
  prompt: string;
  workspace: string;
  /** plan、ask 只读。write 可以改工作区里的文件。 */
  mode?: "plan" | "ask" | "write";
  timeoutMs?: number;
  /** 边跑边写入。进程中途被杀掉时，已经打出的原始输出还在。 */
  outputFile?: string;
  /** 模型名，留空用该 CLI 的默认模型。 */
  model?: string;
};

export type RunResult = {
  ok: boolean;
  text: string;
  error?: string;
};

export type Executor = {
  id: string;
  label: string;
  /** 返回可执行文件路径；没装返回 null。 */
  command(): string | null;
  /** 只读执行一次，返回最终文本。 */
  run(options: RunOptions): Promise<RunResult>;
};

const missingText: Record<string, string> = {
  cursor: "没有找到 cursor-agent。请先安装并登录，或在页面上改选其他执行器。",
  omp: "没有找到 omp。请先安装并登录 Oh My Pi，或在页面上改选其他执行器。",
  claude: "没有找到 claude。请先安装并登录 Claude Code，或在页面上改选其他执行器。",
  codex: "没有找到 codex。请先安装并登录 Codex，或在页面上改选其他执行器。",
};

export function executorMissing(id: string): string {
  return missingText[id] ?? "没有找到可用的执行器。请在页面上改选其他执行器。";
}

/** 空目录。调用方不想让模型读业务项目时用它当工作区。 */
export function blankWorkspace(): string {
  const dir = join(tmpdir(), "delivery-blank");
  mkdirSync(dir, { recursive: true });
  return dir;
}

function findOnPath(name: string): string | null {
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  const suffixes = process.platform === "win32" ? [".exe", ".cmd", ".bat", ""] : [""];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const suffix of suffixes) {
      const candidate = join(dir, name + suffix);
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    }
  }
  return null;
}

function findCursorAgent(): string | null {
  const candidates = [
    join(homedir(), ".local", "bin", "cursor-agent"),
    join(homedir(), ".local", "bin", "agent"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function findNamed(name: string, extras: string[]): string | null {
  for (const candidate of extras) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return findOnPath(name);
}

function findOmp(): string | null {
  const extras = [join(homedir(), ".local", "bin", "omp")];
  if (process.env.LOCALAPPDATA) extras.push(join(process.env.LOCALAPPDATA, "omp", "omp.exe"));
  return findNamed("omp", extras);
}

function findClaude(): string | null {
  return findNamed("claude", [
    join(homedir(), ".local", "bin", "claude"),
    join(homedir(), ".claude", "local", "claude"),
  ]);
}

function findCodex(): string | null {
  return findNamed("codex", [
    join(homedir(), ".local", "bin", "codex"),
    join(homedir(), ".codex", "bin", "codex"),
  ]);
}

/** 从 cursor-agent 的 JSON 输出里取最终文本。 */
function extractResult(output: string): string {
  let text = "";
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const event = JSON.parse(trimmed) as Record<string, unknown>;
      const value = event.result;
      if (typeof value === "string" && value.trim()) text = value;
    } catch {
      // 非 JSON 行直接忽略
    }
  }
  return text;
}

/**
 * 提示词走 stdin，不走命令行参数。
 * cursor-agent 的参数长度上限实测在 310~412 字符之间，真实提示词必然超过。
 */
const cursor: Executor = {
  id: "cursor",
  label: "Cursor",
  command: findCursorAgent,
  run({ prompt, workspace, mode = "plan", timeoutMs = 60 * 60 * 1000, outputFile, model }) {
    const command = findCursorAgent();
    if (!command) {
      return Promise.resolve({
        ok: false,
        text: "",
        error: executorMissing("cursor"),
      });
    }
    const args = ["--print", "--output-format", "json"];
    if (mode === "write") args.push("--force");
    else args.push("--mode", mode);
    args.push("--trust", "--workspace", workspace);
    if (model?.trim()) args.push("--model", model.trim());
    if (outputFile) {
      mkdirSync(dirname(outputFile), { recursive: true });
      writeFileSync(outputFile, "");
    }
    return new Promise<RunResult>((resolve) => {
      const child = spawn(command, args, { cwd: workspace, env: process.env });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      const finish = (result: RunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        const piece = chunk.toString("utf8");
        stdout += piece;
        if (outputFile) appendFileSync(outputFile, piece);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error) => {
        finish({ ok: false, text: extractResult(stdout) || stdout, error: error.message });
      });
      child.on("close", (code, signal) => {
        const text = extractResult(stdout) || stdout;
        if (timedOut) {
          finish({ ok: false, text, error: "执行超时，已终止" });
          return;
        }
        if (code !== 0) {
          const reason = stderr.trim() || (signal ? `被信号 ${signal} 终止` : `退出码 ${code}`);
          finish({ ok: false, text, error: reason });
          return;
        }
        if (!extractResult(stdout).trim()) {
          finish({ ok: false, text, error: stderr.trim() || "没有拿到输出" });
          return;
        }
        finish({ ok: true, text: extractResult(stdout) });
      });

      child.stdin.end(prompt);
    });
  },
};

/** 从 omp --mode json 的事件流里取最后一条助手文本。 */
function extractOmpResult(output: string): string {
  let text = "";
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const event = JSON.parse(trimmed) as {
        type?: string;
        message?: { role?: string; content?: unknown };
      };
      if (event.type !== "message_end" || event.message?.role !== "assistant") continue;
      const content = event.message.content;
      const parts = Array.isArray(content) ? content : [];
      const joined = parts
        .map((part) => {
          if (!part || typeof part !== "object") return "";
          const item = part as { type?: string; text?: string };
          return item.type === "text" && typeof item.text === "string" ? item.text : "";
        })
        .filter((part) => part.trim())
        .join("\n")
        .trim();
      if (joined) text = joined;
    } catch {
      // 非 JSON 行直接忽略
    }
  }
  return text;
}

/**
 * 只读限制为读文件和搜索。可写时强制自动批准，避免无界面时卡在确认上。
 * 提示词走 stdin。
 */
const omp: Executor = {
  id: "omp",
  label: "Oh My Pi",
  command: findOmp,
  run({ prompt, workspace, mode = "plan", timeoutMs = 60 * 60 * 1000, outputFile, model }) {
    const command = findOmp();
    if (!command) {
      return Promise.resolve({ ok: false, text: "", error: executorMissing("omp") });
    }
    const args = ["-p", "--mode", "json", "--cwd", workspace];
    if (mode === "write") args.push("--auto-approve");
    else args.push("--no-tools", "--tools", "read,grep,glob");
    if (model?.trim()) args.push("--model", model.trim());
    if (outputFile) {
      mkdirSync(dirname(outputFile), { recursive: true });
      writeFileSync(outputFile, "");
    }
    return new Promise<RunResult>((resolve) => {
      const child = spawn(command, args, { cwd: workspace, env: process.env, windowsHide: true });
      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;
      const finish = (result: RunResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        const piece = chunk.toString("utf8");
        stdout += piece;
        if (outputFile) appendFileSync(outputFile, piece);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (error) => {
        finish({ ok: false, text: extractOmpResult(stdout) || stdout, error: error.message });
      });
      child.on("close", (code, signal) => {
        const text = extractOmpResult(stdout);
        if (timedOut) {
          finish({ ok: false, text, error: "执行超时，已终止" });
          return;
        }
        if (code !== 0) {
          const reason = stderr.trim() || (signal ? `被信号 ${signal} 终止` : `退出码 ${code}`);
          finish({ ok: false, text, error: reason });
          return;
        }
        if (!text.trim()) {
          finish({ ok: false, text: stdout, error: stderr.trim() || "没有拿到输出" });
          return;
        }
        finish({ ok: true, text });
      });

      child.stdin.end(prompt);
    });
  },
};

/** Claude Code 的 json 输出是一整段，result 为最终文本。 */
function extractClaudeResult(output: string): { text: string; isError: boolean } {
  const chunks = [output.trim()];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) chunks.push(trimmed);
  }
  let text = "";
  let isError = false;
  for (const chunk of chunks) {
    if (!chunk.startsWith("{")) continue;
    try {
      const event = JSON.parse(chunk) as { result?: unknown; is_error?: boolean };
      if (typeof event.result !== "string" || !event.result.trim()) continue;
      text = event.result;
      isError = event.is_error === true;
    } catch {
      // 多行 JSON 留到整段再解析
    }
  }
  return { text, isError };
}

/** 从 codex exec --json 的事件流里取最后一条助手文本。 */
function extractCodexResult(output: string): string {
  let text = "";
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const event = JSON.parse(trimmed) as { type?: string; item?: { type?: string; text?: string } };
      if (event.type === "item.completed" && event.item?.type === "agent_message" && event.item.text?.trim()) {
        text = event.item.text;
      }
    } catch {
      // 非 JSON 行直接忽略
    }
  }
  return text;
}

function runProcess(
  command: string,
  args: string[],
  prompt: string,
  workspace: string,
  timeoutMs: number,
  outputFile: string | undefined,
  interpret: (
    stdout: string,
    stderr: string,
    code: number | null,
    signal: NodeJS.Signals | null,
    timedOut: boolean,
  ) => RunResult,
): Promise<RunResult> {
  if (outputFile) {
    mkdirSync(dirname(outputFile), { recursive: true });
    writeFileSync(outputFile, "");
  }
  const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: workspace, env: process.env, windowsHide: true, shell });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const finish = (result: RunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      const piece = chunk.toString("utf8");
      stdout += piece;
      if (outputFile) appendFileSync(outputFile, piece);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => finish({ ok: false, text: stdout, error: error.message }));
    child.on("close", (code, signal) => finish(interpret(stdout, stderr, code, signal, timedOut)));
    child.stdin.end(prompt);
  });
}

function stopped(stderr: string, code: number | null, signal: NodeJS.Signals | null): string {
  return stderr.trim() || (signal ? `被信号 ${signal} 终止` : `退出码 ${code}`);
}

/**
 * 提示词走 stdin。只读用 plan，避免改文件。可写跳过确认，否则没有界面时会停住。
 */
const claude: Executor = {
  id: "claude",
  label: "Claude Code",
  command: findClaude,
  run({ prompt, workspace, mode = "plan", timeoutMs = 60 * 60 * 1000, outputFile, model }) {
    const command = findClaude();
    if (!command) return Promise.resolve({ ok: false, text: "", error: executorMissing("claude") });
    const args = ["-p", "--output-format", "json"];
    if (mode === "write") args.push("--dangerously-skip-permissions");
    else args.push("--permission-mode", "plan");
    if (model?.trim()) args.push("--model", model.trim());
    return runProcess(command, args, prompt, workspace, timeoutMs, outputFile, (stdout, stderr, code, signal, timedOut) => {
      const parsed = extractClaudeResult(stdout);
      if (timedOut) return { ok: false, text: parsed.text, error: "执行超时，已终止" };
      if (code !== 0) return { ok: false, text: parsed.text, error: stopped(stderr, code, signal) };
      if (parsed.isError || !parsed.text.trim()) {
        return { ok: false, text: parsed.text || stdout, error: parsed.text.trim() || stderr.trim() || "没有拿到输出" };
      }
      return { ok: true, text: parsed.text };
    });
  },
};

/**
 * 提示词用 `-` 从 stdin 读入。只读沙箱不能改文件，可写只允许改当前工作区。
 */
const codex: Executor = {
  id: "codex",
  label: "Codex",
  command: findCodex,
  run({ prompt, workspace, mode = "plan", timeoutMs = 60 * 60 * 1000, outputFile, model }) {
    const command = findCodex();
    if (!command) return Promise.resolve({ ok: false, text: "", error: executorMissing("codex") });
    const args = ["exec", "--json", "--cd", workspace, "--sandbox", mode === "write" ? "workspace-write" : "read-only"];
    if (model?.trim()) args.push("--model", model.trim());
    args.push("-");
    return runProcess(command, args, prompt, workspace, timeoutMs, outputFile, (stdout, stderr, code, signal, timedOut) => {
      const text = extractCodexResult(stdout);
      if (timedOut) return { ok: false, text, error: "执行超时，已终止" };
      if (code !== 0) return { ok: false, text, error: stopped(stderr, code, signal) };
      if (!text.trim()) return { ok: false, text: stdout, error: stderr.trim() || "没有拿到输出" };
      return { ok: true, text };
    });
  },
};

const executors: Executor[] = [cursor, claude, codex, omp];

export function getExecutor(id: string): Executor {
  const found = executors.find((item) => item.id === id);
  if (!found) throw new Error(`未知执行器：${id}`);
  return found;
}

function readSetting(key: string): string {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? "";
}

function writeSetting(key: string, value: string) {
  db.prepare(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, value);
}

function readSelectedId(): string {
  const value = readSetting("executor");
  if (value && executors.some((item) => item.id === value)) return value;
  return "cursor";
}

export type ExecutorSettings = {
  selected: string;
  selectedModel: string;
  reviewer: string;
  reviewerModel: string;
};

/** 评审执行器：默认挑一个已安装且不同于主执行器的；没有就回退主执行器。 */
function readReviewerId(selected: string): string {
  const value = readSetting("reviewerExecutor");
  if (value && executors.some((item) => item.id === value)) return value;
  const alternative = executors.find((item) => item.id !== selected && item.command() !== null);
  return alternative?.id ?? selected;
}

export function executorSettings(): ExecutorSettings {
  const selected = readSelectedId();
  return {
    selected,
    selectedModel: readSetting("executorModel"),
    reviewer: readReviewerId(selected),
    reviewerModel: readSetting("reviewerModel"),
  };
}

/** 部分更新；模型传空字符串表示使用默认模型。 */
export function updateExecutorSettings(input: {
  id?: string;
  model?: string;
  reviewer?: string;
  reviewerModel?: string;
}) {
  const known = (value: string) => executors.some((item) => item.id === value);
  if (input.id !== undefined) {
    if (!known(input.id)) throw new Error(`未知执行器：${input.id}`);
    writeSetting("executor", input.id);
  }
  if (input.model !== undefined) writeSetting("executorModel", input.model.trim());
  if (input.reviewer !== undefined) {
    if (!known(input.reviewer)) throw new Error(`未知执行器：${input.reviewer}`);
    writeSetting("reviewerExecutor", input.reviewer);
  }
  if (input.reviewerModel !== undefined) writeSetting("reviewerModel", input.reviewerModel.trim());
  return executorSettings();
}

export function setSelectedExecutor(id: string) {
  if (!executors.some((item) => item.id === id)) throw new Error(`未知执行器：${id}`);
  writeSetting("executor", id);
}

export function defaultExecutor(): Executor {
  return getExecutor(readSelectedId());
}

/** 评审用执行器，和主执行器独立调用。 */
export function reviewerExecutor(): Executor {
  return getExecutor(readReviewerId(readSelectedId()));
}

export function executorStatus() {
  const settings = executorSettings();
  return {
    ...settings,
    executors: executors.map((item) => ({
      id: item.id,
      label: item.label,
      installed: item.command() !== null,
    })),
  };
}
