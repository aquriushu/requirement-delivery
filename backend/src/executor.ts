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

export function executorMissing(id: string): string {
  if (id === "omp") return "没有找到 omp。请先安装并登录 Oh My Pi，或在页面上改选 Cursor。";
  return "没有找到 cursor-agent。请先在终端运行 cursor-agent login 完成登录，或在页面上改选 Oh My Pi。";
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

function findOmp(): string | null {
  const candidates = [join(homedir(), ".local", "bin", "omp")];
  if (process.env.LOCALAPPDATA) candidates.push(join(process.env.LOCALAPPDATA, "omp", "omp.exe"));
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return findOnPath("omp");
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
  run({ prompt, workspace, mode = "plan", timeoutMs = 20 * 60 * 1000, outputFile }) {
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
  run({ prompt, workspace, mode = "plan", timeoutMs = 20 * 60 * 1000, outputFile }) {
    const command = findOmp();
    if (!command) {
      return Promise.resolve({ ok: false, text: "", error: executorMissing("omp") });
    }
    const args = ["-p", "--mode", "json", "--cwd", workspace];
    if (mode === "write") args.push("--auto-approve");
    else args.push("--no-tools", "--tools", "read,grep,glob");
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

const executors: Executor[] = [cursor, omp];

export function getExecutor(id: string): Executor {
  const found = executors.find((item) => item.id === id);
  if (!found) throw new Error(`未知执行器：${id}`);
  return found;
}

function readSelectedId(): string {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get("executor") as { value: string } | undefined;
  if (row && executors.some((item) => item.id === row.value)) return row.value;
  return "cursor";
}

export function setSelectedExecutor(id: string) {
  if (!executors.some((item) => item.id === id)) throw new Error(`未知执行器：${id}`);
  db.prepare(
    `INSERT INTO settings (key, value) VALUES ('executor', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(id);
}

export function defaultExecutor(): Executor {
  return getExecutor(readSelectedId());
}

export function executorStatus() {
  return {
    selected: readSelectedId(),
    executors: executors.map((item) => ({
      id: item.id,
      label: item.label,
      installed: item.command() !== null,
    })),
  };
}
