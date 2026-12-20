import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ApiError } from "./runtime.ts";

const run = promisify(execFile);

/** 打开系统选文件夹窗口，返回目录路径。 */
export async function pickFolder(): Promise<string> {
  const platform = process.platform;
  try {
    if (platform === "win32") {
      const script = [
        "Add-Type -AssemblyName System.Windows.Forms;",
        "$dialog = New-Object System.Windows.Forms.FolderBrowserDialog;",
        "$dialog.Description = '选择项目目录';",
        "if ($dialog.ShowDialog() -eq 'OK') { Write-Output $dialog.SelectedPath }",
      ].join(" ");
      const { stdout } = await run("powershell", ["-NoProfile", "-Command", script]);
      return clean(stdout);
    }
    if (platform === "darwin") {
      const { stdout } = await run("osascript", [
        "-e",
        'POSIX path of (choose folder with prompt "选择项目目录")',
      ]);
      return clean(stdout);
    }
    const { stdout } = await run("zenity", ["--file-selection", "--directory", "--title=选择项目目录"]);
    return clean(stdout);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/canceled|cancelled|User canceled|-128/i.test(message)) throw new ApiError(400, "没有选择目录");
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ApiError(400, "这台机器没有选文件夹窗口，请直接填写路径");
    }
    throw new ApiError(400, "没有选择目录");
  }
}

function clean(output: string) {
  const value = output.trim();
  if (!value) throw new ApiError(400, "没有选择目录");
  return value.replace(/[/\\]$/, "");
}
