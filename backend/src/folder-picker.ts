import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ApiError } from "./runtime.ts";

const run = promisify(execFile);

/**
 * 用 IFileOpenDialog 打开资源管理器风格的目录选择器。
 * 必须 STA，否则 COM 调用会失败；这里由 powershell -Sta 保证。
 */
const WINDOWS_SCRIPT = `$ErrorActionPreference = 'Stop'
Set-Location $env:USERPROFILE
[Environment]::CurrentDirectory = $env:USERPROFILE
$code = @'
using System;
using System.Runtime.InteropServices;

public static class FolderPicker
{
    private const uint FOS_PICKFOLDERS = 0x00000020;
    private const uint FOS_FORCEFILESYSTEM = 0x00000040;
    private const uint FOS_PATHMUSTEXIST = 0x00000800;
    private const uint SIGDN_FILESYSPATH = 0x80058000;

    // 固定 GUID，让「上次位置」的持久化独立于 powershell.exe
    private static readonly Guid ClientGuid = new Guid("6F1C9A1E-8F3B-4C2D-9E7A-B5D4C3A29108");

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    private static extern void SHCreateItemFromParsingName(
        [MarshalAs(UnmanagedType.LPWStr)] string pszPath,
        IntPtr pbc,
        ref Guid riid,
        [MarshalAs(UnmanagedType.Interface)] out IShellItem ppv);

    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    private class FileOpenDialogRCW { }

    [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem
    {
        void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);
        void GetParent(out IShellItem ppsi);
        void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
        void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);
        void Compare(IShellItem psi, uint hint, out int piOrder);
    }

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileDialog
    {
        [PreserveSig]
        int Show(IntPtr parent);
        void SetFileTypes(uint cFileTypes, IntPtr rgFilterSpec);
        void SetFileTypeIndex(uint iFileType);
        void GetFileTypeIndex(out uint piFileType);
        void Advise(IntPtr pfde, out uint pdwCookie);
        void Unadvise(uint dwCookie);
        void SetOptions(uint fos);
        void GetOptions(out uint pfos);
        void SetDefaultFolder(IShellItem psi);
        void SetFolder(IShellItem psi);
        void GetFolder(out IShellItem ppsi);
        void GetCurrentSelection(out IShellItem ppsi);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
        void GetResult(out IShellItem ppsi);
        void AddPlace(IShellItem psi, int fdap);
        void SetDefaultExtension([MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);
        void Close(int hr);
        void SetClientGuid(ref Guid guid);
        void ClearClientData();
        void SetFilter(IntPtr pFilter);
    }

    [ComImport, Guid("d57c7288-d4ad-4768-be02-9d969532d960"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileOpenDialog : IFileDialog
    {
        [PreserveSig]
        int GetResults(out IntPtr ppenum);
        [PreserveSig]
        int GetSelectedItems(out IntPtr ppsai);
    }

    public static string Pick(string title)
    {
        IFileOpenDialog dialog = (IFileOpenDialog)new FileOpenDialogRCW();
        uint options;
        dialog.GetOptions(out options);
        dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
        dialog.SetTitle(title);

        // 固定 ClientGuid，让「上次位置」不继承 powershell.exe 的目录状态
        Guid clientGuid = ClientGuid;
        dialog.SetClientGuid(ref clientGuid);

        // 首次打开落在用户主目录；之后由系统记住上次选过的目录
        string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        if (!string.IsNullOrEmpty(home))
        {
            Guid iid = typeof(IShellItem).GUID;
            IShellItem folder;
            SHCreateItemFromParsingName(home, IntPtr.Zero, ref iid, out folder);
            dialog.SetDefaultFolder(folder);
        }

        int hr = dialog.Show(IntPtr.Zero);
        if (hr != 0) return null;
        IShellItem item;
        dialog.GetResult(out item);
        string path;
        item.GetDisplayName(SIGDN_FILESYSPATH, out path);
        return path;
    }
}
'@
Add-Type -TypeDefinition $code -Language CSharp
$picked = [FolderPicker]::Pick('选择项目目录')
if ($picked) { Write-Output $picked }
`;

/** 打开系统选文件夹窗口，返回目录路径。 */
export async function pickFolder(): Promise<string> {
  const platform = process.platform;
  try {
    if (platform === "win32") {
      // 脚本写到临时文件再执行，避免 -Command 的引号与中文编码问题。
      // PowerShell 5.1 按 ANSI 读 .ps1，必须带 UTF-8 BOM。
      const dir = mkdtempSync(join(tmpdir(), "delivery-pick-"));
      const scriptPath = join(dir, "pick-folder.ps1");
      writeFileSync(scriptPath, `\uFEFF${WINDOWS_SCRIPT}`, "utf8");
      try {
        const { stdout } = await run(
          "powershell",
          [
            "-NoProfile",
            "-Sta",
            "-ExecutionPolicy",
            "Bypass",
            "-WindowStyle",
            "Hidden",
            "-File",
            scriptPath,
          ],
          { windowsHide: true, cwd: homedir() },
        );
        return clean(stdout);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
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
