import { existsSync, readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { writeStepFile } from "./artifacts.ts";
import { db } from "./db.ts";
import { effectiveConfig, minutesFrom, type WorkflowConfig } from "./project-config.ts";
import { defaultExecutor, executorMissing } from "./executor.ts";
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

export async function startVerify(requirementId: number) {
  const row = db
    .prepare(
      `SELECT r.status, r.project_id, p.path AS project_path
       FROM requirements r JOIN projects p ON p.id = r.project_id
       WHERE r.id = ?`,
    )
    .get(requirementId) as { status: string; project_id: number; project_path: string } | undefined;
  if (!row) throw new ApiError(404, "需求不存在");
  if (row.status !== "本地验证") throw new ApiError(400, "先完成开发，才能本地验证");

  const projectPath = storePath(row.project_path);
  const worktree = join(projectPath, ".worktrees", String(requirementId));
  if (!existsSync(worktree)) throw new ApiError(400, "还没有这个需求的工作目录");

  const workflowPath = join(worktree, "docs", "workflow.md");
  const workflow = existsSync(workflowPath) ? readFileSync(workflowPath, "utf8") : "";
  const fallback = parseWorkflow(workflow);
  const config = await effectiveConfig(row.project_id);
  const check = mergeCheck(config, fallback);
  const verifyTimeout = minutesFrom(config, "verifyTimeoutMinutes") * 60 * 1000;
  const agentTimeout = minutesFrom(config, "agentTimeoutMinutes") * 60 * 1000;

  if (check.commands.length === 0) {
    const message =
      "请先在项目接入页填写「推送前必跑命令」，或在 docs/workflow.md 写「推送前本地必须跑通的命令」，本地验证停下来";
    db.prepare("UPDATE requirements SET verify_error = ? WHERE id = ?").run(message, requirementId);
    throw new ApiError(400, message);
  }

  const executor = defaultExecutor();
  let results = await executeCommands(worktree, check.commands, verifyTimeout);
  let failed = results.some((item) => item.code !== 0);

  for (let attempt = 1; failed && attempt <= 3; attempt += 1) {
    if (results.some((item) => item.code !== 0 && item.environment)) break;
    if (!executor.command()) {
      const message = executorMissing(executor.id);
      db.prepare("UPDATE requirements SET verify_error = ? WHERE id = ?").run(message, requirementId);
      throw new ApiError(400, message);
    }
    const prompt = [
      "本地验证没通过。根据下面的命令输出修改代码。",
      "不要改验证命令，不要提交，不要推送。",
      "",
      formatLog(results),
    ].join("\n");
    await executor.run({ prompt, workspace: worktree, mode: "write", timeoutMs: agentTimeout });
    results = await executeCommands(worktree, check.commands, verifyTimeout);
    failed = results.some((item) => item.code !== 0);
  }

  if (!failed && check.allowStart) {
    if (!check.startCommand) {
      const message = "配置了可以本地启动，但没有启动命令。环境问题，不继续修";
      db.prepare("UPDATE requirements SET verify_error = ? WHERE id = ?").run(message, requirementId);
      throw new ApiError(400, message);
    }
    const started = await checkStart(worktree, check.startCommand);
    results = [...results, started];
    failed = started.code !== 0;
  }

  const log = formatLog(results);
  writeStepFile(projectPath, requirementId, "verify-output.md", log);
  const environment = results.some((item) => item.code !== 0 && item.environment);
  if (failed && environment) {
    const message = "环境起不来，没有改代码。详情在 .local 的 verify-output.md";
    db.prepare("UPDATE requirements SET verify_error = ? WHERE id = ?").run(message, requirementId);
    throw new ApiError(400, message);
  }
  if (failed) {
    const message = "本地验证没通过，已经按失败输出修过，仍未通过";
    db.prepare("UPDATE requirements SET verify_error = ? WHERE id = ?").run(message, requirementId);
    throw new ApiError(502, message);
  }

  db.prepare("UPDATE requirements SET status = ?, verify_error = NULL WHERE id = ?").run("推送", requirementId);
  return { ok: true };
}
