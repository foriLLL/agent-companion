using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace AgentCompanionRunner {
  // Windows 后台服务无窗口守护壳（/target:winexe）：
  // 1. 不弹出任何控制台黑框；
  // 2. 读取 service.json 中的程序路径、参数、环境变量与日志目录；
  // 3. 以 CREATE_NO_WINDOW 启动 agent，stdout/stderr 写入 agent.out.log / agent.err.log；
  // 4. 等价于 launchd KeepAlive.SuccessfulExit=false + ThrottleInterval=10：
  //    退出码 0 正常结束，非零退出（看门狗触发 / 异常崩溃 / 更新退出码 75）等待 10 秒后自动重启；
  // 5. 支持同目录 .stop 信号文件或命名事件，uninstall 时可温和停止，绝不强杀宿主。
  public static class RunnerProgram {
    private static string QuoteArg(string arg) {
      if (string.IsNullOrEmpty(arg)) return "\"\"";
      bool need = false;
      for (int i = 0; i < arg.Length; i++) {
        char c = arg[i];
        if (c == ' ' || c == '\t' || c == '"' || c == '\n' || c == '\v') { need = true; break; }
      }
      if (!need) return arg;
      var sb = new StringBuilder();
      sb.Append('"');
      int bs = 0;
      for (int i = 0; i < arg.Length; i++) {
        char c = arg[i];
        if (c == '\\') bs++;
        else if (c == '"') { sb.Append('\\', bs * 2 + 1).Append('"'); bs = 0; }
        else { if (bs > 0) { sb.Append('\\', bs); bs = 0; } sb.Append(c); }
      }
      if (bs > 0) sb.Append('\\', bs * 2);
      sb.Append('"');
      return sb.ToString();
    }

    private static string[] ReadStringArray(Dictionary<string, object> obj, string key) {
      object raw;
      if (!obj.TryGetValue(key, out raw)) return null;
      var arr = raw as object[];
      if (arr == null) return null;
      var list = new string[arr.Length];
      for (int i = 0; i < arr.Length; i++) {
        var s = arr[i] as string;
        if (s == null) return null;
        list[i] = s;
      }
      return list;
    }

    private static string RegistryPath(EnvironmentVariableTarget target) {
      try {
        return Environment.GetEnvironmentVariable("Path", target);
      } catch {
        return null;
      }
    }

    // 安装时记下的 PATH 在前，再补上注册表里当前的系统 + 用户 PATH 中缺少的条目。
    // service.json 里的 PATH 是 npm start 那一刻的快照，计划任务服务给的环境也可能是旧的：
    // npm start 期间 winget 新装的 FFmpeg、之后用户自己加进 PATH 的工具，都要靠这里在 agent
    // 重新拉起（重启、崩溃恢复、自动更新）后被找到，不必重新安装 Companion。
    private static string MergePath(string recorded) {
      var parts = new List<string>();
      var seen = new Dictionary<string, bool>(StringComparer.OrdinalIgnoreCase);
      string[] sources = new string[] {
        recorded,
        RegistryPath(EnvironmentVariableTarget.Machine),
        RegistryPath(EnvironmentVariableTarget.User)
      };
      foreach (string source in sources) {
        if (string.IsNullOrEmpty(source)) continue;
        foreach (string raw in source.Split(';')) {
          string entry = Environment.ExpandEnvironmentVariables(raw.Trim());
          if (entry.Length == 0) continue;
          string key = entry.TrimEnd('\\');
          if (seen.ContainsKey(key)) continue;
          seen[key] = true;
          parts.Add(entry);
        }
      }
      return string.Join(";", parts.ToArray());
    }

    private static readonly object LogLock = new object();

    private static void AppendLog(string path, string line) {
      if (string.IsNullOrEmpty(path)) return;
      lock (LogLock) {
        try {
          File.AppendAllText(path, line + Environment.NewLine, new UTF8Encoding(false));
        } catch {
        }
      }
    }

    public static int Main(string[] args) {
      string configPath = null;
      for (int i = 0; i < args.Length - 1; i++) {
        if (args[i] == "--config") { configPath = args[i + 1]; break; }
      }
      if (string.IsNullOrEmpty(configPath) || !File.Exists(configPath)) return 2;

      var serializer = new JavaScriptSerializer();
      Dictionary<string, object> config;
      try {
        config = serializer.DeserializeObject(File.ReadAllText(configPath, Encoding.UTF8)) as Dictionary<string, object>;
      } catch {
        return 2;
      }
      if (config == null) return 2;

      string[] programArgs = ReadStringArray(config, "programArguments");
      if (programArgs == null || programArgs.Length == 0) return 2;

      string logDir = config.ContainsKey("logDir") ? config["logDir"] as string : null;
      if (!string.IsNullOrEmpty(logDir)) {
        try { Directory.CreateDirectory(logDir); } catch {}
      }
      string outLog = string.IsNullOrEmpty(logDir) ? null : Path.Combine(logDir, "agent.out.log");
      string errLog = string.IsNullOrEmpty(logDir) ? null : Path.Combine(logDir, "agent.err.log");

      int throttleSeconds = 10;
      object throttleRaw;
      if (config.TryGetValue("throttleSeconds", out throttleRaw) && throttleRaw is int) {
        throttleSeconds = Math.Max(1, (int)throttleRaw);
      }

      string mutexName = config.ContainsKey("mutexName") ? config["mutexName"] as string : null;
      Mutex singleInstance = null;
      if (!string.IsNullOrEmpty(mutexName)) {
        bool createdNew;
        try {
          singleInstance = new Mutex(true, mutexName, out createdNew);
          if (!createdNew) {
            singleInstance.Dispose();
            return 0;
          }
        } catch {
          singleInstance = null;
        }
      }

      string stopEventName = config.ContainsKey("stopEventName") ? config["stopEventName"] as string : null;
      EventWaitHandle stopEvent = null;
      if (!string.IsNullOrEmpty(stopEventName)) {
        try {
          stopEvent = new EventWaitHandle(false, EventResetMode.ManualReset, stopEventName);
          stopEvent.Reset();
        } catch {
          stopEvent = null;
        }
      }

      string workingDir = config.ContainsKey("workingDirectory") ? config["workingDirectory"] as string : null;

      try {
        while (true) {
          if (stopEvent != null && stopEvent.WaitOne(0)) return 0;
          if (!File.Exists(configPath)) return 0;

          var psi = new ProcessStartInfo();
          psi.FileName = programArgs[0];
          var joined = new StringBuilder();
          for (int i = 1; i < programArgs.Length; i++) {
            if (i > 1) joined.Append(' ');
            joined.Append(QuoteArg(programArgs[i]));
          }
          psi.Arguments = joined.ToString();
          if (!string.IsNullOrEmpty(workingDir) && Directory.Exists(workingDir)) {
            psi.WorkingDirectory = workingDir;
          }
          psi.UseShellExecute = false;
          psi.CreateNoWindow = true;
          psi.RedirectStandardInput = true;
          psi.RedirectStandardOutput = true;
          psi.RedirectStandardError = true;
          psi.StandardOutputEncoding = Encoding.UTF8;
          psi.StandardErrorEncoding = Encoding.UTF8;

          object envRaw;
          if (config.TryGetValue("environment", out envRaw)) {
            var envDict = envRaw as Dictionary<string, object>;
            if (envDict != null) {
              foreach (KeyValuePair<string, object> kv in envDict) {
                var val = kv.Value as string;
                if (val != null) psi.EnvironmentVariables[kv.Key] = val;
              }
            }
          }
          string mergedPath = MergePath(psi.EnvironmentVariables["PATH"]);
          if (mergedPath.Length > 0) psi.EnvironmentVariables["PATH"] = mergedPath;
          psi.EnvironmentVariables["AGENT_COMPANION_PARENT_STDIN_SHUTDOWN"] = "1";

          int exitCode = 1;
          try {
            using (var proc = new Process()) {
              proc.StartInfo = psi;
              proc.OutputDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                if (e.Data != null) AppendLog(outLog, e.Data);
              };
              proc.ErrorDataReceived += delegate(object sender, DataReceivedEventArgs e) {
                if (e.Data != null) AppendLog(errLog, e.Data);
              };
              if (!proc.Start()) return 1;
              proc.BeginOutputReadLine();
              proc.BeginErrorReadLine();
              while (!proc.WaitForExit(500)) {
                if (stopEvent != null && stopEvent.WaitOne(0)) {
                  // 先关闭 stdin 触发 agent 温和清理（释放锁、通知 watch 退出），超时再终止 agent 自身（绝不碰宿主）。
                  try { proc.StandardInput.Close(); } catch {}
                  if (!proc.WaitForExit(5000)) {
                    try { proc.Kill(); } catch {}
                  }
                  return 0;
                }
              }
              proc.WaitForExit();
              exitCode = proc.ExitCode;
            }
          } catch (Exception ex) {
            AppendLog(errLog, "[agent-runner] 启动 agent 失败: " + ex.Message);
            exitCode = 1;
          }

          // 退出码 0（正常退出或锁被已有实例持有）不再重启；非零退出按节流间隔重启。
          if (exitCode == 0) return 0;
          if (stopEvent != null) {
            if (stopEvent.WaitOne(throttleSeconds * 1000)) return 0;
          } else {
            Thread.Sleep(throttleSeconds * 1000);
          }
        }
      } finally {
        if (singleInstance != null) {
          try { singleInstance.ReleaseMutex(); } catch {}
          singleInstance.Dispose();
        }
        if (stopEvent != null) stopEvent.Dispose();
      }
    }
  }
}
