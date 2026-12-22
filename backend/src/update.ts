import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { db } from "./db.ts";
import { autoRunningCount } from "./auto.ts";
import { ApiError } from "./runtime.ts";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env.REPO_ROOT || join(here, "..", "..");
const runDir = join(repoRoot, ".run");
const pidFile = join(runDir, "app.pid");
const statusFile = join(runDir, "update.json");
const updateScript = join(repoRoot, "scripts", "update.mjs");

export type UpdateCommit = { hash: string; subject: string };

export type UpdateState = {
  supported: boolean;
  state: "idle" | "running" | "done" | "error";
  step: string;
  message: string;
  beforeCommit: string;
  afterCommit: string;
  /** 当前 HEAD 的短 commit，轮询时直接用缓存。 */
  currentCommit: string;
  completedAt: string;
  commits: UpdateCommit[];
  commitTotal: number;
  changedFiles: number;
  insertions: number;
  deletions: number;
};

type StoredUpdate = Omit<UpdateState, "supported" | "currentCommit"> & { updaterPid?: number };

let activeTasks = 0;
let startingUpdate = false;
let lastSeenState = "";
let lastSeenCommit = "";

export async function trackRequirementTask<T>(fn: () => Promise<T>): Promise<T> {
  activeTasks += 1;
  try {
    return await fn();
  } finally {
    activeTasks -= 1;
  }
}

function hasRunningRequirement(): boolean {
  if (activeTasks > 0) return true;
  // 自动执行中的需求也算“有需求在运行”
  if (autoRunningCount() > 0) return true;
  const row = db
    .prepare(
      `SELECT 1 FROM requirements
       WHERE recon_state = 'running' OR clarify_state = 'running' OR auto_state = 'running'
       LIMIT 1`,
    )
    .get();
  return Boolean(row);
}

function isSupported(): boolean {
  return existsSync(join(repoRoot, ".git")) && existsSync(pidFile);
}

function isPidAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function emptyStored(): StoredUpdate {
  return {
    state: "idle",
    step: "",
    message: "",
    beforeCommit: "",
    afterCommit: "",
    completedAt: "",
    commits: [],
    commitTotal: 0,
    changedFiles: 0,
    insertions: 0,
    deletions: 0,
  };
}

function readStoredStatus(): StoredUpdate {
  if (!existsSync(statusFile)) return emptyStored();
  try {
    const raw = JSON.parse(readFileSync(statusFile, "utf8")) as Partial<StoredUpdate>;
    const state =
      raw.state === "running" || raw.state === "done" || raw.state === "error" ? raw.state : "idle";
    const commits = Array.isArray(raw.commits)
      ? raw.commits
          .filter((item): item is UpdateCommit => Boolean(item) && typeof item.hash === "string")
          .map((item) => ({ hash: item.hash, subject: typeof item.subject === "string" ? item.subject : "" }))
      : [];
    const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
    return {
      state,
      step: typeof raw.step === "string" ? raw.step : "",
      message: typeof raw.message === "string" ? raw.message : "",
      beforeCommit: typeof raw.beforeCommit === "string" ? raw.beforeCommit : "",
      afterCommit: typeof raw.afterCommit === "string" ? raw.afterCommit : "",
      completedAt: typeof raw.completedAt === "string" ? raw.completedAt : "",
      commits,
      commitTotal: num(raw.commitTotal),
      changedFiles: num(raw.changedFiles),
      insertions: num(raw.insertions),
      deletions: num(raw.deletions),
      updaterPid: typeof raw.updaterPid === "number" ? raw.updaterPid : undefined,
    };
  } catch {
    return emptyStored();
  }
}

function writeStoredStatus(status: StoredUpdate) {
  mkdirSync(runDir, { recursive: true });
  const tmp = `${statusFile}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(status, null, 2), "utf8");
  renameSync(tmp, statusFile);
}

function runGit(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      { cwd: repoRoot, env: process.env, windowsHide: true, maxBuffer: 5 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const detail = (stderr || stdout || error.message || "").trim();
          reject(new Error(detail || `git ${args[0]} 失败`));
          return;
        }
        resolve((stdout || "").trim());
      },
    );
  });
}

/** 当前 HEAD 短 commit。只在启动和状态变化时刷新，避免每次轮询都 spawn git。 */
let cachedHead = "";
let cachedHeadAt = 0;

async function refreshHead(): Promise<string> {
  try {
    const value = await runGit(["rev-parse", "--short", "HEAD"]);
    cachedHead = value;
    cachedHeadAt = Date.now();
  } catch {
    // 拿不到就沿用上一次的值
  }
  return cachedHead;
}

export async function getUpdateStatus(): Promise<UpdateState> {
  const supported = isSupported();
  const stored = readStoredStatus();

  const stateChanged =
    stored.state !== lastSeenState || stored.afterCommit !== lastSeenCommit || !cachedHead;
  if (stateChanged || Date.now() - cachedHeadAt > 60_000) {
    await refreshHead();
    lastSeenState = stored.state;
    lastSeenCommit = stored.afterCommit;
  }

  if (stored.state === "running" && stored.updaterPid && !isPidAlive(stored.updaterPid)) {
    return {
      supported,
      state: "error",
      step: stored.step || "unknown",
      message: "更新进程意外中断",
      beforeCommit: stored.beforeCommit,
      afterCommit: stored.afterCommit,
      currentCommit: cachedHead,
      completedAt: stored.completedAt,
      commits: stored.commits,
      commitTotal: stored.commitTotal,
      changedFiles: stored.changedFiles,
      insertions: stored.insertions,
      deletions: stored.deletions,
    };
  }
  return {
    supported,
    state: stored.state,
    step: stored.step,
    message: stored.message,
    beforeCommit: stored.beforeCommit,
    afterCommit: stored.afterCommit,
    currentCommit: cachedHead,
    completedAt: stored.completedAt,
    commits: stored.commits,
    commitTotal: stored.commitTotal,
    changedFiles: stored.changedFiles,
    insertions: stored.insertions,
    deletions: stored.deletions,
  };
}

export async function startUpdate(port: number): Promise<UpdateState> {
  if (!isSupported()) {
    throw new ApiError(400, "当前实例不支持一键更新（需要通过 git 克隆并由服务脚本启动）");
  }

  const current = readStoredStatus();
  if (startingUpdate || (current.state === "running" && (!current.updaterPid || isPidAlive(current.updaterPid)))) {
    throw new ApiError(409, "已有更新正在执行，请稍候");
  }

  if (hasRunningRequirement()) {
    throw new ApiError(409, "有需求正在执行，请完成后再更新");
  }

  startingUpdate = true;
  try {
    let statusOutput = "";
    try {
      statusOutput = await runGit(["status", "--porcelain"]);
    } catch (error) {
      throw new ApiError(400, `检查 git 状态失败：${(error as Error).message}`);
    }
    if (statusOutput) {
      throw new ApiError(400, `本地有未提交的改动，请先处理后再更新：\n${statusOutput}`);
    }

    try {
      await runGit(["fetch", "--quiet"]);
    } catch (error) {
      throw new ApiError(400, `连接远端仓库失败：${(error as Error).message}`);
    }

    try {
      await runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
    } catch (error) {
      throw new ApiError(400, `当前分支未关联远端跟踪分支：${(error as Error).message}`);
    }

    let counts = "";
    try {
      counts = await runGit(["rev-list", "--left-right", "--count", "HEAD...@{u}"]);
    } catch (error) {
      throw new ApiError(400, `检查分支状态失败：${(error as Error).message}`);
    }
    const [aheadRaw = "0", behindRaw = "0"] = counts.split(/\s+/);
    const ahead = Number(aheadRaw);
    const behind = Number(behindRaw);
    if (ahead > 0) {
      throw new ApiError(
        400,
        `本地分支与远端存在分叉或未推送提交（领先 ${ahead} 个，落后 ${behind} 个），无法自动更新`,
      );
    }

    if (hasRunningRequirement()) {
      throw new ApiError(409, "有需求正在执行，请完成后再更新");
    }

    const beforeCommit = await runGit(["rev-parse", "HEAD"]);
    const initial: StoredUpdate = {
      state: "running",
      step: "pull",
      message: "正在拉取最新代码...",
      beforeCommit,
      afterCommit: "",
      completedAt: "",
      commits: [],
      commitTotal: 0,
      changedFiles: 0,
      insertions: 0,
      deletions: 0,
    };
    writeStoredStatus(initial);
    try {
      const child = spawn(process.execPath, [updateScript], {
        cwd: repoRoot,
        env: { ...process.env, PORT: String(port), REPO_ROOT: repoRoot },
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref();
    } catch (error) {
      writeStoredStatus({
        state: "error",
        step: "pull",
        message: `启动更新进程失败：${(error as Error).message}`,
        beforeCommit,
        afterCommit: "",
        completedAt: new Date().toISOString(),
        commits: [],
        commitTotal: 0,
        changedFiles: 0,
        insertions: 0,
        deletions: 0,
      });
      throw new ApiError(500, `启动更新进程失败：${(error as Error).message}`);
    }
    return {
      supported: true,
      state: initial.state,
      step: initial.step,
      message: initial.message,
      beforeCommit: initial.beforeCommit,
      afterCommit: initial.afterCommit,
      currentCommit: beforeCommit.slice(0, 7),
      completedAt: "",
      commits: [],
      commitTotal: 0,
      changedFiles: 0,
      insertions: 0,
      deletions: 0,
    };
  } finally {
    startingUpdate = false;
  }
}
