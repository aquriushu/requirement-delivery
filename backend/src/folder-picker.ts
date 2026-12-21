import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ApiError } from "./runtime.ts";

const run = promisify(execFile);

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env.REPO_ROOT || join(here, "..", "..");
const pickerDir = join(repoRoot, ".tools", "folder-picker");
const exePath = join(pickerDir, "FolderPicker.exe");
const sourcePath = join(pickerDir, "FolderPicker.cs");
const iconPath = join(pickerDir, "folder.ico");
const versionPath = join(pickerDir, "version.txt");
const lastFolderPath = join(repoRoot, ".run", "last-folder.txt");
const TITLE = "选择项目目录";

/** 纯 ASCII 源码，避免 csc 的编码问题。所有中文都通过 base64 从 Node 传入。 */
const CS_SOURCE = `using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class FolderPickerProgram
{
    private const uint FOS_PICKFOLDERS = 0x00000020;
    private const uint FOS_FORCEFILESYSTEM = 0x00000040;
    private const uint FOS_PATHMUSTEXIST = 0x00000800;
    private const uint SIGDN_FILESYSPATH = 0x80058000;
    private const int SW_SHOWNORMAL = 1;

    private static readonly Guid ClientGuid = new Guid("6F1C9A1E-8F3B-4C2D-9E7A-B5D4C3A29108");

    [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
    private static extern void SHCreateItemFromParsingName(
        [MarshalAs(UnmanagedType.LPWStr)] string pszPath,
        IntPtr pbc,
        ref Guid riid,
        [MarshalAs(UnmanagedType.Interface)] out IShellItem ppv);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsCallback callback, IntPtr lParam);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder name, int maxCount);

    private delegate bool EnumWindowsCallback(IntPtr hWnd, IntPtr lParam);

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

    [STAThread]
    public static int Main(string[] args)
    {
        try
        {
            if (args.Length >= 1 && args[0] == "--serve")
            {
                string title = args.Length >= 2 ? Decode(args[1]) : "Select folder";
                string line;
                while ((line = Console.In.ReadLine()) != null)
                {
                    string output;
                    try
                    {
                        string initial = Decode(line.Trim());
                        string picked = Pick(title, initial);
                        output = picked == null ? "" : Encode(picked);
                    }
                    catch (Exception ex)
                    {
                        output = "ERR:" + Encode(ex.GetType().Name + ": " + ex.Message);
                    }
                    Console.Out.WriteLine(output);
                    Console.Out.Flush();
                }
                return 0;
            }

            string direct = Pick(args.Length >= 1 ? Decode(args[0]) : "Select folder", "");
            Console.Out.WriteLine(direct == null ? "" : Encode(direct));
            Console.Out.Flush();
            return 0;
        }
        catch (Exception ex)
        {
            Console.Out.WriteLine("ERR:" + Encode(ex.GetType().Name + ": " + ex.Message));
            Console.Out.Flush();
            return 1;
        }
    }

    private static string Pick(string title, string initialDir)
    {
        IFileOpenDialog dialog = (IFileOpenDialog)new FileOpenDialogRCW();
        uint options;
        dialog.GetOptions(out options);
        dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST);
        dialog.SetTitle(title);

        Guid clientGuid = ClientGuid;
        dialog.SetClientGuid(ref clientGuid);

        string folder = initialDir;
        if (string.IsNullOrEmpty(folder) || !System.IO.Directory.Exists(folder))
        {
            folder = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        }
        if (!string.IsNullOrEmpty(folder) && System.IO.Directory.Exists(folder))
        {
            Guid iid = typeof(IShellItem).GUID;
            IShellItem item;
            SHCreateItemFromParsingName(folder, IntPtr.Zero, ref iid, out item);
            dialog.SetFolder(item);
            dialog.SetDefaultFolder(item);
        }

        IntPtr owner = GetForegroundWindow();
        Thread watcher = new Thread(delegate() { BringDialogToFront(); });
        watcher.IsBackground = true;
        watcher.Start();

        int hr = dialog.Show(owner);
        if (hr != 0) return null;

        IShellItem result;
        dialog.GetResult(out result);
        string path;
        result.GetDisplayName(SIGDN_FILESYSPATH, out path);
        return path;
    }

    private static void BringDialogToFront()
    {
        uint self = (uint)Process.GetCurrentProcess().Id;
        for (int i = 0; i < 400; i++)
        {
            IntPtr found = IntPtr.Zero;
            EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                uint pid;
                GetWindowThreadProcessId(hWnd, out pid);
                if (pid != self) return true;
                StringBuilder name = new StringBuilder(64);
                GetClassName(hWnd, name, name.Capacity);
                if (name.ToString() != "#32770") return true;
                found = hWnd;
                return false;
            }, IntPtr.Zero);

            if (found != IntPtr.Zero)
            {
                ShowWindow(found, SW_SHOWNORMAL);
                BringWindowToTop(found);
                SetForegroundWindow(found);
                return;
            }
            Thread.Sleep(25);
        }
    }

    private static string Encode(string value)
    {
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(value));
    }

    private static string Decode(string value)
    {
        if (string.IsNullOrEmpty(value)) return "";
        return Encoding.UTF8.GetString(Convert.FromBase64String(value));
    }
}
`;

function b64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function unb64(value: string): string {
  return Buffer.from(value, "base64").toString("utf8");
}

function findCsc(): string | null {
  const windir = process.env.WINDIR || process.env.SystemRoot || "C:\\Windows";
  const candidates = [
    join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(windir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** 从 explorer.exe 取文件夹图标，失败就不带图标，不影响功能。 */
async function extractIcon(): Promise<string | null> {
  if (existsSync(iconPath)) return iconPath;
  const windir = process.env.WINDIR || process.env.SystemRoot || "C:\\Windows";
  const explorer = join(windir, "explorer.exe");
  if (!existsSync(explorer)) return null;
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Drawing",
    "$i=[System.Drawing.Icon]::ExtractAssociatedIcon($env:RDW_EXPLORER)",
    "if ($i) { $s=[System.IO.File]::Create($env:RDW_ICON); $i.Save($s); $s.Close() }",
  ].join("; ");
  try {
    await run("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-Command", script], {
      windowsHide: true,
      env: { ...process.env, RDW_EXPLORER: explorer, RDW_ICON: iconPath },
    });
    return existsSync(iconPath) ? iconPath : null;
  } catch {
    return null;
  }
}

let compiled: Promise<string> | null = null;

/** 源码没变就不重编；编译只发生一次。 */
function ensureExe(): Promise<string> {
  if (compiled) return compiled;
  compiled = (async () => {
    const hash = createHash("sha256").update(CS_SOURCE, "utf8").digest("hex");
    if (existsSync(exePath) && existsSync(versionPath) && readFileSync(versionPath, "utf8").trim() === hash) {
      return exePath;
    }
    const csc = findCsc();
    if (!csc) throw new ApiError(500, "找不到 .NET Framework 的 csc.exe，无法编译选目录程序");
    mkdirSync(pickerDir, { recursive: true });
    writeFileSync(sourcePath, CS_SOURCE, "utf8");
    const icon = await extractIcon();
    const args = ["/nologo", "/target:winexe", "/platform:anycpu", `/out:${exePath}`];
    if (icon) args.push(`/win32icon:${icon}`);
    args.push(sourcePath);
    await run(csc, args, { windowsHide: true, cwd: pickerDir });
    writeFileSync(versionPath, hash, "utf8");
    return exePath;
  })().catch((error) => {
    compiled = null;
    throw error instanceof ApiError ? error : new ApiError(500, `编译选目录程序失败：${(error as Error).message}`);
  });
  return compiled;
}

let helper: ChildProcessWithoutNullStreams | null = null;
let helperBuffer = "";
let pending: ((line: string) => void) | null = null;

function startHelper(exe: string): ChildProcessWithoutNullStreams {
  const child = spawn(exe, ["--serve", b64(TITLE)], { stdio: ["pipe", "pipe", "pipe"] });
  helper = child;
  helperBuffer = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    helperBuffer += chunk;
    let index = helperBuffer.indexOf("\n");
    while (index >= 0) {
      const line = helperBuffer.slice(0, index).replace(/\r$/, "");
      helperBuffer = helperBuffer.slice(index + 1);
      const resolve = pending;
      pending = null;
      if (resolve) resolve(line);
      index = helperBuffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", () => undefined);
  child.stdin.on("error", () => undefined);
  const drop = () => {
    if (helper === child) helper = null;
    const resolve = pending;
    pending = null;
    if (resolve) resolve("");
  };
  child.on("exit", drop);
  child.on("error", drop);
  return child;
}

function requestPick(initial: string): Promise<string> {
  const child = helper;
  if (!child) return Promise.reject(new ApiError(500, "选目录进程没有启动"));
  return new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending = null;
      reject(new ApiError(500, "选目录窗口长时间没有响应"));
    }, 10 * 60 * 1000);
    pending = (line) => {
      clearTimeout(timer);
      resolve(line);
    };
    child.stdin.write(`${b64(initial)}\n`);
  });
}

/** 请求串行，连点不会弹出多个窗口。 */
let queue: Promise<unknown> = Promise.resolve();

function serialized<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function readLastFolder(): string {
  if (!existsSync(lastFolderPath)) return "";
  try {
    const value = readFileSync(lastFolderPath, "utf8").trim();
    return value && existsSync(value) ? value : "";
  } catch {
    return "";
  }
}

function writeLastFolder(value: string) {
  try {
    mkdirSync(join(repoRoot, ".run"), { recursive: true });
    writeFileSync(lastFolderPath, value, "utf8");
  } catch {
    // 记不住上次目录不影响选目录
  }
}

/** 服务启动后预热：先编译，再拉起常驻进程。 */
export async function warmWindowsPicker(): Promise<void> {
  if (process.platform !== "win32") return;
  try {
    const exe = await ensureExe();
    if (!helper) startHelper(exe);
  } catch {
    // 预热失败留给第一次点击再报错
  }
}

async function pickOnWindows(): Promise<string> {
  return serialized(async () => {
    const exe = await ensureExe();
    const child = helper ?? startHelper(exe);
    const line = await requestPick(readLastFolder());
    if (line.startsWith("ERR:")) {
      throw new ApiError(500, unb64(line.slice(4)) || "选目录失败");
    }
    if (!line.trim()) throw new ApiError(400, "没有选择目录");
    return unb64(line);
  }).catch((error) => {
    if (error instanceof ApiError) throw error;
    throw new ApiError(500, (error as Error).message || "选目录失败");
  });
}

/** 打开系统选文件夹窗口，返回目录路径。 */
export async function pickFolder(): Promise<string> {
  const platform = process.platform;
  try {
    if (platform === "win32") {
      const picked = clean(await pickOnWindows());
      writeLastFolder(picked);
      return picked;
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
    if (error instanceof ApiError) throw error;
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
