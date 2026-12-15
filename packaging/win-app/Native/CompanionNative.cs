using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace AgentCompanionNative {
  internal sealed class UsageError : Exception {
    public UsageError(string message) : base(message) {}
  }

  internal sealed class TargetApp {
    public string OriginalPath;
    public string LaunchPath;
    public string MatchExecutablePath;
    public string PackageFamilyName;
    public string MatchFileName;
  }

  internal sealed class AppWindowSet {
    public List<IntPtr> All = new List<IntPtr>();
    public List<IntPtr> Visible = new List<IntPtr>();
    public List<IntPtr> ChromiumWindows = new List<IntPtr>();
    public List<IntPtr> TrayWindows = new List<IntPtr>();
  }

  internal sealed class Options {
    public string Action;
    public string AppPath;
    public Dictionary<string, string> Values = new Dictionary<string, string>(StringComparer.Ordinal);
    public bool Hidden;
    public bool Background;

    public int Pid {
      get {
        string raw;
        int value;
        return Values.TryGetValue("--pid", out raw) && int.TryParse(raw, out value) ? value : 0;
      }
    }

    public string Key {
      get {
        string raw;
        return Values.TryGetValue("--key", out raw) ? raw : "";
      }
    }

    public long MaxAgeMs {
      get {
        string raw;
        long value;
        return Values.TryGetValue("--max-age-ms", out raw) && long.TryParse(raw, out value) ? value : 30000L;
      }
    }

    public static Options Parse(string[] args) {
      var allowed = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal) {
        { "snapshot", new HashSet<string>(StringComparer.Ordinal) },
        { "watch", new HashSet<string>(StringComparer.Ordinal) },
        { "quit", new HashSet<string>(new[] { "--pid", "--key", "--mode", "--max-age-ms" }, StringComparer.Ordinal) },
        { "launch", new HashSet<string>(new[] { "--args-json", "--env-json", "--unset-env-json", "--hidden", "--background" }, StringComparer.Ordinal) },
        { "show", new HashSet<string>(new[] { "--pid", "--key" }, StringComparer.Ordinal) }
      };
      if (args == null || args.Length == 0 || !allowed.ContainsKey(args[0])) {
        throw new UsageError("unknown-action");
      }
      var opts = new Options();
      opts.Action = args[0];
      HashSet<string> flags = allowed[opts.Action];
      int index = 1;
      while (index < args.Length) {
        string flag = args[index];
        if ((flag != "--app" && !flags.Contains(flag)) || opts.Values.ContainsKey(flag)) {
          throw new UsageError("unknown-or-duplicate-option");
        }
        if (flag == "--hidden") {
          opts.Hidden = true;
          opts.Values[flag] = "true";
          index += 1;
        } else if (flag == "--background") {
          opts.Background = true;
          opts.Values[flag] = "true";
          index += 1;
        } else {
          if (index + 1 >= args.Length || string.IsNullOrEmpty(args[index + 1])) {
            throw new UsageError("missing-option-value");
          }
          opts.Values[flag] = args[index + 1];
          index += 2;
        }
      }
      string appPath;
      if (!opts.Values.TryGetValue("--app", out appPath) || !IsAbsoluteWindowsPath(appPath)) {
        throw new UsageError("absolute-app-path-required");
      }
      opts.AppPath = NormalizePath(appPath);
      if (opts.Action == "quit" || opts.Action == "show") {
        if (opts.Pid <= 0 || string.IsNullOrEmpty(opts.Key)) throw new UsageError("pid-and-key-required");
      }
      if (opts.Action == "quit") {
        string mode;
        if (!opts.Values.TryGetValue("--mode", out mode) || (mode != "fresh" && mode != "user")) {
          throw new UsageError("invalid-quit-options");
        }
        string rawAge;
        long age;
        if (opts.Values.TryGetValue("--max-age-ms", out rawAge) && (!long.TryParse(rawAge, out age) || age < 0)) {
          throw new UsageError("invalid-quit-options");
        }
      }
      return opts;
    }

    private static bool IsAbsoluteWindowsPath(string path) {
      if (string.IsNullOrEmpty(path)) return false;
      if (path.StartsWith("\\\\", StringComparison.Ordinal) && path.Length > 2) return true;
      return path.Length >= 3 && char.IsLetter(path[0]) && path[1] == ':' && (path[2] == '\\' || path[2] == '/');
    }

    public static string NormalizePath(string path) {
      if (string.IsNullOrEmpty(path)) return "";
      string full = Path.GetFullPath(path);
      if (full.StartsWith("\\\\?\\", StringComparison.Ordinal)) full = full.Substring(4);
      return full.TrimEnd('\\');
    }
  }

  internal static class Win32 {
    public const uint PROCESS_QUERY_INFORMATION = 0x0400;
    public const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
    public const uint PROCESS_VM_READ = 0x0010;
    public const uint SYNCHRONIZE = 0x00100000;
    public const uint TH32CS_SNAPPROCESS = 0x00000002;
    public const uint FSCTL_GET_REPARSE_POINT = 0x000900A8;
    public const uint IO_REPARSE_TAG_APPEXECLINK = 0x8000001B;
    public const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
    public const uint FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
    public const uint CREATE_UNICODE_ENVIRONMENT = 0x00000400;
    public const uint NORMAL_PRIORITY_CLASS = 0x00000020;
    public const uint CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
    public const int ERROR_ACCESS_DENIED = 5;
    public const uint STARTF_USESHOWWINDOW = 0x00000001;
    public const short SW_HIDE = 0;
    public const short SW_SHOWNORMAL = 1;
    public const short SW_SHOWNOACTIVATE = 4;
    public const short SW_SHOW = 5;
    public const short SW_SHOWMINNOACTIVE = 7;
    public const short SW_RESTORE = 9;
    public const uint WM_CLOSE = 0x0010;
    public const uint WM_QUERYENDSESSION = 0x0011;
    public const uint WM_ENDSESSION = 0x0016;
    public const int ENDSESSION_CLOSEAPP = 0x00000001;
    public const uint SMTO_ABORTIFHUNG = 0x0002;
    public const int GWL_STYLE = -16;
    public const int GWL_EXSTYLE = -20;
    public const int WS_CAPTION = 0x00C00000;
    public const int WS_SYSMENU = 0x00080000;
    public const int WS_THICKFRAME = 0x00040000;
    public const int WS_EX_TOOLWINDOW = 0x00000080;
    public const int WS_EX_NOACTIVATE = 0x08000000;
    public const uint GW_OWNER = 4;
    public const uint MEM_COMMIT = 0x1000;
    public const int ERROR_INSUFFICIENT_BUFFER = 122;
    public const int APPMODEL_ERROR_NO_PACKAGE = 15700;

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct PROCESSENTRY32W {
      public uint dwSize;
      public uint cntUsage;
      public uint th32ProcessID;
      public IntPtr th32DefaultHeapID;
      public uint th32ModuleID;
      public uint cntThreads;
      public uint th32ParentProcessID;
      public int pcPriClassBase;
      public uint dwFlags;
      [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
      public string szExeFile;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_BASIC_INFORMATION {
      public IntPtr Reserved1;
      public IntPtr PebBaseAddress;
      public IntPtr Reserved2_0;
      public IntPtr Reserved2_1;
      public IntPtr UniqueProcessId;
      public IntPtr Reserved3;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MEMORY_BASIC_INFORMATION {
      public IntPtr BaseAddress;
      public IntPtr AllocationBase;
      public uint AllocationProtect;
      public IntPtr RegionSize;
      public uint State;
      public uint Protect;
      public uint Type;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct LASTINPUTINFO {
      public uint cbSize;
      public uint dwTime;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT {
      public int Left;
      public int Top;
      public int Right;
      public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFOW {
      public int cb;
      public string lpReserved;
      public string lpDesktop;
      public string lpTitle;
      public int dwX;
      public int dwY;
      public int dwXSize;
      public int dwYSize;
      public int dwXCountChars;
      public int dwYCountChars;
      public int dwFillAttribute;
      public uint dwFlags;
      public short wShowWindow;
      public short cbReserved2;
      public IntPtr lpReserved2;
      public IntPtr hStdInput;
      public IntPtr hStdOutput;
      public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
      public IntPtr hProcess;
      public IntPtr hThread;
      public int dwProcessId;
      public int dwThreadId;
    }

    public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
    public delegate bool ConsoleCtrlDelegate(uint ctrlType);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool Process32FirstW(IntPtr snapshot, ref PROCESSENTRY32W entry);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool Process32NextW(IntPtr snapshot, ref PROCESSENTRY32W entry);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr OpenProcess(uint access, bool inherit, int pid);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr handle);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool QueryFullProcessImageNameW(IntPtr hProcess, uint flags, StringBuilder buffer, ref uint size);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetProcessTimes(IntPtr hProcess, out long creation, out long exit, out long kernel, out long user);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool ReadProcessMemory(IntPtr hProcess, IntPtr baseAddress, byte[] buffer, IntPtr size, out IntPtr bytesRead);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr VirtualQueryEx(IntPtr hProcess, IntPtr address, out MEMORY_BASIC_INFORMATION mbi, IntPtr length);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool DeviceIoControl(IntPtr handle, uint code, IntPtr inBuf, uint inSize, byte[] outBuf, uint outSize, out uint returned, IntPtr overlapped);

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern bool CreateProcessW(
      string applicationName,
      StringBuilder commandLine,
      IntPtr processAttributes,
      IntPtr threadAttributes,
      bool inheritHandles,
      uint creationFlags,
      IntPtr environment,
      string currentDirectory,
      ref STARTUPINFOW startupInfo,
      out PROCESS_INFORMATION processInformation);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetPackageFamilyName(IntPtr hProcess, ref uint packageFamilyNameLength, StringBuilder packageFamilyName);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool SetConsoleCtrlHandler(ConsoleCtrlDelegate handler, bool add);

    [DllImport("ntdll.dll")]
    public static extern int NtQueryInformationProcess(IntPtr hProcess, int infoClass, ref PROCESS_BASIC_INFORMATION pbi, int len, out int returned);

    [DllImport("shell32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr CommandLineToArgvW(string lpCmdLine, out int pNumArgs);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern IntPtr LocalFree(IntPtr hMem);

    [DllImport("user32.dll")]
    public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hwnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetClassNameW(IntPtr hwnd, StringBuilder buffer, int maxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int GetWindowTextLengthW(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern IntPtr GetWindow(IntPtr hwnd, uint cmd);

    [DllImport("user32.dll")]
    public static extern int GetWindowLongW(IntPtr hwnd, int index);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern bool GetLastInputInfo(ref LASTINPUTINFO info);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    public static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam, uint flags, uint timeoutMs, out IntPtr result);

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hwnd, short nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool BringWindowToTop(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hwnd);

    [DllImport("user32.dll")]
    public static extern bool AllowSetForegroundWindow(int processId);

    [DllImport("user32.dll")]
    public static extern uint WaitForInputIdle(IntPtr hProcess, uint milliseconds);
  }

  public static class Program {
    private const string Version = "0.0.2";
    private const long EpochFileTime = 116444736000000000L;
    private static readonly object StdoutLock = new object();

    private static readonly HashSet<string> IgnoredWindowClasses = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
      "IME", "Default IME", "MSCTFIME UI", "CicMarshalWndClass", "CicLoaderWndClass", "CiceroUIWndFrame",
      "tooltips_class32", "Touch Tooltip Window", "GDI+ Hook Window Class",
      "OleMainThreadWndClass", "MS_WebcheckMonitor", "DummyDWMListenerWindow",
      "EdgeUiInputTopWndClass", "ApplicationFrameInputSinkWindow",
      "UAC_InputIndicatorOverlayWnd", "UAC Input Indicator",
      "Chrome_WidgetWin_0", "Chrome_SystemMessageWindow", "Chrome_MessageWindow",
      "Chrome_RenderWidgetHostHWND", "Chrome_StatusTrayWindow", "Base_PowerMessageWindow",
      "WorkerW", "DDEMLEvent", "DDEMLMom"
    };

    private static bool IsTrayWindowClass(string className) {
      if (string.IsNullOrEmpty(className)) return false;
      return className.IndexOf("NotifyIcon", StringComparison.OrdinalIgnoreCase) >= 0
        || className.IndexOf("TrayIcon", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    private static void Emit(Dictionary<string, object> payload) {
      var sb = new StringBuilder(256);
      WriteJson(sb, payload);
      sb.Append('\n');
      lock (StdoutLock) {
        Console.Out.Write(sb.ToString());
        Console.Out.Flush();
      }
    }

    private static void WriteJson(StringBuilder sb, object value) {
      if (value == null) {
        sb.Append("null");
        return;
      }
      if (value is bool) {
        sb.Append((bool)value ? "true" : "false");
        return;
      }
      if (value is int || value is long || value is uint || value is ulong) {
        sb.Append(Convert.ToString(value, System.Globalization.CultureInfo.InvariantCulture));
        return;
      }
      if (value is double) {
        double d = (double)value;
        if (double.IsNaN(d) || double.IsInfinity(d)) sb.Append("0");
        else sb.Append(d.ToString("R", System.Globalization.CultureInfo.InvariantCulture));
        return;
      }
      var s = value as string;
      if (s != null) {
        WriteJsonString(sb, s);
        return;
      }
      var dict = value as IDictionary<string, object>;
      if (dict != null) {
        var keys = new List<string>(dict.Keys);
        keys.Sort(StringComparer.Ordinal);
        sb.Append('{');
        for (int i = 0; i < keys.Count; i++) {
          if (i > 0) sb.Append(',');
          WriteJsonString(sb, keys[i]);
          sb.Append(':');
          WriteJson(sb, dict[keys[i]]);
        }
        sb.Append('}');
        return;
      }
      var enumerable = value as IEnumerable;
      if (enumerable != null) {
        sb.Append('[');
        bool first = true;
        foreach (object item in enumerable) {
          if (!first) sb.Append(',');
          first = false;
          WriteJson(sb, item);
        }
        sb.Append(']');
        return;
      }
      WriteJsonString(sb, value.ToString());
    }

    private static void WriteJsonString(StringBuilder sb, string value) {
      sb.Append('"');
      for (int i = 0; i < value.Length; i++) {
        char c = value[i];
        switch (c) {
          case '"': sb.Append("\\\""); break;
          case '\\': sb.Append("\\\\"); break;
          case '\b': sb.Append("\\b"); break;
          case '\f': sb.Append("\\f"); break;
          case '\n': sb.Append("\\n"); break;
          case '\r': sb.Append("\\r"); break;
          case '\t': sb.Append("\\t"); break;
          default:
            if (c < 0x20) sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
            break;
        }
      }
      sb.Append('"');
    }

    private static long NowMs() {
      return (DateTime.UtcNow.ToFileTimeUtc() - EpochFileTime) / 10000L;
    }

    private static TargetApp ResolveTarget(string appPath) {
      string normalized = Options.NormalizePath(appPath);
      var target = new TargetApp();
      target.OriginalPath = normalized;
      target.LaunchPath = normalized;
      target.MatchExecutablePath = normalized;
      target.MatchFileName = Path.GetFileName(normalized);
      TryReadAppExecAlias(normalized, target);
      return target;
    }

    // 解析 Windows MSIX AppExecutionAlias（如 %LOCALAPPDATA%\Microsoft\WindowsApps\chatgpt-desktop.exe），
    // 拿到包族名与当前版本实际可执行文件路径，避免商店自动升级后版本目录名变化导致失联。
    private static void TryReadAppExecAlias(string path, TargetApp target) {
      IntPtr handle = Win32.CreateFileW(path, 0, 7, IntPtr.Zero, 3, Win32.FILE_FLAG_BACKUP_SEMANTICS | Win32.FILE_FLAG_OPEN_REPARSE_POINT, IntPtr.Zero);
      if (handle == IntPtr.Zero || handle == new IntPtr(-1)) return;
      try {
        byte[] buffer = new byte[16384];
        uint returned;
        if (!Win32.DeviceIoControl(handle, Win32.FSCTL_GET_REPARSE_POINT, IntPtr.Zero, 0, buffer, (uint)buffer.Length, out returned, IntPtr.Zero)) {
          return;
        }
        if (returned < 12) return;
        uint tag = BitConverter.ToUInt32(buffer, 0);
        if (tag != Win32.IO_REPARSE_TAG_APPEXECLINK) return;
        string payload = Encoding.Unicode.GetString(buffer, 12, (int)returned - 12);
        string[] parts = payload.Split(new[] { '\0' }, StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length >= 3) {
          target.PackageFamilyName = parts[0];
          target.MatchExecutablePath = Options.NormalizePath(parts[2]);
          target.MatchFileName = Path.GetFileName(target.MatchExecutablePath);
        }
      } catch {
        // 非重解析点或无权读取时回退直接路径匹配。
      } finally {
        Win32.CloseHandle(handle);
      }
    }

    private static string GetProcessImagePath(IntPtr hProcess) {
      uint size = 1024;
      var sb = new StringBuilder((int)size);
      if (!Win32.QueryFullProcessImageNameW(hProcess, 0, sb, ref size)) return null;
      return Options.NormalizePath(sb.ToString(0, (int)size));
    }

    private static string GetProcessPackageFamilyName(IntPtr hProcess) {
      try {
        uint length = 0;
        int rc = Win32.GetPackageFamilyName(hProcess, ref length, null);
        if (rc != Win32.ERROR_INSUFFICIENT_BUFFER || length == 0) return null;
        var sb = new StringBuilder((int)length);
        rc = Win32.GetPackageFamilyName(hProcess, ref length, sb);
        return rc == 0 ? sb.ToString() : null;
      } catch {
        return null;
      }
    }

    private static bool ProcessIsStillRunning(IntPtr hProcess) {
      uint code;
      return Win32.GetExitCodeProcess(hProcess, out code) && code == 259; // STILL_ACTIVE
    }

    private static bool MatchesTarget(IntPtr hProcess, string imagePath, TargetApp target) {
      if (string.IsNullOrEmpty(imagePath)) return false;
      if (string.Equals(imagePath, target.MatchExecutablePath, StringComparison.OrdinalIgnoreCase)) return true;
      if (string.Equals(imagePath, target.OriginalPath, StringComparison.OrdinalIgnoreCase)) return true;
      if (!string.IsNullOrEmpty(target.PackageFamilyName)) {
        string pfn = GetProcessPackageFamilyName(hProcess);
        if (string.Equals(pfn, target.PackageFamilyName, StringComparison.OrdinalIgnoreCase)
          && string.Equals(Path.GetFileName(imagePath), target.MatchFileName, StringComparison.OrdinalIgnoreCase)) {
          return true;
        }
      }
      return false;
    }

    private static long? GetProcessCreationTimeMs(IntPtr hProcess) {
      long creation, exit, kernel, user;
      if (!Win32.GetProcessTimes(hProcess, out creation, out exit, out kernel, out user)) return null;
      if (creation < EpochFileTime) return null;
      return (creation - EpochFileTime) / 10000L;
    }

    private static bool ReadMemorySafe(IntPtr hProcess, IntPtr address, byte[] buffer, int length) {
      IntPtr read;
      return Win32.ReadProcessMemory(hProcess, address, buffer, new IntPtr(length), out read) && read.ToInt64() == length;
    }

    private static bool TryReadPeb(IntPtr hProcess, out string commandLine, out bool runAsNode) {
      commandLine = null;
      runAsNode = false;
      if (IntPtr.Size != 8) return false;
      var pbi = new Win32.PROCESS_BASIC_INFORMATION();
      int retLen;
      if (Win32.NtQueryInformationProcess(hProcess, 0, ref pbi, Marshal.SizeOf(pbi), out retLen) != 0) return false;
      if (pbi.PebBaseAddress == IntPtr.Zero) return false;

      byte[] ptrBuf = new byte[8];
      if (!ReadMemorySafe(hProcess, new IntPtr(pbi.PebBaseAddress.ToInt64() + 0x20), ptrBuf, 8)) return false;
      long processParams = BitConverter.ToInt64(ptrBuf, 0);
      if (processParams == 0) return false;

      // RTL_USER_PROCESS_PARAMETERS (x64): CommandLine UNICODE_STRING 位于 0x70，Environment 指针位于 0x80，EnvironmentSize 位于 0x3F0。
      byte[] usBuf = new byte[16];
      if (!ReadMemorySafe(hProcess, new IntPtr(processParams + 0x70), usBuf, 16)) return false;
      ushort cmdLen = BitConverter.ToUInt16(usBuf, 0);
      long cmdPtr = BitConverter.ToInt64(usBuf, 8);
      if (cmdLen == 0 || cmdPtr == 0) {
        commandLine = "";
      } else {
        byte[] cmdBytes = new byte[cmdLen];
        if (!ReadMemorySafe(hProcess, new IntPtr(cmdPtr), cmdBytes, cmdLen)) return false;
        commandLine = Encoding.Unicode.GetString(cmdBytes);
      }

      // 检测 ELECTRON_RUN_AS_NODE=1（如 Antigravity 的 Node sidecar 子进程使用同一主 exe），避免误判为多实例。
      byte[] envPtrBuf = new byte[8];
      if (ReadMemorySafe(hProcess, new IntPtr(processParams + 0x80), envPtrBuf, 8)) {
        long envPtr = BitConverter.ToInt64(envPtrBuf, 0);
        if (envPtr != 0) {
          long toRead = 65536;
          byte[] envSizeBuf = new byte[8];
          if (ReadMemorySafe(hProcess, new IntPtr(processParams + 0x3F0), envSizeBuf, 8)) {
            long size = BitConverter.ToInt64(envSizeBuf, 0);
            if (size > 0 && size < 2 * 1024 * 1024) toRead = size;
          }
          Win32.MEMORY_BASIC_INFORMATION mbi;
          if (Win32.VirtualQueryEx(hProcess, new IntPtr(envPtr), out mbi, new IntPtr(Marshal.SizeOf(typeof(Win32.MEMORY_BASIC_INFORMATION)))) != IntPtr.Zero
            && mbi.State == Win32.MEM_COMMIT) {
            long regionLeft = (mbi.BaseAddress.ToInt64() + mbi.RegionSize.ToInt64()) - envPtr;
            if (regionLeft > 0) toRead = Math.Min(toRead, regionLeft);
          }
          toRead = Math.Min(toRead, 524288);
          if (toRead >= 4) {
            byte[] envBuf = new byte[toRead];
            IntPtr envRead;
            if (Win32.ReadProcessMemory(hProcess, new IntPtr(envPtr), envBuf, new IntPtr(envBuf.Length), out envRead) && envRead.ToInt64() >= 4) {
              string envText = Encoding.Unicode.GetString(envBuf, 0, (int)envRead.ToInt64());
              if (HasEnvTruthy(envText, "ELECTRON_RUN_AS_NODE")) runAsNode = true;
            }
          }
        }
      }
      return true;
    }

    private static bool HasEnvTruthy(string envBlock, string key) {
      string prefix = key + "=";
      int pos = 0;
      while (pos < envBlock.Length) {
        int end = envBlock.IndexOf('\0', pos);
        if (end <= pos) break;
        string entry = envBlock.Substring(pos, end - pos);
        if (entry.StartsWith(prefix, StringComparison.OrdinalIgnoreCase)) {
          string val = entry.Substring(prefix.Length).Trim();
          return val.Length > 0 && val != "0" && !string.Equals(val, "false", StringComparison.OrdinalIgnoreCase);
        }
        pos = end + 1;
      }
      return false;
    }

    private static string[] SplitCommandLine(string commandLine) {
      if (string.IsNullOrWhiteSpace(commandLine)) return new string[0];
      int argc;
      IntPtr argvPtr = Win32.CommandLineToArgvW(commandLine, out argc);
      if (argvPtr == IntPtr.Zero) return null;
      try {
        if (argc <= 1) return new string[0];
        string[] result = new string[argc - 1];
        for (int i = 1; i < argc; i++) {
          IntPtr ptr = Marshal.ReadIntPtr(argvPtr, i * IntPtr.Size);
          result[i - 1] = Marshal.PtrToStringUni(ptr) ?? "";
        }
        return result;
      } finally {
        Win32.LocalFree(argvPtr);
      }
    }

    private static bool IsChromiumHelperArgs(string[] args) {
      if (args == null) return false;
      for (int i = 0; i < args.Length; i++) {
        string arg = args[i];
        if (string.Equals(arg, "--type", StringComparison.Ordinal)
          || arg.StartsWith("--type=", StringComparison.Ordinal)
          || string.Equals(arg, "--import", StringComparison.Ordinal)
          || arg.StartsWith("--import=", StringComparison.Ordinal)
          || string.Equals(arg, "--bootstrap-fd", StringComparison.Ordinal)
          || arg.StartsWith("--bootstrap-fd=", StringComparison.Ordinal)) {
          return true;
        }
        string normalized = arg.Replace('\\', '/');
        if (normalized.IndexOf("apps/server/dist/bin.mjs", StringComparison.OrdinalIgnoreCase) >= 0
          || normalized.IndexOf("compileCache.cjs", StringComparison.OrdinalIgnoreCase) >= 0
          || arg.IndexOf("ELECTRON_RUN_AS_NODE", StringComparison.OrdinalIgnoreCase) >= 0) {
          return true;
        }
      }
      return false;
    }

    private static AppWindowSet InspectAppWindows(int pid) {
      var result = new AppWindowSet();
      Win32.EnumWindows(delegate(IntPtr hwnd, IntPtr lParam) {
        uint ownerPid;
        Win32.GetWindowThreadProcessId(hwnd, out ownerPid);
        if (ownerPid != (uint)pid) return true;
        var cls = new StringBuilder(128);
        Win32.GetClassNameW(hwnd, cls, cls.Capacity);
        string className = cls.ToString();
        if (IsTrayWindowClass(className)) {
          result.TrayWindows.Add(hwnd);
          return true;
        }
        if (Win32.GetWindow(hwnd, Win32.GW_OWNER) != IntPtr.Zero) return true;
        if (IgnoredWindowClasses.Contains(className)) return true;
        int exStyle = Win32.GetWindowLongW(hwnd, Win32.GWL_EXSTYLE);
        if ((exStyle & (Win32.WS_EX_TOOLWINDOW | Win32.WS_EX_NOACTIVATE)) != 0) return true;
        bool iconic = Win32.IsIconic(hwnd);
        if (!iconic) {
          Win32.RECT rect;
          if (!Win32.GetWindowRect(hwnd, out rect)) return true;
          if ((rect.Right - rect.Left) < 100 || (rect.Bottom - rect.Top) < 80) return true;
        }
        int style = Win32.GetWindowLongW(hwnd, Win32.GWL_STYLE);
        bool visible = Win32.IsWindowVisible(hwnd);
        bool hasFrame = (style & (Win32.WS_CAPTION | Win32.WS_SYSMENU | Win32.WS_THICKFRAME)) != 0;
        bool isChromiumMain = string.Equals(className, "Chrome_WidgetWin_1", StringComparison.OrdinalIgnoreCase);
        if (visible || hasFrame || isChromiumMain) {
          result.All.Add(hwnd);
          if (visible) result.Visible.Add(hwnd);
          if (isChromiumMain) result.ChromiumWindows.Add(hwnd);
        }
        return true;
      }, IntPtr.Zero);
      return result;
    }

    private static bool IsFinishedLaunching(AppWindowSet winSet, long launchedAtMs, long nowMs, bool allowHiddenChromium) {
      if (winSet.Visible.Count > 0) return true;
      if (winSet.ChromiumWindows.Count > 0) {
        // Electron/Chromium 应用常先以 show:false 创建 Chrome_WidgetWin_1，待就绪后再显示；
        // 外部监测时等主窗口真正可见（或托盘常驻满 3 秒），避免过早发 WM_CLOSE 或误判前后台。
        // 仅在 Companion 主动 --hidden 重开时允许直接接受已创建的隐藏 Chrome_WidgetWin_1。
        if (allowHiddenChromium) return true;
        if (winSet.TrayWindows.Count > 0 && (nowMs - launchedAtMs) >= 3000L) return true;
        return false;
      }
      if (winSet.All.Count > 0) return true;
      if (winSet.TrayWindows.Count > 0 && (nowMs - launchedAtMs) >= 3000L) return true;
      return false;
    }

    private static AppInstance InspectProcess(int pid, TargetApp target) {
      return InspectProcess(pid, target, false);
    }

    private static AppInstance InspectProcess(int pid, TargetApp target, bool allowHiddenChromium) {
      IntPtr hProcess = Win32.OpenProcess(Win32.PROCESS_QUERY_INFORMATION | Win32.PROCESS_VM_READ, false, pid);
      bool limited = false;
      if (hProcess == IntPtr.Zero) {
        hProcess = Win32.OpenProcess(Win32.PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
        limited = true;
      }
      if (hProcess == IntPtr.Zero) return null;
      try {
        if (!ProcessIsStillRunning(hProcess)) return null;
        string imagePath = GetProcessImagePath(hProcess);
        if (!MatchesTarget(hProcess, imagePath, target)) return null;
        long? createdAt = GetProcessCreationTimeMs(hProcess);
        if (!createdAt.HasValue) return null;

        string[] arguments = null;
        if (!limited) {
          string cmdLine;
          bool runAsNode;
          if (TryReadPeb(hProcess, out cmdLine, out runAsNode)) {
            if (runAsNode) return null;
            arguments = SplitCommandLine(cmdLine);
            if (IsChromiumHelperArgs(arguments)) return null;
          }
        }
        // 二次核验，防止进程在读取期间退出并复用 PID。
        long? verifyCreated = GetProcessCreationTimeMs(hProcess);
        if (!verifyCreated.HasValue || verifyCreated.Value != createdAt.Value || !ProcessIsStillRunning(hProcess)) return null;

        long nowMs = NowMs();
        AppWindowSet winSet = InspectAppWindows(pid);
        var inst = new AppInstance();
        inst.Pid = pid;
        inst.LaunchedAt = createdAt.Value;
        inst.FinishedLaunching = IsFinishedLaunching(winSet, createdAt.Value, nowMs, allowHiddenChromium);
        inst.Arguments = arguments;
        return inst;
      } finally {
        Win32.CloseHandle(hProcess);
      }
    }

    private static List<AppInstance> TargetApps(TargetApp target) {
      var list = new List<AppInstance>();
      IntPtr snap = Win32.CreateToolhelp32Snapshot(Win32.TH32CS_SNAPPROCESS, 0);
      if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return list;
      try {
        var entry = new Win32.PROCESSENTRY32W();
        entry.dwSize = (uint)Marshal.SizeOf(typeof(Win32.PROCESSENTRY32W));
        if (!Win32.Process32FirstW(snap, ref entry)) return list;
        string expectedName = target.MatchFileName;
        string originalName = Path.GetFileName(target.OriginalPath);
        do {
          if (entry.th32ProcessID == 0) continue;
          if (!string.Equals(entry.szExeFile, expectedName, StringComparison.OrdinalIgnoreCase)
            && !string.Equals(entry.szExeFile, originalName, StringComparison.OrdinalIgnoreCase)) {
            continue;
          }
          AppInstance inst = InspectProcess((int)entry.th32ProcessID, target);
          if (inst != null) list.Add(inst);
        } while (Win32.Process32NextW(snap, ref entry));
      } finally {
        Win32.CloseHandle(snap);
      }
      list.Sort(delegate(AppInstance a, AppInstance b) { return a.Pid.CompareTo(b.Pid); });
      return list;
    }

    private static InputState ReadInputState() {
      int frontmostPid = 0;
      IntPtr fg = Win32.GetForegroundWindow();
      if (fg != IntPtr.Zero) {
        uint pid;
        Win32.GetWindowThreadProcessId(fg, out pid);
        frontmostPid = (int)pid;
      }
      double idleMs = 0;
      var lii = new Win32.LASTINPUTINFO();
      lii.cbSize = (uint)Marshal.SizeOf(typeof(Win32.LASTINPUTINFO));
      if (Win32.GetLastInputInfo(ref lii)) {
        uint elapsed = unchecked((uint)Environment.TickCount - lii.dwTime);
        idleMs = elapsed;
      }
      var state = new InputState();
      state.FrontmostPid = frontmostPid;
      state.InputStamp = "0:0:0:0:0";
      state.InputIdleMs = idleMs;
      state.Now = NowMs();
      return state;
    }

    private static Dictionary<string, object> InstanceJson(AppInstance inst) {
      var d = new Dictionary<string, object>();
      d["pid"] = inst.Pid;
      d["key"] = inst.Key;
      d["launchedAt"] = inst.LaunchedAt;
      d["finishedLaunching"] = inst.FinishedLaunching;
      d["arguments"] = inst.Arguments;
      return d;
    }

    private static Dictionary<string, object> Snapshot(TargetApp target) {
      List<AppInstance> apps = TargetApps(target);
      var appJson = new List<object>(apps.Count);
      for (int i = 0; i < apps.Count; i++) appJson.Add(InstanceJson(apps[i]));
      InputState input = ReadInputState();
      var result = new Dictionary<string, object>();
      result["apps"] = appJson;
      result["frontmostPid"] = input.FrontmostPid;
      result["inputStamp"] = input.InputStamp;
      result["inputIdleMs"] = input.InputIdleMs;
      result["now"] = input.Now;
      return result;
    }

    private static bool IsTargetStillRunning(int pid, string key, TargetApp target) {
      AppInstance check = InspectProcess(pid, target, true);
      return check != null && string.Equals(check.Key, key, StringComparison.Ordinal);
    }

    private static Dictionary<string, object> QuitApp(Options options, TargetApp target) {
      AppInstance current = InspectProcess(options.Pid, target);
      string refusal = NativeGuards.QuitRefusal(current, options.Key, options.Values["--mode"], options.MaxAgeMs, ReadInputState());
      if (refusal != null) {
        var denied = new Dictionary<string, object>();
        denied["accepted"] = false;
        denied["reason"] = refusal;
        return denied;
      }
      AppWindowSet winSet = InspectAppWindows(options.Pid);
      if (winSet.All.Count == 0 && winSet.TrayWindows.Count == 0) {
        var none = new Dictionary<string, object>();
        none["accepted"] = false;
        none["reason"] = "terminate-refused";
        return none;
      }
      bool sent = false;
      if (winSet.TrayWindows.Count > 0) {
        // 带系统托盘的 Electron 应用（如 ChatGPT/Codex Windows 版）会拦截 WM_CLOSE 隐藏到托盘；
        // 使用 Windows Restart Manager 标准温和退出消息（WM_QUERYENDSESSION + WM_ENDSESSION），
        // 触发 Electron 原生退出流程，若应用拒绝退出则尊重拒绝，绝不强杀。
        List<IntPtr> endTargets = winSet.ChromiumWindows.Count > 0 ? winSet.ChromiumWindows
          : (winSet.All.Count > 0 ? winSet.All : winSet.TrayWindows);
        var consented = new List<IntPtr>();
        for (int i = 0; i < endTargets.Count; i++) {
          IntPtr queryResult;
          IntPtr ok = Win32.SendMessageTimeoutW(
            endTargets[i], Win32.WM_QUERYENDSESSION, IntPtr.Zero, new IntPtr(Win32.ENDSESSION_CLOSEAPP),
            Win32.SMTO_ABORTIFHUNG, 2000, out queryResult);
          if (ok != IntPtr.Zero && queryResult == IntPtr.Zero) {
            var vetoed = new Dictionary<string, object>();
            vetoed["accepted"] = false;
            vetoed["reason"] = "terminate-refused";
            return vetoed;
          }
          if (ok != IntPtr.Zero) consented.Add(endTargets[i]);
        }
        for (int i = 0; i < consented.Count; i++) {
          IntPtr endResult;
          IntPtr ok = Win32.SendMessageTimeoutW(
            consented[i], Win32.WM_ENDSESSION, new IntPtr(1), new IntPtr(Win32.ENDSESSION_CLOSEAPP),
            Win32.SMTO_ABORTIFHUNG, 2000, out endResult);
          if (ok != IntPtr.Zero) {
            sent = true;
          } else {
            // Electron 在 WM_ENDSESSION 处理中会同步退出进程，导致 SendMessageTimeoutW 返回 0；
            // 核验目标进程已退出即可视为成功受理。
            for (int retry = 0; retry < 8; retry++) {
              if (!IsTargetStillRunning(options.Pid, options.Key, target)) {
                sent = true;
                break;
              }
              Thread.Sleep(25);
            }
            if (sent) break;
          }
        }
      } else {
        for (int i = 0; i < winSet.All.Count; i++) {
          if (Win32.PostMessageW(winSet.All[i], Win32.WM_CLOSE, IntPtr.Zero, IntPtr.Zero)) sent = true;
        }
      }
      var result = new Dictionary<string, object>();
      result["accepted"] = sent;
      if (!sent) result["reason"] = "terminate-refused";
      return result;
    }

    private static Dictionary<string, object> ShowApp(Options options, TargetApp target) {
      AppInstance current = InspectProcess(options.Pid, target);
      if (current == null || !string.Equals(current.Key, options.Key, StringComparison.Ordinal)) {
        var mismatch = new Dictionary<string, object>();
        mismatch["shown"] = false;
        mismatch["reason"] = "instance-mismatch";
        return mismatch;
      }
      AppWindowSet winSet = InspectAppWindows(options.Pid);
      if (winSet.All.Count == 0) {
        var noWin = new Dictionary<string, object>();
        noWin["shown"] = false;
        noWin["reason"] = "activate-refused";
        return noWin;
      }
      List<IntPtr> toShow;
      if (winSet.Visible.Count > 0) {
        toShow = winSet.Visible;
      } else {
        var titled = new List<IntPtr>();
        for (int i = 0; i < winSet.All.Count; i++) {
          if (Win32.GetWindowTextLengthW(winSet.All[i]) > 0) titled.Add(winSet.All[i]);
        }
        toShow = titled.Count > 0 ? titled : winSet.All;
      }
      Win32.AllowSetForegroundWindow(options.Pid);
      for (int i = 0; i < toShow.Count; i++) {
        IntPtr hwnd = toShow[i];
        short cmd = Win32.IsIconic(hwnd) ? Win32.SW_RESTORE : Win32.SW_SHOW;
        Win32.ShowWindow(hwnd, cmd);
        if (!Win32.IsWindowVisible(hwnd)) {
          // 目标进程以 STARTF_USESHOWWINDOW=SW_HIDE 启动且自身尚未调过 ShowWindow 时，
          // Windows 会把首次 ShowWindow 替换为 SW_HIDE 并清除标志；补调一次确保窗口真正显示。
          Win32.ShowWindow(hwnd, cmd);
        }
        Win32.BringWindowToTop(hwnd);
        Win32.SetForegroundWindow(hwnd);
      }
      AppInstance verify = InspectProcess(options.Pid, target);
      if (verify == null || !string.Equals(verify.Key, options.Key, StringComparison.Ordinal)) {
        var mismatch = new Dictionary<string, object>();
        mismatch["shown"] = false;
        mismatch["reason"] = "instance-mismatch";
        return mismatch;
      }
      var ok = new Dictionary<string, object>();
      ok["shown"] = true;
      return ok;
    }

    private static string QuoteWindowsArg(string arg) {
      if (arg.Length == 0) return "\"\"";
      bool needsQuotes = false;
      for (int i = 0; i < arg.Length; i++) {
        char c = arg[i];
        if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\v') {
          needsQuotes = true;
          break;
        }
      }
      if (!needsQuotes) return arg;
      var sb = new StringBuilder();
      sb.Append('"');
      int backslashes = 0;
      for (int i = 0; i < arg.Length; i++) {
        char c = arg[i];
        if (c == '\\') {
          backslashes += 1;
        } else if (c == '"') {
          sb.Append('\\', backslashes * 2 + 1);
          sb.Append('"');
          backslashes = 0;
        } else {
          if (backslashes > 0) {
            sb.Append('\\', backslashes);
            backslashes = 0;
          }
          sb.Append(c);
        }
      }
      if (backslashes > 0) sb.Append('\\', backslashes * 2);
      sb.Append('"');
      return sb.ToString();
    }

    private static string BuildCommandLine(string executable, List<string> args) {
      var sb = new StringBuilder();
      sb.Append(QuoteWindowsArg(executable));
      for (int i = 0; i < args.Count; i++) {
        sb.Append(' ');
        sb.Append(QuoteWindowsArg(args[i]));
      }
      return sb.ToString();
    }

    private static bool ValidEnvKey(string key) {
      return !string.IsNullOrEmpty(key) && key.IndexOf('=') < 0 && key.IndexOf('\0') < 0;
    }

    private static List<string> ParseStringListJson(string raw, string errorCode) {
      var serializer = new JavaScriptSerializer();
      object parsed;
      try {
        parsed = serializer.DeserializeObject(raw);
      } catch {
        throw new UsageError(errorCode);
      }
      var arr = parsed as object[];
      if (arr == null) throw new UsageError(errorCode);
      var result = new List<string>(arr.Length);
      for (int i = 0; i < arr.Length; i++) {
        var item = arr[i] as string;
        if (item == null || item.IndexOf('\0') >= 0) throw new UsageError(errorCode);
        result.Add(item);
      }
      return result;
    }

    private static Dictionary<string, string> ParseEnvJson(string raw, string errorCode) {
      var serializer = new JavaScriptSerializer();
      object parsed;
      try {
        parsed = serializer.DeserializeObject(raw);
      } catch {
        throw new UsageError(errorCode);
      }
      var dict = parsed as Dictionary<string, object>;
      if (dict == null) throw new UsageError(errorCode);
      var result = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
      foreach (KeyValuePair<string, object> kv in dict) {
        var val = kv.Value as string;
        if (!ValidEnvKey(kv.Key) || val == null || val.IndexOf('\0') >= 0) throw new UsageError(errorCode);
        result[kv.Key] = val;
      }
      return result;
    }

    private static IntPtr BuildEnvironmentBlock(Dictionary<string, string> overrides, List<string> unsetKeys) {
      var merged = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
      foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables()) {
        var k = entry.Key as string;
        var v = entry.Value as string;
        // agent 自己的运行参数（AGENT_COMPANION_*）不传给宿主：macOS 上宿主由系统拉起，同样看不到它们。
        if (k != null && v != null && !k.StartsWith("AGENT_COMPANION_", StringComparison.OrdinalIgnoreCase)) merged[k] = v;
      }
      for (int i = 0; i < unsetKeys.Count; i++) {
        merged.Remove(unsetKeys[i]);
      }
      foreach (KeyValuePair<string, string> kv in overrides) {
        merged[kv.Key] = kv.Value;
      }
      var sorted = new List<string>(merged.Keys);
      sorted.Sort(StringComparer.OrdinalIgnoreCase);
      var sb = new StringBuilder();
      for (int i = 0; i < sorted.Count; i++) {
        string k = sorted[i];
        sb.Append(k).Append('=').Append(merged[k]).Append('\0');
      }
      if (sb.Length == 0) sb.Append('\0');
      sb.Append('\0');
      byte[] bytes = Encoding.Unicode.GetBytes(sb.ToString());
      IntPtr ptr = Marshal.AllocHGlobal(bytes.Length);
      Marshal.Copy(bytes, 0, ptr, bytes.Length);
      return ptr;
    }

    private static Dictionary<string, object> LaunchApp(Options options, TargetApp target) {
      string rawArgs;
      if (!options.Values.TryGetValue("--args-json", out rawArgs)) throw new UsageError("invalid-args-json");
      List<string> arguments = ParseStringListJson(rawArgs, "invalid-args-json");

      var envOverrides = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
      string rawEnv;
      if (options.Values.TryGetValue("--env-json", out rawEnv)) {
        envOverrides = ParseEnvJson(rawEnv, "invalid-env-json");
      }

      var unsetEnv = new List<string>();
      string rawUnset;
      if (options.Values.TryGetValue("--unset-env-json", out rawUnset)) {
        unsetEnv = ParseStringListJson(rawUnset, "invalid-unset-env-json");
        for (int i = 0; i < unsetEnv.Count; i++) {
          if (!ValidEnvKey(unsetEnv[i])) throw new UsageError("invalid-unset-env-json");
        }
      }
      for (int i = 0; i < unsetEnv.Count; i++) {
        if (envOverrides.ContainsKey(unsetEnv[i])) throw new UsageError("conflicting-env-keys");
      }

      if (TargetApps(target).Count > 0) {
        var already = new Dictionary<string, object>();
        already["launched"] = false;
        already["reason"] = "already-running";
        return already;
      }

      long launchStartedMs = NowMs();
      string cmdLine = BuildCommandLine(target.LaunchPath, arguments);
      var si = new Win32.STARTUPINFOW();
      si.cb = Marshal.SizeOf(typeof(Win32.STARTUPINFOW));
      if (options.Hidden) {
        si.dwFlags = Win32.STARTF_USESHOWWINDOW;
        si.wShowWindow = Win32.SW_HIDE;
      } else if (options.Background) {
        si.dwFlags = Win32.STARTF_USESHOWWINDOW;
        si.wShowWindow = Win32.SW_SHOWNOACTIVATE;
      }

      Win32.PROCESS_INFORMATION pi;
      IntPtr envBlock = BuildEnvironmentBlock(envOverrides, unsetEnv);
      bool created;
      int lastError;
      // 工作目录用宿主自己的目录，不沿用 agent 的（仓库目录），以免宿主占住它。
      string launchDir = null;
      try {
        string dir = Path.GetDirectoryName(target.LaunchPath);
        if (!string.IsNullOrEmpty(dir) && Directory.Exists(dir)) launchDir = dir;
      } catch {
        launchDir = null;
      }
      // 后台服务跑在计划任务里：显式用普通优先级（否则继承任务的低优先级），并尽量脱离任务的作业对象，
      // 让宿主的生命周期与后台服务无关；作业不允许脱离时退回普通启动。
      uint baseFlags = Win32.CREATE_UNICODE_ENVIRONMENT | Win32.NORMAL_PRIORITY_CLASS;
      try {
        // bInheritHandles=false：绝不让被启动的宿主继承 stdout 管道，避免 Node execFile 永久挂起。
        created = Win32.CreateProcessW(
          target.LaunchPath,
          new StringBuilder(cmdLine),
          IntPtr.Zero,
          IntPtr.Zero,
          false,
          baseFlags | Win32.CREATE_BREAKAWAY_FROM_JOB,
          envBlock,
          launchDir,
          ref si,
          out pi);
        lastError = Marshal.GetLastWin32Error();
        if (!created && lastError == Win32.ERROR_ACCESS_DENIED) {
          created = Win32.CreateProcessW(
            target.LaunchPath,
            new StringBuilder(cmdLine),
            IntPtr.Zero,
            IntPtr.Zero,
            false,
            baseFlags,
            envBlock,
            launchDir,
            ref si,
            out pi);
          lastError = Marshal.GetLastWin32Error();
        }
      } finally {
        Marshal.FreeHGlobal(envBlock);
      }

      if (!created) {
        var failed = new Dictionary<string, object>();
        failed["launched"] = false;
        failed["reason"] = "open-failed";
        failed["errorCode"] = lastError;
        return failed;
      }

      int spawnedPid = pi.dwProcessId;
      Win32.CloseHandle(pi.hThread);
      Win32.CloseHandle(pi.hProcess);

      var sw = Stopwatch.StartNew();
      long totalDeadlineMs = 30000;
      long finishDeadlineMs = totalDeadlineMs;
      int trackedPid = 0;
      string trackedKey = null;

      while (true) {
        long elapsed = sw.ElapsedMilliseconds;
        if (trackedPid == 0) {
          AppInstance direct = InspectProcess(spawnedPid, target, options.Hidden);
          if (direct != null) {
            trackedPid = direct.Pid;
            trackedKey = direct.Key;
            finishDeadlineMs = Math.Min(totalDeadlineMs, elapsed + 15000);
          } else {
            // MSIX AppExecutionAlias 可能是跳板，真正的主进程 PID 可能不同：按目标匹配并核对启动时间。
            List<AppInstance> found = TargetApps(target);
            for (int i = 0; i < found.Count; i++) {
              if (found[i].LaunchedAt >= launchStartedMs - 2000) {
                trackedPid = found[i].Pid;
                trackedKey = found[i].Key;
                finishDeadlineMs = Math.Min(totalDeadlineMs, elapsed + 15000);
                break;
              }
            }
          }
        }

        if (trackedPid > 0) {
          AppInstance current = InspectProcess(trackedPid, target, options.Hidden);
          if (current == null || !string.Equals(current.Key, trackedKey, StringComparison.Ordinal)) {
            var exited = new Dictionary<string, object>();
            exited["launched"] = false;
            exited["reason"] = "exited-during-launch";
            return exited;
          }
          bool hidden = options.Hidden && InspectAppWindows(trackedPid).Visible.Count == 0;
          Dictionary<string, object> ready = NativeGuards.LaunchResult(current, trackedKey, hidden, elapsed >= finishDeadlineMs);
          if (ready != null) return ready;
        }

        if (elapsed >= totalDeadlineMs) {
          var unverified = new Dictionary<string, object>();
          unverified["launched"] = false;
          unverified["reason"] = "unverified-instance";
          return unverified;
        }
        Thread.Sleep(25);
      }
    }

    private static void Watch(TargetApp target) {
      var stopEvent = new ManualResetEventSlim(false);
      Win32.ConsoleCtrlDelegate ctrlHandler = delegate(uint ctrlType) {
        stopEvent.Set();
        return true;
      };
      Win32.SetConsoleCtrlHandler(ctrlHandler, true);

      // stdin 仅作父进程存活通道：EOF 或任何意外输入都立即干净退出（exit 0）。
      var stdinThread = new Thread(delegate() {
        try {
          Stream stdin = Console.OpenStandardInput();
          byte[] buf = new byte[1];
          stdin.Read(buf, 0, 1);
        } catch {
        } finally {
          stopEvent.Set();
        }
      });
      stdinThread.IsBackground = true;
      stdinThread.Start();

      string lastSignature = null;
      var heartbeat = Stopwatch.StartNew();

      Action<bool> publish = delegate(bool changedOnly) {
        Dictionary<string, object> snap = Snapshot(target);
        var apps = (List<object>)snap["apps"];
        var sig = new StringBuilder();
        for (int i = 0; i < apps.Count; i++) {
          var app = (Dictionary<string, object>)apps[i];
          if (i > 0) sig.Append(',');
          sig.Append(app["key"]).Append(':').Append(app["finishedLaunching"]);
        }
        sig.Append(':').Append(snap["frontmostPid"]);
        string next = sig.ToString();
        if (!changedOnly || !string.Equals(next, lastSignature, StringComparison.Ordinal)) {
          Emit(snap);
          heartbeat.Restart();
        }
        lastSignature = next;
      };

      publish(false);
      while (!stopEvent.IsSet) {
        if (stopEvent.Wait(250)) break;
        bool needHeartbeat = heartbeat.ElapsedMilliseconds >= 25000;
        publish(!needHeartbeat);
      }

      GC.KeepAlive(ctrlHandler);
    }

    public static int Main(string[] args) {
      Console.OutputEncoding = new UTF8Encoding(false);
      try {
        if (args.Length == 1 && args[0] == "--version") {
          var v = new Dictionary<string, object>();
          v["version"] = Version;
          Emit(v);
          return 0;
        }
        Options options = Options.Parse(args);
        TargetApp target = ResolveTarget(options.AppPath);
        switch (options.Action) {
          case "snapshot":
            Emit(Snapshot(target));
            return 0;
          case "watch":
            Watch(target);
            return 0;
          case "quit":
            Emit(QuitApp(options, target));
            return 0;
          case "launch":
            Emit(LaunchApp(options, target));
            return 0;
          case "show":
            Emit(ShowApp(options, target));
            return 0;
          default:
            throw new UsageError("unknown-action");
        }
      } catch (UsageError error) {
        var err = new Dictionary<string, object>();
        err["error"] = error.Message;
        Emit(err);
        return 2;
      } catch {
        var err = new Dictionary<string, object>();
        err["error"] = "invalid-request";
        Emit(err);
        return 2;
      }
    }
  }
}
