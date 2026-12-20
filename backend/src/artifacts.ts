import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** 业务项目里的过程目录：.local/<需求 id>/。不进 git。 */
export function requirementDir(projectPath: string, requirementId: number): string {
  return join(projectPath, ".local", String(requirementId));
}

function ensureDir(projectPath: string, requirementId: number): string {
  const dir = requirementDir(projectPath, requirementId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** 这一步发给模型的完整输入。调用前写入，中途断电也能看到喂了什么。 */
export function writeStepInput(projectPath: string, requirementId: number, step: string, prompt: string) {
  const dir = ensureDir(projectPath, requirementId);
  writeFileSync(join(dir, `${step}-input.md`), prompt, "utf8");
}

/** 模型的原始输出，不截断、不摘要。 */
export function writeStepOutput(projectPath: string, requirementId: number, step: string, output: string) {
  const dir = ensureDir(projectPath, requirementId);
  writeFileSync(join(dir, `${step}-output.md`), output, "utf8");
}

/** 给人看的成品，例如 prd-draft.md、spec.md。 */
export function writeStepFile(projectPath: string, requirementId: number, filename: string, content: string) {
  const dir = ensureDir(projectPath, requirementId);
  writeFileSync(join(dir, filename), content, "utf8");
}
