import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildNative, findWindowsCsc } from "./build-native.mjs";
import { createNativeBridge } from "../src/adapters/shared/desktop/native-bridge.mjs";

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const fixture = join(repoRoot, "scripts/fixtures/native-dummy-win");
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

export async function runWindowsNativeSmoke({ interactive = false } = {}) {
  if (process.platform !== "win32") throw new Error("Windows 原生冒烟仅支持在 Windows 上运行");
  const root = await mkdtemp(join(tmpdir(), "companion-native-smoke-win-"));
  const appPath = join(root, "native-dummy.exe");
  const helperPath = join(root, "companion-native.exe");
  const guardPath = join(root, "guard-checks.exe");
  const recordPath = join(root, "record.json");
  const smokeEnvironment = { ...process.env };
  for (const key of ["DUMMY_APP_RECORD", "DUMMY_OVERRIDE", "DUMMY_EMPTY", "DUMMY_PARENT_ONLY", "DUMMY_UNSET_SENTINEL"]) {
    delete smokeEnvironment[key];
  }
  const report = {
    platform: "win32",
    mode: interactive ? "interactive" : "default",
    tests: 0,
    pass: 0,
    fail: 0,
    nativeGuards: null
  };
  const children = new Set();
  const snapshots = [];
  const exits = [];
  let watcher;
  let bridge;
  let interrupted = false;
  const interrupt = () => { interrupted = true; };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);

  async function waitFor(predicate, label, timeoutMs = 10_000, cleaning = false) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (interrupted && !cleaning) throw new Error("冒烟被中断");
      const value = await predicate();
      if (value) return value;
      await delay(50);
    }
    throw new Error(`${label} 超时`);
  }

  async function check(name, run) {
    report.tests += 1;
    try {
      if (interrupted) throw new Error("冒烟被中断");
      await run();
      report.pass += 1;
      console.log(`[smoke-native] PASS ${name}`);
    } catch (error) {
      report.fail += 1;
      throw new Error(`${name}: ${error.message}`, { cause: error });
    }
  }

  async function record(path = recordPath) {
    return waitFor(async () => {
      try { return JSON.parse(await readFile(path, "utf8")); }
      catch (error) { if (error.code === "ENOENT") return null; throw error; }
    }, "dummy record");
  }

  async function quitAll(cleaning = false) {
    for (const app of (await bridge.snapshot()).apps) {
      const result = await bridge.quit({ ...app, mode: "user" });
      assert.equal(result.accepted, true, JSON.stringify(result));
    }
    await waitFor(async () => (await bridge.snapshot()).apps.length === 0, "dummy terminate", 10_000, cleaning);
  }

  const managedSpawn = (...values) => {
    const child = spawn(...values);
    children.add(child);
    child.once("close", () => children.delete(child));
    return child;
  };

  try {
    console.log(`[smoke-native] 编译临时 Windows 助手与 dummy（${process.arch}，${report.mode}）`);
    const csc = findWindowsCsc();
    await buildNative({ target: `win32-${process.arch}`, outputPath: helperPath, includeRunner: false, cscPath: csc });
    await execFileAsync(csc, [
      "/nologo", "/optimize+", "/platform:anycpu", "/target:winexe",
      "/reference:System.Web.Extensions.dll", `/out:${appPath}`, join(fixture, "DummyApp.cs")
    ], { timeout: 120_000, windowsHide: true });
    await execFileAsync(csc, [
      "/nologo", "/optimize+", "/platform:anycpu", "/target:exe",
      "/reference:System.Web.Extensions.dll", `/out:${guardPath}`,
      join(repoRoot, "packaging/win-app/Native/NativeGuards.cs"),
      join(fixture, "GuardChecks.cs")
    ], { timeout: 120_000, windowsHide: true });

    bridge = createNativeBridge({
      helperPath,
      appPath,
      platform: "win32",
      spawnImpl: managedSpawn,
      execFileImpl: (file, argv, options) => execFileAsync(file, argv, {
        ...options,
        env: {
          ...smokeEnvironment,
          DUMMY_PARENT_ONLY: "native-parent",
          DUMMY_OVERRIDE: "parent",
          DUMMY_UNSET_SENTINEL: "remove-me"
        }
      })
    });

    await check("C# fresh/launch 守卫分支", async () => {
      report.nativeGuards = JSON.parse((await execFileAsync(guardPath, [], { windowsHide: true })).stdout);
      assert.equal(report.nativeGuards.fail, 0);
    });

    await check("version", async () => {
      assert.match(JSON.parse((await execFileAsync(helperPath, ["--version"], { windowsHide: true })).stdout).version, /^\d+\.\d+\.\d+$/);
    });

    await check("snapshot 无目标实例", async () => {
      assert.deepEqual((await bridge.snapshot()).apps, []);
    });

    await check("watch 初始快照", async () => {
      watcher = bridge.watch({ onSnapshot: (value) => snapshots.push(value), onExit: (error) => exits.push(error) });
      await waitFor(() => snapshots.length > 0, "watch initial");
      assert.deepEqual(snapshots[0].apps, []);
    });

    await check("最小参数隐藏启动", async () => {
      const baselineRecord = join(root, "baseline.json");
      const result = await bridge.launch({ args: ["--record", baselineRecord], hidden: true });
      assert.equal(result.launched, true, JSON.stringify(result));
      const value = await record(baselineRecord);
      assert.equal(value.pid, result.pid);
      assert.equal(value.environment.DUMMY_UNSET_SENTINEL, "remove-me");
      await quitAll();
    });

    const launchArgs = ["--record", recordPath, "--smoke", "two words"];
    let launched;
    await check("launch --hidden", async () => {
      launched = await bridge.launch({
        args: launchArgs,
        hidden: true,
        env: { DUMMY_APP_RECORD: recordPath, DUMMY_OVERRIDE: "覆盖 = value", DUMMY_EMPTY: "" },
        unsetEnv: ["DUMMY_UNSET_SENTINEL"]
      });
      assert.equal(launched.launched, true, JSON.stringify(launched));
      assert.equal(launched.finishedLaunching, true);
      assert.equal(launched.hidden, true);
    });

    await check("dummy argv/env 透传及父环境保留", async () => {
      const value = await record();
      assert.deepEqual(value.argv.slice(1), launchArgs);
      assert.equal(value.environment.DUMMY_OVERRIDE, "覆盖 = value");
      assert.equal(value.environment.DUMMY_EMPTY, "");
      assert.equal(value.environment.DUMMY_PARENT_ONLY, "native-parent");
      assert.equal(value.pid, launched.pid);
    });

    await check("unsetEnv 删除父环境哨兵", async () => {
      const value = await record();
      assert.equal(Object.hasOwn(value.environment, "DUMMY_UNSET_SENTINEL"), false);
    });

    await check("hidden 未激活 dummy", async () => {
      const value = await record();
      assert.equal(value.hidden, true);
      assert.equal(value.active, false);
      assert.equal(value.everActive, false);
      assert.notEqual((await bridge.snapshot()).frontmostPid, launched.pid);
    });

    await check("snapshot key/finishedLaunching/PEB argv", async () => {
      const value = await waitFor(async () => (await bridge.snapshot()).apps.find((app) => app.finishedLaunching), "finishedLaunching");
      assert.equal(value.key, launched.key);
      assert.deepEqual(value.arguments, launchArgs);
    });

    await check("watch launch/finishedLaunching", async () => {
      await waitFor(() => snapshots.some((value) => value.apps.some((app) => app.key === launched.key && app.finishedLaunching)), "watch launch");
    });

    await check("launch 已运行时拒绝", async () => {
      assert.deepEqual(await bridge.launch({ args: [], hidden: true }), { launched: false, reason: "already-running" });
    });

    for (const mode of ["fresh", "user"]) {
      await check(`quit ${mode} key 不匹配`, async () => {
        assert.deepEqual(await bridge.quit({ ...launched, key: `${launched.pid}:0`, mode }), { accepted: false, reason: "key-mismatch" });
      });
    }

    await check("fresh 显式 maxAgeMs 超窗拒绝", async () => {
      assert.deepEqual(await bridge.quit({ ...launched, mode: "fresh", maxAgeMs: 0 }), { accepted: false, reason: "age-out-of-range" });
    });

    const beforeQuit = snapshots.length;
    await check("fresh 后台且在 30 秒窗口内温和退出", async () => {
      assert.deepEqual(await bridge.quit({ ...launched, mode: "fresh" }), { accepted: true });
      await waitFor(async () => (await bridge.snapshot()).apps.length === 0, "fresh terminate");
    });

    await check("watch terminate", async () => {
      await waitFor(() => snapshots.slice(beforeQuit).some((value) => value.apps.length === 0), "watch terminate");
      assert.equal(exits.length, 0);
    });

    await check("launch --background 不激活也不隐藏，quit user 正常退出", async () => {
      const bgRecord = join(root, "background.json");
      const bg = await bridge.launch({ args: ["--record", bgRecord], background: true });
      assert.equal(bg.launched, true, JSON.stringify(bg));
      const value = await record(bgRecord);
      assert.equal(value.hidden, false);
      assert.equal(value.active, false);
      assert.notEqual((await bridge.snapshot()).frontmostPid, bg.pid);
      await quitAll();
    });

    await check("show 恢复显示隐藏窗口并退出", async () => {
      const showRecord = join(root, "show.json");
      const hiddenApp = await bridge.launch({ args: ["--record", showRecord], hidden: true });
      assert.equal(hiddenApp.launched, true);
      assert.equal((await record(showRecord)).visible, false);
      assert.deepEqual(await bridge.show(hiddenApp), { shown: true });
      await waitFor(async () => (await record(showRecord)).visible === true, "show became visible");
      await quitAll();
    });

    await check("Chromium/Electron 启动阶段过滤内部窗口，待主窗口可见后才就绪并温和退出", async () => {
      const bootRecord = join(root, "electron-boot.json");
      const child = managedSpawn(appPath, ["--electron-boot", "--record", bootRecord], {
        stdio: "ignore"
      });
      await waitFor(async () => {
        try { return JSON.parse(await readFile(bootRecord, "utf8")).stage === "early"; }
        catch { return false; }
      }, "electron early stage");
      const earlyApp = await waitFor(async () => (await bridge.snapshot()).apps.find((app) => app.pid === child.pid), "electron early snapshot");
      assert.equal(earlyApp.finishedLaunching, false);

      await waitFor(async () => {
        try { return JSON.parse(await readFile(bootRecord, "utf8")).stage === "hidden-main"; }
        catch { return false; }
      }, "electron hidden-main stage");
      const hiddenMainApp = (await bridge.snapshot()).apps.find((app) => app.pid === child.pid);
      assert.ok(hiddenMainApp);
      assert.equal(hiddenMainApp.finishedLaunching, false);

      await waitFor(async () => {
        try { return JSON.parse(await readFile(bootRecord, "utf8")).stage === "visible-main"; }
        catch { return false; }
      }, "electron visible-main stage");
      const readyApp = await waitFor(async () => (await bridge.snapshot()).apps.find((app) => app.pid === child.pid && app.finishedLaunching), "electron visible finishedLaunching");
      assert.deepEqual(await bridge.quit({ ...readyApp, mode: "fresh" }), { accepted: true });
      await waitFor(async () => (await bridge.snapshot()).apps.length === 0, "electron boot terminate");
    });

    await check("带系统托盘的 Electron 应用尊重拒绝，受理 WM_ENDSESSION 同步退出", async () => {
      const trayRecord = join(root, "electron-tray.json");
      const child = managedSpawn(appPath, ["--electron-tray", "--veto-once", "--record", trayRecord], {
        stdio: "ignore"
      });
      await waitFor(async () => {
        try { return JSON.parse(await readFile(trayRecord, "utf8")).stage === "tray-ready"; }
        catch { return false; }
      }, "electron tray ready");
      const trayApp = await waitFor(async () => (await bridge.snapshot()).apps.find((app) => app.pid === child.pid && app.finishedLaunching), "electron tray snapshot");
      assert.deepEqual(await bridge.quit({ ...trayApp, mode: "fresh" }), { accepted: false, reason: "terminate-refused" });
      assert.equal((await bridge.snapshot()).apps.some((app) => app.pid === child.pid), true);
      assert.deepEqual(await bridge.quit({ ...trayApp, mode: "fresh" }), { accepted: true });
      await waitFor(async () => (await bridge.snapshot()).apps.length === 0, "electron tray terminate");
    });

    for (const ending of ["EOF", "unexpected-input"]) {
      await check(`原生 watch ${ending} 退出`, async () => {
        const child = managedSpawn(helperPath, ["watch", "--app", appPath], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        let output = "";
        child.stdout.on("data", (data) => { output += data; });
        child.stderr.resume();
        const closed = once(child, "close");
        await waitFor(() => output.includes("\n"), `watch ${ending} initial`);
        if (ending === "EOF") child.stdin.end();
        else child.stdin.write("lifecycle-channel-is-not-a-command-stream");
        await waitFor(() => child.exitCode !== null || child.signalCode !== null, `watch ${ending} close`);
        assert.deepEqual(await closed, [0, null]);
      });
    }

    await check("用法错误为 JSON + exit 2", async () => {
      for (const argv of [["unknown"], ["launch", "--args-json", "{}"], ["quit", "--pid", "1", "--key", "1:0", "--mode", "fresh", "--input-stamp", "0:0:0:0:0"]]) {
        await assert.rejects(execFileAsync(helperPath, [...argv, "--app", appPath], { windowsHide: true }), (error) => {
          assert.equal(error.code, 2);
          assert.equal(typeof JSON.parse(error.stdout).error, "string");
          return true;
        });
      }
    });

    await check("环境删除的类型、键名和重叠项校验", async () => {
      const invalid = ["{", "{}", "null", "[1]", ...["", "BAD=KEY", "BAD\0KEY"].map((key) => JSON.stringify([key]))];
      const cases = invalid.map((raw) => [["--unset-env-json", raw], "invalid-unset-env-json"]);
      for (const key of ["", "BAD=KEY", "BAD\0KEY"]) {
        cases.push([["--env-json", JSON.stringify({ [key]: "value" })], "invalid-env-json"]);
      }
      for (const value of ["", "override"]) {
        cases.push([[
          "--env-json", JSON.stringify({ DUMMY_UNSET_SENTINEL: value }),
          "--unset-env-json", JSON.stringify(["DUMMY_UNSET_SENTINEL"])
        ], "conflicting-env-keys"]);
      }
      for (const [options, expected] of cases) {
        await assert.rejects(execFileAsync(helperPath, ["launch", "--app", appPath, "--args-json", "[]", "--hidden", ...options], { windowsHide: true }), (error) => {
          assert.equal(error.code, 2);
          assert.deepEqual(JSON.parse(error.stdout), { error: expected });
          return true;
        });
      }
      assert.deepEqual((await bridge.snapshot()).apps, []);
    });
  } finally {
    watcher?.close();
    for (const child of children) {
      child.stdin?.end();
      child.kill("SIGTERM");
    }
    try {
      if (bridge) await quitAll(true);
      await waitFor(() => children.size === 0, "watch cleanup", 5000, true);
      report.dummyProcessesRemaining = 0;
    } finally {
      await rm(root, { recursive: true, force: true });
      report.temporaryDirectoryRemoved = true;
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      console.log(`[smoke-native] ${JSON.stringify(report)}`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runWindowsNativeSmoke({ interactive: process.argv.includes("--interactive") }).catch((error) => {
    console.error(`[smoke-native] FAIL ${error.message}`);
    process.exitCode = 1;
  });
}
