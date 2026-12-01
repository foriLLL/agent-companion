using System;
using System.Collections.Generic;

namespace AgentCompanionNative {
  public sealed class AppInstance {
    public int Pid;
    public long LaunchedAt;
    public bool FinishedLaunching;
    public string[] Arguments; // null 表示无法可靠读取 argv（控制器记为 unknown，绝不接管）

    public string Key {
      get { return Pid.ToString() + ":" + LaunchedAt.ToString(); }
    }
  }

  public sealed class InputState {
    public int FrontmostPid;
    public string InputStamp;
    public double InputIdleMs;
    public long Now;
  }

  // 与 macOS NativeGuards.swift 保持完全一致的守卫语义：
  // fresh 仅允许刚启动（默认 30 秒内）、启动完成且未带调试端口的实例，不限前后台，
  // 绝不误关启动前已在运行的旧实例或外部调试实例。
  public static class NativeGuards {
    public static string QuitRefusal(AppInstance instance, string key, string mode, long maxAgeMs, InputState input) {
      if (instance == null) return "instance-mismatch";
      if (!string.Equals(instance.Key, key, StringComparison.Ordinal)) return "key-mismatch";
      if (string.Equals(mode, "user", StringComparison.Ordinal)) return null;
      if (!string.Equals(mode, "fresh", StringComparison.Ordinal)) return "invalid-mode";
      if (!instance.FinishedLaunching) return "not-finished-launching";
      if (instance.Arguments == null) return "arguments-unknown";
      for (int i = 0; i < instance.Arguments.Length; i++) {
        string arg = instance.Arguments[i];
        if (string.Equals(arg, "--remote-debugging-port", StringComparison.Ordinal)
          || arg.StartsWith("--remote-debugging-port=", StringComparison.Ordinal)) {
          return "debug-port-present";
        }
      }
      long limit = Math.Min(maxAgeMs, 30000L);
      long age = input.Now - instance.LaunchedAt;
      if (age < 0 || age > limit) return "age-out-of-range";
      return null;
    }

    public static Dictionary<string, object> LaunchResult(AppInstance current, string key, bool hidden, bool waitExpired) {
      if (current == null || !string.Equals(current.Key, key, StringComparison.Ordinal)) {
        var failed = new Dictionary<string, object>();
        failed["launched"] = false;
        failed["reason"] = "unverified-instance";
        return failed;
      }
      if (!current.FinishedLaunching && !waitExpired) return null;
      var ok = new Dictionary<string, object>();
      ok["launched"] = true;
      ok["pid"] = current.Pid;
      ok["key"] = current.Key;
      ok["finishedLaunching"] = current.FinishedLaunching;
      ok["hidden"] = hidden;
      return ok;
    }
  }
}
