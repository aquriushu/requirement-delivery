import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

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

/** 空目录。调用方不想让模型读业务项目时用它当工作区。 */
export function blankWorkspace(): string {
  const dir = join(tmpdir(), "delivery-blank");
  mkdirSync(dir, { recursive: true });
  return dir;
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
        error: "没有找到 cursor-agent。请先在终端运行 cursor-agent login 完成登录。",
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

const executors: Executor[] = [cursor];

export function getExecutor(id: string): Executor {
  const found = executors.find((item) => item.id === id);
  if (!found) throw new Error(`未知执行器：${id}`);
  return found;
}

export function defaultExecutor(): Executor {
  return cursor;
}

export function executorStatus() {
  return executors.map((item) => ({
    id: item.id,
    label: item.label,
    installed: item.command() !== null,
  }));
}
