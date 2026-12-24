import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { ApiError, storePath } from "./runtime.ts";
import { db } from "./db.ts";

export type SuggestionField = "compileCommand" | "unitTestCommand" | "integrationTestCommand";

export type CheckSuggestion = {
  field: SuggestionField;
  label: string;
  value: string;
  source: string;
};

const FIELD_LABEL: Record<SuggestionField, string> = {
  compileCommand: "编译",
  unitTestCommand: "单元测试",
  integrationTestCommand: "集成测试",
};

function add(list: CheckSuggestion[], field: SuggestionField, value: string, source: string) {
  const text = value.trim();
  if (!text) return;
  if (list.some((item) => item.field === field)) return;
  list.push({ field, label: FIELD_LABEL[field], value: text, source });
}

/** 从一段文本里识别明确的命令行。 */
function scanText(list: CheckSuggestion[], text: string, source: string) {
  const lines = text.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.replace(/^\s*[-*]\s+/, "").replace(/^\s*\$?\s*/, "").trim();
    if (!line || line.startsWith("#") || line.startsWith("//")) continue;

    // Maven
    if (/\bmvnw?\b/.test(line)) {
      const cmd = line.replace(/^.*?((?:\.\/)?mvnw?)\b/, "$1").replace(/[`"'].*$/, "").trim();
      if (!cmd) continue;
      if (/-DexcludedGroups=integration/i.test(line)) add(list, "unitTestCommand", cmd, `${source}：mvn -DexcludedGroups=integration`);
      else if (/-Dgroups=integration/i.test(line)) add(list, "integrationTestCommand", cmd, `${source}：mvn -Dgroups=integration`);
      else if (/\b(compile|test-compile)\b/.test(line)) add(list, "compileCommand", cmd, `${source}：mvn compile`);
      continue;
    }

    // Node 包管理器脚本
    const scriptMatch = /\b(npm|pnpm|yarn|bun)\s+(?:run\s+)?(test:unit|test:integration|build|test)\b/.exec(line);
    if (scriptMatch) {
      const [, pm, script] = scriptMatch;
      const cmd = `${pm} ${pm === "yarn" ? "" : "run "}${script}`.replace(/\s+/g, " ").trim();
      if (script === "test:unit") add(list, "unitTestCommand", cmd, `${source}：${script}`);
      else if (script === "test:integration") add(list, "integrationTestCommand", cmd, `${source}：${script}`);
      else if (script === "build") add(list, "compileCommand", cmd, `${source}：${script}`);
      else add(list, "unitTestCommand", cmd, `${source}：${script}`);
      continue;
    }

    // Gradle
    const gradle = /\b((?:\.\/)?gradlew?)\s+([a-zA-Z:]+)/.exec(line);
    if (gradle) {
      const [, bin, task] = gradle;
      if (task === "classes" || task === "compileJava") add(list, "compileCommand", `${bin} ${task}`, `${source}：${task}`);
      else if (task === "test" || task === "integrationTest") {
        const field = task === "test" ? "unitTestCommand" : "integrationTestCommand";
        add(list, field, `${bin} ${task}`, `${source}：${task}`);
      }
      continue;
    }
  }
}

function readIfExists(path: string): string {
  try {
    return existsSync(path) && statSync(path).isFile() ? readFileSync(path, "utf8") : "";
  } catch {
    return "";
  }
}

function hasFile(root: string, name: string): boolean {
  try {
    return existsSync(join(root, name));
  } catch {
    return false;
  }
}

function hasDir(root: string, name: string): boolean {
  try {
    const full = join(root, name);
    return existsSync(full) && statSync(full).isDirectory();
  } catch {
    return false;
  }
}

/** 扫描项目文档和 CI 配置里的明确命令。 */
function scanDocs(root: string, list: CheckSuggestion[]) {
  const files: [string, string][] = [
    ["docs/workflow.md", "docs/workflow.md"],
    ["harness/standards/quality-gate.md", "quality-gate.md"],
    [".gitlab-ci-jobs.yml", ".gitlab-ci-jobs.yml"],
    [".gitlab-ci.yml", ".gitlab-ci.yml"],
    ["README.md", "README.md"],
    ["readme.md", "readme.md"],
  ];
  for (const [path, label] of files) {
    const text = readIfExists(join(root, path));
    if (text) scanText(list, text, label);
  }
}

function packageManager(root: string): "pnpm" | "yarn" | "bun" | "npm" {
  if (hasFile(root, "pnpm-lock.yaml")) return "pnpm";
  if (hasFile(root, "yarn.lock")) return "yarn";
  if (hasFile(root, "bun.lockb")) return "bun";
  return "npm";
}

function scriptCommand(pm: string, script: string): string {
  if (pm === "yarn") return `yarn ${script}`;
  if (pm === "bun") return `bun run ${script}`;
  return `${pm} run ${script}`;
}

/** 按生态补默认建议。 */
function detectByEcosystem(root: string, list: CheckSuggestion[]) {
  // Maven
  if (hasFile(root, "pom.xml")) {
    const mvn = hasFile(root, "mvnw") ? "./mvnw" : "mvn";
    add(list, "compileCommand", `${mvn} -q -DskipTests compile`, "pom.xml：Maven 默认");
    const hasUnit = list.some((item) => item.field === "unitTestCommand");
    const hasIntegration = list.some((item) => item.field === "integrationTestCommand");
    if (!hasUnit && !hasIntegration) add(list, "unitTestCommand", `${mvn} -q test`, "pom.xml：Maven 默认");
  }

  // Gradle
  if (hasFile(root, "build.gradle") || hasFile(root, "build.gradle.kts")) {
    const isWindows = process.platform === "win32";
    const wrapper = hasFile(root, "gradlew")
      ? isWindows && hasFile(root, "gradlew.bat")
        ? "gradlew.bat"
        : "./gradlew"
      : "gradle";
    add(list, "compileCommand", `${wrapper} classes`, "build.gradle：Gradle 默认");
    add(list, "unitTestCommand", `${wrapper} test`, "build.gradle：Gradle 默认");
  }

  // Node
  if (hasFile(root, "package.json")) {
    const text = readIfExists(join(root, "package.json"));
    let scripts: Record<string, string> = {};
    try {
      const parsed = JSON.parse(text) as { scripts?: Record<string, string> };
      scripts = parsed.scripts ?? {};
    } catch {
      scripts = {};
    }
    const pm = packageManager(root);
    if (scripts.build) add(list, "compileCommand", scriptCommand(pm, "build"), "package.json：scripts.build");
    if (scripts["test:unit"]) add(list, "unitTestCommand", scriptCommand(pm, "test:unit"), "package.json：scripts.test:unit");
    if (scripts["test:integration"])
      add(list, "integrationTestCommand", scriptCommand(pm, "test:integration"), "package.json：scripts.test:integration");
    if (scripts.test) {
      const hasUnit = list.some((item) => item.field === "unitTestCommand");
      const hasIntegration = list.some((item) => item.field === "integrationTestCommand");
      if (!hasUnit && !hasIntegration) add(list, "unitTestCommand", scriptCommand(pm, "test"), "package.json：scripts.test");
    }
  }

  // Go
  if (hasFile(root, "go.mod")) {
    add(list, "compileCommand", "go build ./...", "go.mod：Go 默认");
    add(list, "unitTestCommand", "go test ./...", "go.mod：Go 默认");
  }

  // Rust
  if (hasFile(root, "Cargo.toml")) {
    add(list, "compileCommand", "cargo build", "Cargo.toml：Rust 默认");
    add(list, "unitTestCommand", "cargo test", "Cargo.toml：Rust 默认");
  }

  // .NET
  if (hasFile(root, "pyproject.toml") === false) {
    let dotnet = false;
    try {
      dotnet = readdirSync(root).some((name) => name.endsWith(".sln") || name.endsWith(".csproj"));
    } catch {
      dotnet = false;
    }
    if (dotnet) {
      add(list, "compileCommand", "dotnet build", "根目录 .sln/.csproj：dotnet 默认");
      add(list, "unitTestCommand", "dotnet test", "根目录 .sln/.csproj：dotnet 默认");
    }
  }

  // Python
  if (hasFile(root, "pyproject.toml") || hasFile(root, "pytest.ini") || hasFile(root, "setup.cfg") || hasDir(root, "tests")) {
    const source = hasFile(root, "pyproject.toml")
      ? "pyproject.toml：pytest"
      : hasFile(root, "pytest.ini")
        ? "pytest.ini：pytest"
        : hasFile(root, "setup.cfg")
          ? "setup.cfg：pytest"
          : "tests 目录：pytest";
    add(list, "unitTestCommand", "pytest", source);
  }

  // Makefile / justfile
  for (const file of ["Makefile", "makefile", "justfile"]) {
    const text = readIfExists(join(root, file));
    if (!text) continue;
    const runner = file === "justfile" ? "just" : "make";
    const targets = [...text.matchAll(/^([A-Za-z0-9_-]+)\s*:/gm)].map((match) => match[1]);
    if (targets.includes("build")) add(list, "compileCommand", `${runner} build`, `${file}：build target`);
    if (targets.includes("integration-test"))
      add(list, "integrationTestCommand", `${runner} integration-test`, `${file}：integration-test target`);
    if (targets.includes("test")) {
      const hasUnit = list.some((item) => item.field === "unitTestCommand");
      const hasIntegration = list.some((item) => item.field === "integrationTestCommand");
      if (!hasUnit && !hasIntegration) add(list, "unitTestCommand", `${runner} test`, `${file}：test target`);
    }
  }
}

/** 识别检查命令建议。只是建议，不自动保存。 */
export function suggestCheckCommands(projectId: number): CheckSuggestion[] {
  const row = db.prepare("SELECT path FROM projects WHERE id = ?").get(projectId) as { path: string } | undefined;
  if (!row) throw new ApiError(404, "项目不存在");
  const root = storePath(row.path);
  const list: CheckSuggestion[] = [];
  scanDocs(root, list);
  detectByEcosystem(root, list);
  const order: SuggestionField[] = ["compileCommand", "unitTestCommand", "integrationTestCommand"];
  return list.sort((left, right) => order.indexOf(left.field) - order.indexOf(right.field));
}
