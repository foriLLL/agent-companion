using System;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using AgentCompanionNative;

public static class GuardChecksMain {
  private static AppInstance MakeBase() {
    var app = new AppInstance();
    app.Pid = 42;
    app.LaunchedAt = 1000;
    app.FinishedLaunching = true;
    app.Arguments = new string[0];
    return app;
  }

  private static InputState MakeInput() {
    var input = new InputState();
    input.FrontmostPid = 42;
    input.InputStamp = "1:2:3:4:5";
    input.InputIdleMs = 8000;
    input.Now = 2000;
    return input;
  }

  private static string Encode(Dictionary<string, object> dict) {
    if (dict == null) return null;
    var sorted = new SortedDictionary<string, object>(dict, StringComparer.Ordinal);
    return new JavaScriptSerializer().Serialize(sorted);
  }

  public static int Main() {
    int count = 0;
    Action<string, string, string> check = delegate(string label, string actual, string expected) {
      if (!string.Equals(actual, expected, StringComparison.Ordinal)) {
        Console.Error.WriteLine(label + ": " + (actual ?? "accepted") + " != " + (expected ?? "accepted"));
        Environment.Exit(1);
      }
      count += 1;
    };

    AppInstance baseApp = MakeBase();
    InputState baseInput = MakeInput();

    check("fresh", NativeGuards.QuitRefusal(baseApp, baseApp.Key, "fresh", 30000, baseInput), null);
    check("missing", NativeGuards.QuitRefusal(null, baseApp.Key, "fresh", 30000, baseInput), "instance-mismatch");
    check("fresh-key", NativeGuards.QuitRefusal(baseApp, "42:999", "fresh", 30000, baseInput), "key-mismatch");
    check("user-key", NativeGuards.QuitRefusal(baseApp, "42:999", "user", 30000, baseInput), "key-mismatch");
    check("user-missing", NativeGuards.QuitRefusal(null, baseApp.Key, "user", 30000, baseInput), "instance-mismatch");

    AppInstance app = MakeBase();
    app.FinishedLaunching = false;
    check("pending", NativeGuards.QuitRefusal(app, app.Key, "fresh", 30000, baseInput), "not-finished-launching");

    app = MakeBase();
    app.Arguments = null;
    check("unknown-argv", NativeGuards.QuitRefusal(app, app.Key, "fresh", 30000, baseInput), "arguments-unknown");

    string[][] debugCases = new[] {
      new[] { "--remote-debugging-port=12345" },
      new[] { "--remote-debugging-port", "12345" },
      new[] { "--remote-debugging-port=" }
    };
    for (int i = 0; i < debugCases.Length; i++) {
      app.Arguments = debugCases[i];
      check("debug-" + i, NativeGuards.QuitRefusal(app, app.Key, "fresh", 30000, baseInput), "debug-port-present");
    }
    app.Arguments = new[] { "--remote-debugging-port-file=keep" };
    check("non-debug-prefix", NativeGuards.QuitRefusal(app, app.Key, "fresh", 30000, baseInput), null);

    InputState state = MakeInput();
    state.Now = 999;
    check("negative-age", NativeGuards.QuitRefusal(app, app.Key, "fresh", 30000, state), "age-out-of-range");
    state.Now = 1000;
    check("age-zero", NativeGuards.QuitRefusal(app, app.Key, "fresh", 30000, state), null);
    state.Now = 31000;
    check("age-default-boundary", NativeGuards.QuitRefusal(app, app.Key, "fresh", 30000, state), null);
    state.Now = 31001;
    check("age-default-old", NativeGuards.QuitRefusal(app, app.Key, "fresh", 30000, state), "age-out-of-range");
    check("age-clamped-upper-bound", NativeGuards.QuitRefusal(app, app.Key, "fresh", 600000, state), "age-out-of-range");
    state.Now = 9000;
    check("age-boundary-explicit", NativeGuards.QuitRefusal(app, app.Key, "fresh", 8000, state), null);
    state.Now = 9001;
    check("old-explicit", NativeGuards.QuitRefusal(app, app.Key, "fresh", 8000, state), "age-out-of-range");
    check("custom-window", NativeGuards.QuitRefusal(app, app.Key, "fresh", 999, baseInput), "age-out-of-range");

    state = MakeInput();
    state.InputStamp = "9:9:9:9:9";
    state.InputIdleMs = 0;
    check("input-since-launch-allowed", NativeGuards.QuitRefusal(app, app.Key, "fresh", 30000, state), null);
    state.FrontmostPid = 99;
    check("background-allowed", NativeGuards.QuitRefusal(app, app.Key, "fresh", 30000, state), null);
    app.FinishedLaunching = false;
    app.Arguments = null;
    check("user-bypasses-fresh", NativeGuards.QuitRefusal(app, app.Key, "user", 0, state), null);

    bool[] bools = new[] { false, true };
    for (int i = 0; i < bools.Length; i++) {
      bool hidden = bools[i];
      var expected = new Dictionary<string, object>();
      expected["launched"] = true;
      expected["pid"] = 42;
      expected["key"] = "42:1000";
      expected["finishedLaunching"] = true;
      expected["hidden"] = hidden;
      check("launch-ready-" + hidden, Encode(NativeGuards.LaunchResult(baseApp, baseApp.Key, hidden, false)), Encode(expected));

      AppInstance pending = MakeBase();
      pending.FinishedLaunching = false;
      check("launch-pending-" + hidden, Encode(NativeGuards.LaunchResult(pending, pending.Key, hidden, false)), null);

      expected["finishedLaunching"] = false;
      check("launch-wait-expired-" + hidden, Encode(NativeGuards.LaunchResult(pending, pending.Key, hidden, true)), Encode(expected));
    }

    var unverified = new Dictionary<string, object>();
    unverified["launched"] = false;
    unverified["reason"] = "unverified-instance";
    check("launch-missing", Encode(NativeGuards.LaunchResult(null, baseApp.Key, false, true)), Encode(unverified));
    check("launch-key-reused", Encode(NativeGuards.LaunchResult(baseApp, "42:999", false, true)), Encode(unverified));

    Console.WriteLine("{\"tests\":" + count + ",\"pass\":" + count + ",\"fail\":0}");
    return 0;
  }
}
