using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Web.Script.Serialization;

public static class DummyAppWin {
  private const uint WM_DESTROY = 0x0002;
  private const uint WM_ACTIVATE = 0x0006;
  private const uint WM_CLOSE = 0x0010;
  private const uint WM_QUERYENDSESSION = 0x0011;
  private const uint WM_ENDSESSION = 0x0016;
  private const uint WM_WINDOWPOSCHANGED = 0x0047;
  private const uint WM_TIMER = 0x0113;
  private const uint WS_CAPTION = 0x00C00000;
  private const uint WS_OVERLAPPEDWINDOW = 0x00CF0000;
  private const uint WS_EX_NOACTIVATE = 0x08000000;
  private const uint STARTF_USESHOWWINDOW = 0x00000001;
  private const short SW_HIDE = 0;
  private const short SW_SHOWNORMAL = 1;
  private const short SW_SHOWNOACTIVATE = 4;

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct WNDCLASSEXW {
    public uint cbSize;
    public uint style;
    public WndProc lpfnWndProc;
    public int cbClsExtra;
    public int cbWndExtra;
    public IntPtr hInstance;
    public IntPtr hIcon;
    public IntPtr hCursor;
    public IntPtr hbrBackground;
    public string lpszMenuName;
    public string lpszClassName;
    public IntPtr hIconSm;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct MSG {
    public IntPtr hwnd;
    public uint message;
    public IntPtr wParam;
    public IntPtr lParam;
    public uint time;
    public int ptX;
    public int ptY;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct STARTUPINFOW {
    public int cb;
    public IntPtr lpReserved;
    public IntPtr lpDesktop;
    public IntPtr lpTitle;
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

  private delegate IntPtr WndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr GetModuleHandleW(string moduleName);

  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  private static extern void GetStartupInfoW(out STARTUPINFOW info);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern ushort RegisterClassExW(ref WNDCLASSEXW wc);

  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateWindowExW(
    uint exStyle, string className, string windowName, uint style,
    int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);

  [DllImport("user32.dll")]
  private static extern bool ShowWindow(IntPtr hwnd, short nCmdShow);

  [DllImport("user32.dll")]
  private static extern bool IsWindowVisible(IntPtr hwnd);

  [DllImport("user32.dll")]
  private static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  private static extern bool GetMessageW(out MSG msg, IntPtr hwnd, uint min, uint max);

  [DllImport("user32.dll")]
  private static extern bool TranslateMessage(ref MSG msg);

  [DllImport("user32.dll")]
  private static extern IntPtr DispatchMessageW(ref MSG msg);

  [DllImport("user32.dll")]
  private static extern IntPtr DefWindowProcW(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);

  [DllImport("user32.dll")]
  private static extern void PostQuitMessage(int exitCode);

  [DllImport("user32.dll")]
  private static extern bool DestroyWindow(IntPtr hwnd);

  [DllImport("user32.dll")]
  private static extern IntPtr SetTimer(IntPtr hwnd, IntPtr nIDEvent, uint uElapse, IntPtr lpTimerFunc);

  [DllImport("user32.dll")]
  private static extern bool KillTimer(IntPtr hwnd, IntPtr uIDEvent);

  private static bool _everActive;
  private static bool _wasVisible;
  private static bool _trayMode;
  private static bool _vetoOnce;
  private static bool _vetoedAlready;
  private static int _bootStage;
  private static IntPtr _hInst;
  private static IntPtr _hwnd;
  private static IntPtr _bootHostHwnd;
  private static string _recordPath;
  private static WndProc _mainProc;
  private static WndProc _ignoreProc;

  private static void RegisterWindowClass(string className, WndProc proc) {
    var wc = new WNDCLASSEXW();
    wc.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEXW));
    wc.lpfnWndProc = proc;
    wc.hInstance = _hInst;
    wc.lpszClassName = className;
    RegisterClassExW(ref wc);
  }

  private static IntPtr HandleIgnoreWndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam) {
    if (msg == WM_CLOSE) {
      // 模拟 Chrome_WidgetWin_0 / IME 等内部窗口：忽略 WM_CLOSE，不会触发应用退出。
      return IntPtr.Zero;
    }
    if (msg == WM_TIMER && hwnd == _bootHostHwnd) {
      int timerId = wParam.ToInt32();
      KillTimer(hwnd, wParam);
      if (timerId == 1 && _bootStage == 1) {
        _bootStage = 2;
        _hwnd = CreateWindowExW(
          0, "Chrome_WidgetWin_1", "Dummy Electron Main", WS_OVERLAPPEDWINDOW,
          120, 120, 320, 200, IntPtr.Zero, IntPtr.Zero, _hInst, IntPtr.Zero);
        WriteRecord(_recordPath, Environment.GetCommandLineArgs(), "hidden-main");
        SetTimer(_bootHostHwnd, new IntPtr(2), 700, IntPtr.Zero);
      } else if (timerId == 2 && _bootStage == 2) {
        _bootStage = 3;
        ShowWindow(_hwnd, SW_SHOWNOACTIVATE);
        _wasVisible = IsWindowVisible(_hwnd);
        WriteRecord(_recordPath, Environment.GetCommandLineArgs(), "visible-main");
      }
      return IntPtr.Zero;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
  }

  private static IntPtr HandleMainWndProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam) {
    if (msg == WM_ACTIVATE && (wParam.ToInt64() & 0xFFFF) != 0) {
      _everActive = true;
    } else if (msg == WM_WINDOWPOSCHANGED) {
      IntPtr res = DefWindowProcW(hwnd, msg, wParam, lParam);
      if (hwnd == _hwnd && !_wasVisible && IsWindowVisible(_hwnd)) {
        _wasVisible = true;
        WriteRecord(_recordPath, Environment.GetCommandLineArgs(), "shown");
      }
      return res;
    } else if (msg == WM_CLOSE) {
      if (_trayMode) {
        // 模拟带系统托盘的 Electron 应用：拦截 WM_CLOSE 隐藏到托盘而不退出。
        ShowWindow(hwnd, SW_HIDE);
        return IntPtr.Zero;
      }
      DestroyWindow(hwnd);
      return IntPtr.Zero;
    } else if (msg == WM_QUERYENDSESSION) {
      if (_trayMode && _vetoOnce && !_vetoedAlready) {
        _vetoedAlready = true;
        return IntPtr.Zero;
      }
      return new IntPtr(1);
    } else if (msg == WM_ENDSESSION) {
      if (_trayMode && wParam != IntPtr.Zero) {
        // 模拟 Electron NativeWindowViews::OnEndSession 在消息回调内同步退出进程。
        Environment.Exit(0);
      }
      return IntPtr.Zero;
    } else if (msg == WM_DESTROY) {
      PostQuitMessage(0);
      return IntPtr.Zero;
    }
    return DefWindowProcW(hwnd, msg, wParam, lParam);
  }

  private static void WriteRecord(string path, string[] cmdArgs, string stage) {
    if (string.IsNullOrEmpty(path)) return;
    var env = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (DictionaryEntry entry in Environment.GetEnvironmentVariables()) {
      var k = entry.Key as string;
      var v = entry.Value as string;
      if (k != null && v != null) env[k] = v;
    }
    bool visible = _hwnd != IntPtr.Zero && IsWindowVisible(_hwnd);
    bool active = GetForegroundWindow() == _hwnd && _hwnd != IntPtr.Zero;
    if (active) _everActive = true;
    var payload = new Dictionary<string, object>();
    payload["pid"] = Process.GetCurrentProcess().Id;
    payload["argv"] = cmdArgs;
    payload["environment"] = env;
    payload["hidden"] = _hwnd != IntPtr.Zero && !visible;
    payload["visible"] = visible;
    payload["active"] = active;
    payload["everActive"] = _everActive;
    if (!string.IsNullOrEmpty(stage)) payload["stage"] = stage;
    string json = new JavaScriptSerializer().Serialize(payload);
    string tmp = path + ".tmp";
    File.WriteAllText(tmp, json, new UTF8Encoding(false));
    if (File.Exists(path)) File.Delete(path);
    File.Move(tmp, path);
  }

  public static int Main(string[] args) {
    _recordPath = Environment.GetEnvironmentVariable("DUMMY_APP_RECORD");
    bool electronBoot = false;
    for (int i = 0; i < args.Length; i++) {
      if (args[i] == "--record" && i + 1 < args.Length) {
        _recordPath = args[i + 1];
        i += 1;
      } else if (args[i] == "--electron-boot") {
        electronBoot = true;
      } else if (args[i] == "--electron-tray") {
        _trayMode = true;
      } else if (args[i] == "--veto-once") {
        _vetoOnce = true;
      }
    }

    var si = new STARTUPINFOW();
    GetStartupInfoW(out si);
    short showCmd = (si.dwFlags & STARTF_USESHOWWINDOW) != 0 ? si.wShowWindow : SW_SHOWNORMAL;

    _hInst = GetModuleHandleW(null);
    _mainProc = HandleMainWndProc;
    _ignoreProc = HandleIgnoreWndProc;

    if (electronBoot) {
      RegisterWindowClass("Chrome_WidgetWin_0", _ignoreProc);
      RegisterWindowClass("CicLoaderWndClass", _ignoreProc);
      RegisterWindowClass("UAC_InputIndicatorOverlayWnd", _ignoreProc);
      RegisterWindowClass("Chrome_StatusTrayWindow", _ignoreProc);
      RegisterWindowClass("Chrome_WidgetWin_1", _mainProc);

      _bootHostHwnd = CreateWindowExW(
        0, "Chrome_WidgetWin_0", "C:\\Fake\\UserData", WS_OVERLAPPEDWINDOW,
        0, 0, 1200, 800, IntPtr.Zero, IntPtr.Zero, _hInst, IntPtr.Zero);
      CreateWindowExW(
        0, "CicLoaderWndClass", "", WS_CAPTION,
        0, 0, 135, 37, IntPtr.Zero, IntPtr.Zero, _hInst, IntPtr.Zero);
      IntPtr imeOverlay = CreateWindowExW(
        WS_EX_NOACTIVATE, "UAC_InputIndicatorOverlayWnd", "IME", 0,
        0, 0, 50, 50, IntPtr.Zero, IntPtr.Zero, _hInst, IntPtr.Zero);
      ShowWindow(imeOverlay, SW_SHOWNOACTIVATE);
      CreateWindowExW(
        0, "Chrome_StatusTrayWindow", "", 0,
        0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, _hInst, IntPtr.Zero);

      _bootStage = 1;
      WriteRecord(_recordPath, Environment.GetCommandLineArgs(), "early");
      SetTimer(_bootHostHwnd, new IntPtr(1), 700, IntPtr.Zero);
    } else if (_trayMode) {
      RegisterWindowClass("Chrome_WidgetWin_0", _ignoreProc);
      RegisterWindowClass("Electron_NotifyIconHostWindow", _ignoreProc);
      RegisterWindowClass("Chrome_WidgetWin_1", _mainProc);

      CreateWindowExW(
        0, "Chrome_WidgetWin_0", "C:\\Fake\\TrayUserData", WS_OVERLAPPEDWINDOW,
        0, 0, 1200, 800, IntPtr.Zero, IntPtr.Zero, _hInst, IntPtr.Zero);
      CreateWindowExW(
        0, "Electron_NotifyIconHostWindow", "", 0,
        0, 0, 0, 0, IntPtr.Zero, IntPtr.Zero, _hInst, IntPtr.Zero);
      _hwnd = CreateWindowExW(
        0, "Chrome_WidgetWin_1", "Dummy Electron Tray", WS_OVERLAPPEDWINDOW,
        100, 100, 320, 200, IntPtr.Zero, IntPtr.Zero, _hInst, IntPtr.Zero);
      if (showCmd != SW_HIDE) {
        ShowWindow(_hwnd, SW_SHOWNOACTIVATE);
        _wasVisible = IsWindowVisible(_hwnd);
      }
      WriteRecord(_recordPath, Environment.GetCommandLineArgs(), "tray-ready");
    } else {
      RegisterWindowClass("AgentCompanionDummyWindow", _mainProc);
      _hwnd = CreateWindowExW(
        0, "AgentCompanionDummyWindow", "Companion Native Dummy", WS_OVERLAPPEDWINDOW,
        100, 100, 320, 200, IntPtr.Zero, IntPtr.Zero, _hInst, IntPtr.Zero);

      if (showCmd != SW_HIDE) {
        ShowWindow(_hwnd, showCmd == SW_SHOWNOACTIVATE ? SW_SHOWNOACTIVATE : showCmd);
        _wasVisible = IsWindowVisible(_hwnd);
      }

      WriteRecord(_recordPath, Environment.GetCommandLineArgs(), null);
    }

    MSG msg;
    while (GetMessageW(out msg, IntPtr.Zero, 0, 0)) {
      TranslateMessage(ref msg);
      DispatchMessageW(ref msg);
    }
    GC.KeepAlive(_mainProc);
    GC.KeepAlive(_ignoreProc);
    return 0;
  }
}
