import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env.REPO_ROOT || join(here, "..");
const runDir = join(repoRoot, ".run");
const pidFile = join(runDir, "app.pid");
const statusFile = join(runDir, "update.json");
const logFile = join(runDir, "app.log");
const errFile = join(runDir, "app.log.err");
const port = Number(process.env.PORT || process.env.SERVER_PORT || 18480);

function writeStatus(status) {
  mkdirSync(runDir, { recursive: true });
  const payload = JSON.stringify({ ...status, updaterPid: process.pid }, null, 2);
  const tmp = `${statusFile}.${process.pid}.tmp`;
  writeFileSync(tmp, payload, "utf8");
  renameSync(tmp, statusFile);
}

function findNpmCli() {
  const nodeDir = dirname(process.execPath);
  const candidates = [
    join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
    join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    join(nodeDir, "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("未找到 Node 自带的 npm-cli.js");
}

function buildEnv() {
  const sep = process.platform === "win32" ? ";" : ":";
  const nodeDir = dirname(process.execPath);
  const currentPath = process.env.PATH || process.env.Path || "";
  const nextPath = currentPath ? `${nodeDir}${sep}${currentPath}` : nodeDir;
  return { ...process.env, PATH: nextPath, Path: nextPath };
}

function runCommand(file, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { cwd, env: buildEnv(), windowsHide: true, maxBuffer: 20 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || stdout || error.message || "").trim();
          reject(new Error(detail || `${file} 执行失败`));
          return;
        }
        resolve((stdout || "").trim());
      },
    );
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopOldServer() {
  if (!existsSync(pidFile)) return;
  const raw = readFileSync(pidFile, "utf8").trim();
  const oldPid = Number(raw);
  if (!Number.isInteger(oldPid) || oldPid <= 0 || oldPid === process.pid) return;
  if (!isAlive(oldPid)) return;

  try {
    process.kill(oldPid, "SIGTERM");
  } catch {
    // 进程已退出
  }
  for (let i = 0; i < 20; i += 1) {
    if (!isAlive(oldPid)) return;
    await sleep(250);
  }
  try {
    process.kill(oldPid, "SIGKILL");
  } catch {
    // 忽略已退出
  }
  for (let i = 0; i < 10; i += 1) {
    if (!isAlive(oldPid)) return;
    await sleep(200);
  }
}

function checkRuntime() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: "/api/runtime", timeout: 1000 },
      (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      },
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

function startNewServer() {
  mkdirSync(runDir, { recursive: true });
  const outFd = openSync(logFile, "a");
  const errFd = openSync(errFile, "a");
  const child = spawn(process.execPath, ["--experimental-strip-types", "src/server.ts"], {
    cwd: join(repoRoot, "backend"),
    env: { ...buildEnv(), PORT: String(port) },
    detached: true,
    stdio: ["ignore", outFd, errFd],
    windowsHide: true,
  });
  writeFileSync(pidFile, `${child.pid}\n`, "utf8");
  child.unref();
  return child.pid;
}

async function main() {
  let step = "pull";
  let beforeCommit = "";
  let afterCommit = "";

  try {
    beforeCommit = await runCommand("git", ["rev-parse", "HEAD"], repoRoot);
    writeStatus({
      state: "running",
      step: "pull",
      message: "正在拉取最新代码...",
      beforeCommit,
      afterCommit: "",
    });

    await runCommand("git", ["pull", "--ff-only"], repoRoot);
    afterCommit = await runCommand("git", ["rev-parse", "HEAD"], repoRoot);

    if (afterCommit === beforeCommit) {
      writeStatus({
        state: "done",
        step: "done",
        message: "已是最新版本",
        beforeCommit,
        afterCommit,
      });
      return;
    }

    const npmCli = findNpmCli();

    step = "install";
    writeStatus({
      state: "running",
      step: "install",
      message: "正在安装依赖...",
      beforeCommit,
      afterCommit,
    });
    await runCommand(process.execPath, [npmCli, "install"], repoRoot);

    step = "build";
    writeStatus({
      state: "running",
      step: "build",
      message: "正在构建前端...",
      beforeCommit,
      afterCommit,
    });

    const frontendDir = join(repoRoot, "frontend");
    const distDir = join(frontendDir, "dist");
    const tmpDistName = "dist.update-tmp";
    const tmpDistDir = join(frontendDir, tmpDistName);
    const oldDistDir = join(frontendDir, "dist.old-tmp");

    rmSync(tmpDistDir, { recursive: true, force: true });
    try {
      await runCommand(
        process.execPath,
        [npmCli, "run", "build", "-w", "frontend", "--", "--outDir", tmpDistName],
        repoRoot,
      );
      if (!existsSync(join(tmpDistDir, "index.html"))) {
        throw new Error("前端构建未生成 index.html");
      }
      rmSync(oldDistDir, { recursive: true, force: true });
      const hadOld = existsSync(distDir);
      if (hadOld) renameSync(distDir, oldDistDir);
      try {
        renameSync(tmpDistDir, distDir);
      } catch (swapError) {
        if (hadOld && !existsSync(distDir) && existsSync(oldDistDir)) {
          renameSync(oldDistDir, distDir);
        }
        throw swapError;
      }
      rmSync(oldDistDir, { recursive: true, force: true });
    } catch (buildError) {
      rmSync(tmpDistDir, { recursive: true, force: true });
      throw buildError;
    }

    step = "restart";
    writeStatus({
      state: "running",
      step: "restart",
      message: "正在重启服务...",
      beforeCommit,
      afterCommit,
    });

    await stopOldServer();
    startNewServer();

    let healthy = false;
    for (let i = 0; i < 40; i += 1) {
      if (await checkRuntime()) {
        healthy = true;
        break;
      }
      await sleep(500);
    }
    if (!healthy) {
      throw new Error(`新服务健康检查超时，请查看日志 ${logFile}`);
    }

    writeStatus({
      state: "done",
      step: "done",
      message: "更新完成",
      beforeCommit,
      afterCommit,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    writeStatus({
      state: "error",
      step,
      message: detail || "更新失败",
      beforeCommit,
      afterCommit,
    });
    process.exitCode = 1;
  }
}

void main();
