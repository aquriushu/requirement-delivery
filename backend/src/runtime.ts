import { homedir } from "node:os";
import { normalize, resolve } from "node:path";

function trimTrailing(value: string): string {
  if (/^[A-Za-z]:[\\/]$/.test(value)) return value;
  if (value.length > 1 && (value.endsWith("/") || value.endsWith("\\"))) {
    return trimTrailing(value.slice(0, -1));
  }
  return value;
}

export function roots(): string[] {
  return [trimTrailing(homedir())];
}

/** 校验并规范化用户提交的目录。 */
export function storePath(raw: string | undefined): string {
  const path = trimTrailing((raw ?? "").trim());
  if (!path) throw new ApiError(400, "请选择目录");
  return normalize(resolve(path));
}

export function parentPath(hostPath: string): string {
  const path = trimTrailing(hostPath);
  if (!path || isRoot(path)) return "";
  const separator = path.includes("\\") ? "\\" : "/";
  const index = path.lastIndexOf(separator);
  if (index < 0) return "";
  const parent = path.slice(0, index);
  if (parent.endsWith(":")) return parent + separator;
  return parent || separator;
}

function isRoot(hostPath: string) {
  return roots().some((root) => trimTrailing(hostPath) === trimTrailing(root));
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
