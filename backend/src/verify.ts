import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { writeStepFile } from "./artifacts.ts";
import { db } from "./db.ts";
import { effectiveConfig, minutesFrom, type WorkflowConfig } from "./project-config.ts";
import { defaultExecutor, executorMissing } from "./executor.ts";
import { beginRun, finishRun, recordSkipped } from "./step-runs.ts";
import { ApiError, storePath } from "./runtime.ts";

export type WorkflowCheck = {
  commands: string[];
  allowStart: boolean;
  startCommand: string;
};

type CommandResult = {
  command: string;
  code: number;
  stdout: string;
  stderr: string;
  environment: boolean;
};

/** 开发之后的验证步骤，按顺序推进。 */
export const VERIFY_STEPS = ["编译", "单元测试", "集成测试", "本地启动验证"] as const;
export type VerifyStep = (typeof VERIFY_STEPS)[number];

const NEXT_STATUS: Record<string, string> = {
  编译: "单元测试",
  单元测试: "集成测试",
  集成测试: "本地启动验证",
  本地启动验证: "推送",
};

const COMMAND_FIELD: Record<string, "compileCommand" | "unitTestCommand" | "integrationTestCommand"> = {
  编译: "compileCommand",
  单元测试: "unitTestCommand",
  集成测试: "integrationTestCommand",
};

function sectionBody(text: string, title: string): string {
  const parts = text.split(/\r?\n(?=#{1,6}\s)/);
  for (const part of parts) {
    const [head, ...rest] = part.split(/\r?\n/);
    if (head.replace(/^#{1,6}\s*/, "").includes(title)) return rest.join("\n");
  }
  return "";
}

function commandLines(body: string): string[] {
  return body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim())
    .filter((line) => line && line !== "无");
}

/** 只认 docs/workflow.md 里写明的命令。没写就不当成通过。 */
export function parseWorkflow(text: string): WorkflowCheck {
  const startBody = sectionBody(text, "能否在本地启动");
  const first = startBody
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line && !line.startsWith("-"));
  const startLines = commandLines(sectionBody(text, "启动命令"));
  return {
    commands: commandLines(sectionBody(text, "推送前本地必须跑通的命令")),
    allowStart: first === "能",
    startCommand: startLines[0] ?? "",
  };
}

/** 把项目配置的验证规则和 workflow.md 的兜底结果合并：配置有值就绝不被文件覆盖。 */
export function mergeCheck(config: WorkflowConfig, fallback: WorkflowCheck): WorkflowCheck {
  const commands = (config.verifyCommands ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .map((line) => line.replace(/^[-*]\s+/, "").trim())
    .filter((line) => line && line !== "无");

  const allow = (config.allowLocalStart ?? "").trim();
  const start = (config.startCommand ?? "").trim();

  return {
    commands: commands.length > 0 ? commands : fallback.commands,
    allowStart: allow ? allow === "能" : fallback.allowStart,
    startCommand: start || fallback.startCommand,
  };
}

function splitCommands(value: string): string[] {
  return (value ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .map((line) => line.replace(/^[-*]\s+/, "").trim())
    .filter((line) => line && line !== "无");
}

/** 某个验证步骤要执行的命令。分步字段为空时按旧版 verifyCommands 兜底到「编译」。 */
export function commandsForStep(step: VerifyStep, config: WorkflowConfig, fallback: WorkflowCheck): string[] {
  if (step === "本地启动验证") {
    const allow = (config.allowLocalStart ?? "").trim();
    const enabled = allow ? allow === "能" : fallback.allowStart;
    if (!enabled) return [];
    const start = (config.startCommand ?? "").trim() || fallback.startCommand;
    return start ? [start] : [];
  }

  const own = splitCommands(config[COMMAND_FIELD[step]] ?? "");
  if (own.length > 0) return own;

  const anySplit = (["compileCommand", "unitTestCommand", "integrationTestCommand"] as const).some(
    (key) => splitCommands(config[key] ?? "").length > 0,
  );
  if (!anySplit && step === "编译") {
    // 三项分步命令都为空时，旧版通用命令在编译步骤执行
    return mergeCheck(config, fallback).commands;
  }
  return [];
}

function runCommand(cwd: string, command: string, timeoutMs: number): Promise<CommandResult> {
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", command], { cwd });
    let stdout = "";
    let stderr = "";
    let environment = false;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", () => {
      environment = true;
    });
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      const exit = code ?? 1;
      resolve({
        command,
        code: exit,
        stdout,
        stderr,
        environment: environment || exit === 127 || stderr.includes("command not found"),
      });
    });
  });
}

export async function executeCommands(
  cwd: string,
  commands: string[],
  timeoutMs: number = 60 * 60 * 1000,
): Promise<CommandResult[]> {
  const results: CommandResult[] = [];
  for (const command of commands) {
    const result = await runCommand(cwd, command, timeoutMs);
    results.push(result);
    if (result.code !== 0) break;
  }
  return results;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });
}

function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const started = Date.now();
  return new Promise((resolve) => {
    const attempt = () => {
      const socket = createConnection({ port, host: "127.0.0.1" });
      socket.once("connect", () => {
        socket.end();
        resolve(true);
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() - started > timeoutMs) resolve(false);
        else setTimeout(attempt, 300);
      });
    };
    attempt();
  });
}

async function checkStart(cwd: string, command: string): Promise<CommandResult> {
  const port = await freePort();
  const concrete = command.replaceAll("{port}", String(port));
  const child = spawn("sh", ["-c", concrete], { cwd, detached: true });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  const up = await waitForPort(port, 20_000);
  try {
    process.kill(-child.pid!, "SIGTERM");
  } catch {
    child.kill("SIGTERM");
  }
  return {
    command: concrete,
    code: up ? 0 : 1,
    stdout: up ? `端口 ${port} 已监听` : "",
    stderr,
    environment: !up,
  };
}

function formatLog(results: CommandResult[]): string {
  return results
    .map((item) => `$ ${item.command}\n退出码 ${item.code}\n${item.stdout}${item.stderr}`)
    .join("\n");
}

function setVerifyError(requirementId: number, message: string | null) {
  db.prepare("UPDATE requirements SET verify_error = ? WHERE id = ?").run(message, requirementId);
}

/** 跑一个命令，返回结果。本地启动验证走端口探测。 */
function runOnce(step: VerifyStep, cwd: string, command: string, timeoutMs: number) {
  if (step === "本地启动验证") return checkStart(cwd, command);
  return runCommand(cwd, command, timeoutMs);
}

const MAX_ATTEMPTS = 4;

/** 执行单个验证步骤：最多 4 次尝试，失败让 AI 修，环境错误不修。 */
async function runVerifyStep(input: {
  requirementId: number;
  step: VerifyStep;
  worktree: string;
  projectPath: string;
  commands: string[];
  verifyTimeout: number;
  agentTimeout: number;
}): Promise<{ ok: boolean; results: CommandResult[] }> {
  const { requirementId, step, worktree, projectPath, commands, verifyTimeout, agentTimeout } = input;
  const executor = defaultExecutor();
  let results: CommandResult[] = [];
  let failed = false;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const runId = beginRun(requirementId, step);
    results = [];
    for (const command of commands) {
      const result = await runOnce(step, worktree, command, verifyTimeout);
      results.push(result);
      if (result.code !== 0) break;
    }
    failed = results.some((item) => item.code !== 0);
    const log = formatLog(results);

    if (!failed) {
      finishRun(runId, "passed");
      writeStepFile(projectPath, requirementId, "verify-output.md", `${step}（第 ${attempt} 次）\n${log}`);
      return { ok: true, results };
    }

    const environment = results.some((item) => item.code !== 0 && item.environment);
    finishRun(runId, "failed", log);
    writeStepFile(projectPath, requirementId, "verify-output.md", `${step}（第 ${attempt} 次失败）\n${log}`);

    // 环境错误不修；已到最大次数也停
    if (environment || attempt === MAX_ATTEMPTS) break;
    if (!executor.command()) {
      const message = executorMissing(executor.id);
      setVerifyError(requirementId, message);
      throw new ApiError(400, message);
    }
    await executor.run({
      prompt: [
        `${step}没通过。根据下面的命令输出修改代码。`,
        "不要改验证命令，不要提交，不要推送。",
        "",
        log,
      ].join("\n"),
      workspace: worktree,
      mode: "write",
      timeoutMs: agentTimeout,
    });
  }

  const environment = results.some((item) => item.code !== 0 && item.environment);
  const message = environment
    ? `${step}环境起不来，没有改代码。详情在 .local 的 verify-output.md`
    : `${step}没通过，已经按失败输出修过，仍未通过`;
  setVerifyError(requirementId, message);
  throw new ApiError(environment ? 400 : 502, message);
}

/**
 * 执行当前状态对应的验证步骤并推进到下一步。
 * 旧状态「本地验证」按「编译」处理。
 */
export async function startVerify(requirementId: number) {
  const row = db
    .prepare(
      `SELECT r.status, r.project_id, p.path AS project_path
       FROM requirements r JOIN projects p ON p.id = r.project_id
       WHERE r.id = ?`,
    )
    .get(requirementId) as { status: string; project_id: number; project_path: string } | undefined;
  if (!row) throw new ApiError(404, "需求不存在");

  // 先按状态决定这一步做什么，不在验证状态就拦住，避免误跑编译
  let step: VerifyStep;
  if (row.status === "本地验证") {
    // 兼容旧数据
    step = "编译";
  } else if (VERIFY_STEPS.includes(row.status as VerifyStep)) {
    step = row.status as VerifyStep;
  } else {
    throw new ApiError(400, "当前不是验证步骤，不能执行验证");
  }

  const projectPath = storePath(row.project_path);
  const worktree = join(projectPath, ".worktrees", String(requirementId));
  if (!existsSync(worktree)) throw new ApiError(400, "还没有这个需求的工作目录");

  const workflowPath = join(worktree, "docs", "workflow.md");
  const workflow = existsSync(workflowPath) ? readFileSync(workflowPath, "utf8") : "";
  const fallback = parseWorkflow(workflow);
  const config = await effectiveConfig(row.project_id);
  const verifyTimeout = minutesFrom(config, "verifyTimeoutMinutes") * 60 * 1000;
  const agentTimeout = minutesFrom(config, "agentTimeoutMinutes") * 60 * 1000;
  const commands = commandsForStep(step, config, fallback);

  if (commands.length === 0) {
    const reason =
      step === "本地启动验证"
        ? "未配置本地启动（allowLocalStart 不是「能」或没有启动命令），跳过"
        : "未配置该步骤的命令，跳过";
    recordSkipped(requirementId, step, reason);
    const next = NEXT_STATUS[step];
    db.prepare("UPDATE requirements SET status = ?, verify_error = NULL WHERE id = ?").run(next, requirementId);
    return { ok: true, skipped: true, step, next };
  }

  await runVerifyStep({
    requirementId,
    step,
    worktree,
    projectPath,
    commands,
    verifyTimeout,
    agentTimeout,
  });

  const next = NEXT_STATUS[step];
  db.prepare("UPDATE requirements SET status = ?, verify_error = NULL WHERE id = ?").run(next, requirementId);
  return { ok: true, skipped: false, step, next };
}
