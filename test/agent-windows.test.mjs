import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { codexCliCandidates, resolveCodexCli } from "../src/adapters/shared/providers/codex-usage.mjs";
import { buildNative } from "../scripts/build-native.mjs";
import { ensureFfmpeg, ensureNativeHelper, ffmpegSummary } from "../scripts/prepare-source-install.mjs";
import { resolveFfmpegPath } from "../src/platform/media/ffmpeg-path.mjs";
import { antigravityHostAdapter, createAntigravitySnapshot, resolveAntigravityAppPath } from "../src/adapters/antigravity/index.mjs";
import { codexHostAdapter, createCodexPollingSnapshot as createPollingSnapshot, resolveCodexAppPath } from "../src/adapters/codex/index.mjs";
import { createDesktopHostDriver } from "../src/adapters/shared/desktop/host-driver.mjs";
import { installAgent, uninstallAgent } from "../src/agent/launch-agent.mjs";
import { acquireAgentLock, createAgentDependencies } from "../src/agent/main.mjs";
import { createNativeBridge, resolveNativeHelperPath, resolveWindowsRunnerPath } from "../src/adapters/shared/desktop/native-bridge.mjs";
import { openAntigravity } from "../src/agent/open-antigravity.mjs";
import {
  WINDOWS_TASK_NAME,
  buildWindowsTaskXml,
  installWindowsAgent,
  uninstallWindowsAgent,
  windowsLocations
} from "../src/agent/windows-service.mjs";
import { querySqlite } from "../src/adapters/antigravity/sessions.mjs";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { stopCodex } from "../src/codex-control.mjs";
import { createPlanHint, hasPlanTool, withPlanTool, withoutPlanTool } from "../src/codex-plan-hint.mjs";
import { CodexSessions } from "../src/adapters/codex/sessions.mjs";
import { notifyDesktop, notifyWindows } from "../src/daemon.mjs";
import { createUpdater } from "../src/updater.mjs";
import { buildLocalHlsArguments, ffmpegStrategy } from "../src/platform/media/local-hls-session.mjs";
import {
  defaultWindowsAntigravityExecutable,
  defaultWindowsCodexExecutable,
  findWindowsProcesses,
  isWindowsElectronHelperArgs,
  parseWindowsCommandLine
} from "../src/platform/processes.mjs";
import { createHostApi } from "../src/platform/services/card-api.mjs";

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), "agent-windows-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function touch(filePath, content = "fixture") {
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, content);
  return filePath;
}

test("Windows 命令行解析与 Electron/Sidecar 子进程过滤", () => {
  assert.deepEqual(
    parseWindowsCommandLine('"C:\\Program Files\\WindowsApps\\OpenAI.Codex\\app\\ChatGPT.exe" --remote-debugging-port=9222 --note "two words" "a\\"b"'),
    ["--remote-debugging-port=9222", "--note", "two words", 'a"b']
  );
  assert.equal(isWindowsElectronHelperArgs(["--type=renderer"]), true);
  assert.equal(isWindowsElectronHelperArgs(["--type", "gpu-process"]), true);
  assert.equal(isWindowsElectronHelperArgs(["--import=file:///C:/sidecar/register_loader.js", "main.mjs"]), true);
  assert.equal(isWindowsElectronHelperArgs(["--remote-debugging-port=9222"]), false);
});

test("Windows 默认宿主路径发现：优先 MSIX AppExecutionAlias 与本机安装位置", () => {
  const env = { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", ProgramFiles: "C:\\Program Files" };
  const alias = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\chatgpt-desktop.exe";
  const agExe = "C:\\Users\\me\\AppData\\Local\\Programs\\antigravity\\Antigravity.exe";
  assert.equal(defaultWindowsCodexExecutable({ env, exists: (p) => p === alias }), alias);
  assert.equal(defaultWindowsAntigravityExecutable({ env, exists: (p) => p === agExe }), agExe);
  assert.equal(resolveAntigravityAppPath({ env: { AGENT_COMPANION_ANTIGRAVITY_APP: "D:\\AGY\\Antigravity.exe" }, platform: "win32" }), "D:\\AGY\\Antigravity.exe");
  assert.equal(resolveCodexAppPath({ env: { AGENT_COMPANION_CODEX_APP: alias }, platform: "win32" }).toLowerCase().endsWith("chatgpt-desktop.exe"), true);
});

test("findWindowsProcesses 过滤 Chromium 子进程与 Antigravity sidecar，支持 chatgpt-desktop.exe 别名", async () => {
  const rows = [
    {
      pid: 100,
      path: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26\\app\\ChatGPT.exe",
      cmd: '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26\\app\\ChatGPT.exe" --remote-debugging-port=9111',
      launchedAt: 1700000001000
    },
    {
      pid: 101,
      path: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26\\app\\ChatGPT.exe",
      cmd: '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26\\app\\ChatGPT.exe" --type=renderer',
      launchedAt: 1700000002000
    },
    {
      pid: 102,
      path: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26\\app\\ChatGPT.exe",
      cmd: '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26\\app\\ChatGPT.exe" --import=file:///sidecar.js',
      launchedAt: 1700000003000
    }
  ];
  const calls = [];
  const list = await findWindowsProcesses("C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\chatgpt-desktop.exe", {
    execFileImpl: async (file, args, options) => {
      calls.push({ file, args, options });
      return { stdout: JSON.stringify(rows), stderr: "" };
    }
  });
  assert.equal(calls[0].file, "powershell.exe");
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(calls[0].options.env.AGENT_COMPANION_PROC_NAMES, "chatgpt-desktop.exe|chatgpt.exe");
  assert.deepEqual(list, [{
    pid: 100,
    key: "100:1700000001000",
    launchedAt: 1700000001000,
    command: rows[0].cmd,
    arguments: ["--remote-debugging-port=9111"]
  }]);
});

test("Windows 原生助手路径解析、buildNative 与 bridge windowsHide", async (t) => {
  const root = await temporary(t);
  const helper = await touch(join(root, "dist", "native", "win32-x64", "companion-native.exe"));
  const runner = await touch(join(root, "dist", "native", "win32-x64", "agent-runner.exe"));
  assert.equal(resolveNativeHelperPath({ env: {}, cwd: root, execPath: join(root, "node.exe"), arch: "x64", platform: "win32" }), helper);
  assert.equal(resolveWindowsRunnerPath({ env: {}, cwd: root, execPath: join(root, "node.exe"), arch: "x64" }), runner);

  const cscCalls = [];
  const out = join(root, "out", "companion-native.exe");
  await buildNative({
    target: "win32-x64",
    outputPath: out,
    includeRunner: true,
    cscPath: "C:\\Windows\\csc.exe",
    execFileImpl(cmd, args, options, cb) {
      cscCalls.push({ cmd, args, options });
      cb(null, "", "");
    }
  });
  assert.equal(cscCalls.length, 2);
  assert.equal(cscCalls[0].cmd, "C:\\Windows\\csc.exe");
  assert.equal(cscCalls[0].options.windowsHide, true);
  assert.ok(cscCalls[0].args.includes("/target:exe"));
  assert.ok(cscCalls[1].args.includes("/target:winexe"));

  const bridgeCalls = [];
  const bridge = createNativeBridge({
    helperPath: helper,
    appPath: "C:\\app\\ChatGPT.exe",
    platform: "win32",
    execFileImpl: async (cmd, args, options) => {
      bridgeCalls.push({ cmd, args, options });
      return { stdout: JSON.stringify({ version: "0.0.2" }), stderr: "" };
    }
  });
  assert.deepEqual(await bridge.version(), { version: "0.0.2" });
  assert.equal(bridgeCalls[0].options.windowsHide, true);
});

test("Windows agent 文件锁：独占互斥、死进程恢复、坏文件拒绝与释放", async (t) => {
  const root = await temporary(t);
  const lockPath = join(root, "agent.lock");
  const alive = new Set([1001]);

  // 「claim 文件 + PID 存活」后备：在非 Windows 上测 Windows 分支时使用。
  const fallback = { platform: "win32", holdImpl: null };
  const first = await acquireAgentLock({ ...fallback, path: lockPath, pid: 1001, now: () => 5000, isAlive: (pid) => alive.has(pid) });
  assert.ok(first);
  assert.equal(first.pid, 1001);

  const second = await acquireAgentLock({ ...fallback, path: lockPath, pid: 1002, now: () => 5001, isAlive: (pid) => alive.has(pid) });
  assert.equal(second, null, "存活持有者存在时不能重复获取锁");

  // 模拟旧持有者崩溃（进程已死）
  alive.delete(1001);
  alive.add(1002);
  const recovered = await acquireAgentLock({ ...fallback, path: lockPath, pid: 1002, now: () => 6000, isAlive: (pid) => alive.has(pid) });
  assert.ok(recovered);
  assert.equal(recovered.pid, 1002);
  await recovered.release();
  assert.equal((await readFile(lockPath, "utf8")).trim(), "");

  // 损坏的锁文件绝不静默覆盖
  await writeFile(lockPath, "{broken");
  await assert.rejects(acquireAgentLock({ ...fallback, path: lockPath, pid: 1003, isAlive: () => false }), /损坏/);
});

test("Windows agent 文件锁以独占句柄为准：重启后旧 PID 被别的进程复用也能重新获取", async (t) => {
  const root = await temporary(t);
  const lockPath = join(root, "agent.lock");
  // 模拟系统的独占句柄：同一路径同时只能有一个持有者，进程消失时由系统收回。
  const held = new Set();
  const holdImpl = async (filePath) => {
    if (held.has(filePath)) return null;
    held.add(filePath);
    return { close: async () => { held.delete(filePath); } };
  };
  const everyPidAlive = () => true;

  const first = await acquireAgentLock({ path: lockPath, pid: 2001, now: () => 1, isAlive: everyPidAlive, platform: "win32", holdImpl });
  assert.ok(first);
  assert.equal(await acquireAgentLock({ path: lockPath, pid: 2002, now: () => 2, isAlive: everyPidAlive, platform: "win32", holdImpl }), null);

  // 重启：句柄随进程消失，锁记录还留着旧 PID，而这个 PID 现在属于别的进程。
  held.clear();
  const afterReboot = await acquireAgentLock({ path: lockPath, pid: 2001, now: () => 3, isAlive: everyPidAlive, platform: "win32", holdImpl });
  assert.ok(afterReboot, "独占句柄空闲时，锁记录里的 PID 是否存活都不该挡住新 agent");
  assert.equal(afterReboot.startedAt, 3);
  await afterReboot.release();
  assert.equal(held.size, 0, "释放时关闭独占句柄");
  assert.equal((await readFile(lockPath, "utf8")).trim(), "");
});

test("Windows 真机：agent 锁的独占句柄互斥，释放后可重新获取", { skip: process.platform !== "win32" }, async (t) => {
  const root = await temporary(t);
  const lockPath = join(root, "agent.lock");
  const first = await acquireAgentLock({ path: lockPath, pid: 3001, isAlive: () => true, platform: "win32" });
  assert.ok(first);
  assert.equal(await acquireAgentLock({ path: lockPath, pid: 3002, isAlive: () => false, platform: "win32" }), null);
  await first.release();
  const second = await acquireAgentLock({ path: lockPath, pid: 3002, isAlive: () => true, platform: "win32" });
  assert.ok(second, "上一个持有者释放后，即使记录里的 PID 仍「存活」也能获取");
  await second.release();
});

test("Windows 计划任务 XML 生成与 install/uninstall 服务流程", async (t) => {
  const root = await temporary(t);
  const runnerPath = await touch(join(root, "dist", "native", "win32-x64", "agent-runner.exe"));
  const helperPath = await touch(join(root, "dist", "native", "win32-x64", "companion-native.exe"));
  const home = join(root, "home");

  const locations = windowsLocations({ home });
  assert.equal(locations.taskName, WINDOWS_TASK_NAME);
  const xml = buildWindowsTaskXml({ runnerPath, configPath: locations.serviceConfigPath });
  assert.match(xml, /<LogonTrigger>/);
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);

  const calls = [];
  const execFileImpl = async (file, args, options) => {
    calls.push({ file, args, options });
    return { stdout: "", stderr: "" };
  };

  const installed = await installAgent({
    hostPlatform: "win32",
    home,
    cwd: root,
    arch: "x64",
    execPath: join(root, "node.exe"),
    env: { PATH: "C:\\tools" },
    helperPath,
    runnerPath,
    execFileImpl
  });
  assert.equal(installed.installed, true);
  assert.equal(installed.taskName, WINDOWS_TASK_NAME);
  const savedConfig = JSON.parse(await readFile(installed.serviceConfigPath, "utf8"));
  assert.equal(savedConfig.environment.AGENT_COMPANION_NATIVE_HELPER, helperPath);
  assert.equal(savedConfig.environment.PATH, "C:\\tools");
  assert.ok(savedConfig.programArguments.includes("--log-dir"));
  assert.ok(calls.some((call) => call.file === "schtasks.exe" && call.args[0] === "/Create"));
  assert.ok(calls.some((call) => call.file === "schtasks.exe" && call.args[0] === "/Run"));

  const removed = await uninstallAgent({
    hostPlatform: "win32",
    home,
    cwd: root,
    arch: "x64",
    helperPath: null,
    execFileImpl,
    fallbackSnapshot: async () => ({ apps: [], frontmostPid: 0, inputStamp: "0:0:0:0:0", inputIdleMs: 0, now: 1 }),
    planHint: { set: async () => false }
  });
  assert.equal(removed.uninstalled, true);
  assert.equal(removed.serviceConfigRemoved, true);
  assert.ok(calls.some((call) => call.file === "schtasks.exe" && call.args[0] === "/Delete"));
});

test("Windows 桌面通知、温和关闭与 Antigravity 启动器", async () => {
  const notifyCalls = [];
  assert.equal(await notifyDesktop("标题", "内容 <tag>", {
    platform: "win32",
    execFileImpl: async (file, args, options) => { notifyCalls.push({ file, args, options }); }
  }), true);
  assert.equal(notifyCalls[0].file, "powershell.exe");
  assert.equal(notifyCalls[0].options.windowsHide, true);
  assert.equal(notifyCalls[0].options.env.AGENT_COMPANION_NOTIFY_TITLE, "标题");
  assert.equal(await notifyWindows("t", "m", { execFileImpl: async () => { throw new Error("fail"); } }), false);

  const stopCalls = [];
  const stopped = await stopCodex({
    executable: "C:\\chatgpt-desktop.exe",
    platform: "win32",
    inspectImpl: async () => [{ pid: 88 }],
    execFileImpl: async (file, args, options) => { stopCalls.push({ file, args, options }); return { stdout: "OK" }; }
  });
  assert.deepEqual(stopped, { stopped: true, reason: "terminated", pids: [88] });
  assert.equal(stopCalls[0].file, "powershell.exe");
  assert.equal(stopCalls[0].options.env.AGENT_COMPANION_CLOSE_PID, "88");

  let running = [{ pid: 77, port: null, address: null, loopback: true, proxyPort: null }];
  const agExec = [];
  const agSpawns = [];
  const result = await openAntigravity({
    platform: "win32",
    restart: true,
    appPath: "C:\\Antigravity\\Antigravity.exe",
    snapshot: async () => running,
    reservePort: async () => 9444,
    configStore: { loadV2: async () => ({ launch: { proxy: { enabled: true, port: 7890 } } }) },
    execFileImpl: async (file, args, options) => {
      agExec.push({ file, args, options });
      running = [];
      return { stdout: "" };
    },
    spawnImpl: (file, args, options) => {
      agSpawns.push({ file, args, options });
      const child = new EventEmitter();
      child.unref = () => {};
      return child;
    },
    sleepImpl: async () => {}
  });
  assert.deepEqual(result, { launched: true, port: 9444, restarted: true, proxyPort: 7890 });
  assert.equal(agExec[0].file, "powershell.exe");
  assert.equal(agSpawns[0].file, "C:\\Antigravity\\Antigravity.exe");
  assert.ok(agSpawns[0].args.includes("--remote-debugging-port=9444"));
  assert.ok(agSpawns[0].args.includes("--proxy-server=http://127.0.0.1:7890"));
  assert.equal(agSpawns[0].options.env.HTTPS_PROXY, "http://127.0.0.1:7890");
});

test("Windows 宿主依赖、Antigravity inspectProxy、codex-usage 发现与会话深链", async (t) => {
  const root = await temporary(t);
  const helper = await touch(join(root, "dist", "native", "win32-x64", "companion-native.exe"));
  const deps = createAgentDependencies({ hostPlatform: "win32", home: root, cwd: root, arch: "x64", env: {}, cards: false });
  assert.equal(deps.helperPath, helper);
  assert.ok(deps.desktopFor(codexHostAdapter).nativeBridge);

  const winSnap = createPollingSnapshot({
    executable: "C:\\chatgpt-desktop.exe",
    platform: "win32",
    now: () => 999,
    findWindowsImpl: async () => [{ pid: 9, key: "9:100", launchedAt: 100, command: "ChatGPT.exe", arguments: [] }]
  });
  assert.deepEqual(await winSnap(), {
    instances: [{ pid: 9, key: "9:100", launchedAt: 100, finishedLaunching: true, arguments: [] }],
    frontmostPid: 0, inputIdleMs: 0, observedAt: 999
  });

  const agSnap = createAntigravitySnapshot({
    platform: "win32",
    executable: "C:\\AGY\\Antigravity.exe",
    findWindowsImpl: async () => [{ pid: 55, arguments: ["--remote-debugging-port=9555", "--proxy-server=http://127.0.0.1:7890"] }]
  });
  assert.deepEqual((await agSnap()).instances, [{ pid: 55, key: "55:9555", launchedAt: null, finishedLaunching: true, arguments: null,
    debugPort: 9555, debugAddress: null, loopback: true, proxyPort: 7890 }]);

  const agHost = createDesktopHostDriver({
    hostAdapter: antigravityHostAdapter, sessionFactory: () => ({ async start() {}, async stop() {}, async applyConfig() {} }),
    snapshot: agSnap, hostPlatform: "win32", logger: { info() {}, warn() {} }, setTimer: () => 0, clearTimer() {}
  });
  assert.deepEqual(await agHost.inspectProxy(), { supported: true, running: true, proxyPort: 7890 });

  // Windows 路径按 win32 语义拼接：用假目录列表驱动，任何宿主上结果都与真机一致。
  const localAppData = "C:\\Users\\me\\AppData\\Local";
  const binDir = `${localAppData}\\OpenAI\\Codex\\bin`;
  const older = `${binDir}\\aaa\\codex.exe`;
  const newer = `${binDir}\\bbb\\codex.exe`;
  const dirent = (name) => ({ name, isDirectory: () => true });
  const readdirImpl = (dir) => {
    if (dir === binDir) return [dirent("aaa"), dirent("bbb")];
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  const statImpl = (p) => ({ mtimeMs: p.includes("bbb") ? 200 : 100 });
  const candidates = codexCliCandidates({
    platform: "win32",
    env: { LOCALAPPDATA: localAppData, PATH: "C:\\bin" },
    readdirImpl,
    statImpl
  });
  assert.equal(candidates[0], newer);
  assert.equal(candidates[1], older);
  assert.equal(resolveCodexCli({ platform: "win32", env: { LOCALAPPDATA: localAppData }, exists: (p) => p === newer, readdirImpl, statImpl }), newer);

  const deepLinkCalls = [];
  const hostApi = createHostApi({
    host: "codex",
    platform: "win32",
    execFileImpl: async (file, args, options) => { deepLinkCalls.push({ file, args, options }); }
  });
  await hostApi.sessions.open("019c0000-0000-7000-8000-000000000001");
  assert.equal(deepLinkCalls[0].file, "rundll32.exe");
  assert.deepEqual(deepLinkCalls[0].args, ["url.dll,FileProtocolHandler", "codex://threads/019c0000-0000-7000-8000-000000000001"]);
  assert.equal(deepLinkCalls[0].options.windowsHide, true);
});

test("Windows FFmpeg HLS 路径转正斜杠、node:sqlite 读 WAL 库、源码准备与 CRLF config.toml", async (t) => {
  const mediaSource = {
    Container: "mkv",
    MediaStreams: [{ Type: "Video", Codec: "h264", Height: 720 }, { Type: "Audio", Codec: "aac" }]
  };
  const strategy = ffmpegStrategy(mediaSource, null);
  const args = buildLocalHlsArguments({
    inputUrl: "http://127.0.0.1:9999/media",
    mediaSource,
    strategy,
    subtitleTrack: { codec: "ass", index: 0, isExternal: true },
    subtitleFile: "C:\\Users\\me\\Temp\\sub.ass",
    outputDir: "C:\\Users\\me\\Temp\\run-1"
  });
  assert.equal(args.at(-1).includes("\\"), false, "live.m3u8 路径必须用正斜杠，避免 FFmpeg 把 init.mp4 写进 CWD");
  assert.equal(args[args.indexOf("-hls_segment_filename") + 1].includes("\\"), false);
  const filterArg = args[args.indexOf("-filter_complex") + 1];
  assert.match(filterArg, /subtitles=filename=C.*\/Users\/me\/Temp\/sub\.ass/);

  // node:sqlite 原生只读查询（Windows 无需 sqlite3.exe）
  const root = await temporary(t);
  const dbPath = join(root, "summary.db");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE items (id TEXT, raw BLOB); INSERT INTO items VALUES ('abc', X'0A026869');");
  db.close();
  const rows = await querySqlite(dbPath, "SELECT id, hex(raw) AS raw FROM items", { platform: "win32" });
  assert.deepEqual(rows, [{ id: "abc", raw: "0A026869" }]);
  // Hub 没开、目录又不可写（建不了 -wal/-shm）时退回 immutable=1 快照读。
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    await chmod(root, 0o555);
    try {
      assert.deepEqual(await querySqlite(dbPath, "SELECT id FROM items", { platform: "win32" }), [{ id: "abc" }]);
    } finally {
      await chmod(root, 0o755);
    }
  }

  // prepare-source-install Windows 支持
  const builds = [];
  const prep = await ensureNativeHelper({
    platform: "win32", arch: "x64", root,
    statImpl: async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); },
    newestSourceImpl: async () => 10,
    buildNativeImpl: async (req) => { builds.push(req); }
  });
  assert.equal(prep.status, "built");
  assert.equal(builds[0].target, "win32-x64");
  assert.equal(builds[0].includeRunner, true);
  assert.match(ffmpegSummary({ status: "missing" }, "win32").join("\n"), /winget install Gyan\.FFmpeg/);
  assert.match(ffmpegSummary({ status: "existing", path: "C:\\ffmpeg\\ffmpeg.exe", hdrToneMapping: false }, "win32").join("\n"), /libplacebo/);

  // Windows preferFull 优先选择 WinGet 完整版；缺 FFmpeg 且有 winget 时自动安装 Gyan.FFmpeg
  const wingetFfmpeg = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WinGet\\Links\\ffmpeg.exe";
  const pathFfmpeg = "C:\\old-ffmpeg\\ffmpeg.exe";
  assert.equal(resolveFfmpegPath({
    platform: "win32",
    preferFull: true,
    execPath: "C:\\app\\node.exe",
    env: { LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local", PATH: "C:\\old-ffmpeg" },
    fileExists: (p) => p === wingetFfmpeg || p === pathFfmpeg
  }), wingetFfmpeg);

  const wingetRuns = [];
  let winInstalled = false;
  const winFfmpegResult = await ensureFfmpeg({
    platform: "win32",
    env: {},
    log: () => {},
    resolveImpl: () => (winInstalled ? wingetFfmpeg : null),
    findWingetImpl: () => "C:\\winget.exe",
    runImpl: async (...args) => { wingetRuns.push(args); winInstalled = true; return true; }
  });
  assert.deepEqual(winFfmpegResult, { status: "installed", path: wingetFfmpeg });
  assert.deepEqual(wingetRuns[0], ["C:\\winget.exe", ["install", "--id", "Gyan.FFmpeg", "--exact", "--source", "winget", "--accept-source-agreements", "--accept-package-agreements"]]);

  // CRLF config.toml 往返保留换行风格
  const crlf = 'model = "gpt-5"\r\n';
  const added = withPlanTool(crlf);
  assert.equal(hasPlanTool(added), true);
  assert.doesNotMatch(added, /[^\r]\n/);
  assert.equal(withoutPlanTool(added), crlf);
});

test("Windows 更新命令格式、缺失 codexHome 时写入计划提示与 .jsonl.zst 会话读取", async (t) => {
  const root = await temporary(t);

  // 1. Windows 源码手动更新命令使用单反斜杠 PowerShell 语法，不输出双反斜杠
  const updater = createUpdater({
    currentVersion: "0.5.10",
    install: { channel: "source", root: "C:\\Users\\me\\O'Neil\\agent-companion" },
    statePath: join(root, "update-state.json"),
    hostPlatform: "win32",
    logger: { info() {}, warn() {} },
    setTimer: () => 0,
    clearTimer() {}
  });
  t.after(() => updater.stop());
  const cmd = updater.status().command;
  assert.equal(cmd, "Set-Location 'C:\\Users\\me\\O''Neil\\agent-companion'; git pull; npm ci; npm start");
  assert.equal(cmd.includes("\\\\"), false);

  // 2. codexHome 尚不存在时开启「长任务先列计划」自动创建目录并可干净关闭
  const freshCodexHome = join(root, "fresh-codex");
  const hint = createPlanHint({ codexHome: freshCodexHome });
  assert.equal(await hint.set(true), true);
  assert.equal((await hint.status()).enabled, true);
  assert.equal((await hint.status()).planTool, "companion");
  assert.equal(await hint.set(false), true);
  assert.equal((await hint.status()).enabled, false);
  assert.equal((await hint.status()).planTool, "off");

  // 3. Codex Desktop .jsonl.zst 压缩会话记录读取（status / trace / sessionMeta / plan）
  if (typeof zlib.zstdCompress === "function") {
    const zstdCompressAsync = promisify(zlib.zstdCompress);
    const id = "01a114d7-7445-7c42-937c-88345fdf0df9";
    const createdDate = new Date(Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16));
    const pad = (n) => String(n).padStart(2, "0");
    const day = join(
      root, "zst-codex", "sessions",
      String(createdDate.getFullYear()), pad(createdDate.getMonth() + 1), pad(createdDate.getDate())
    );
    await mkdir(day, { recursive: true });
    const lines = [
      JSON.stringify({ timestamp: "2026-10-07T05:30:26.000Z", type: "session_meta", payload: { id, source: "vscode", originator: "Codex Desktop" } }),
      JSON.stringify({ timestamp: "2026-10-07T05:30:27.000Z", type: "event_msg", payload: { type: "task_started" } }),
      JSON.stringify({ timestamp: "2026-10-07T05:30:28.000Z", type: "response_item", payload: { type: "function_call", name: "update_plan", call_id: "c1", arguments: JSON.stringify({ plan: [{ step: "步骤一", status: "completed" }, { step: "步骤二", status: "in_progress" }] }) } }),
      JSON.stringify({ timestamp: "2026-10-07T05:30:35.000Z", type: "event_msg", payload: { type: "task_complete", last_agent_message: "核对完成。" } })
    ].join("\n") + "\n";
    const zstPath = join(day, `rollout-2026-10-07T13-30-26-${id}.jsonl.zst`);
    await writeFile(zstPath, await zstdCompressAsync(Buffer.from(lines, "utf8")));

    const sessions = new CodexSessions({ codexHome: join(root, "zst-codex"), now: () => Date.parse("2026-10-07T05:31:00.000Z") });
    assert.equal(await sessions.locate(id), zstPath);
    const meta = await sessions.sessionMeta(zstPath);
    assert.equal(meta.id, id);
    const st = await sessions.status(id);
    assert.equal(st.status, "idle");
    assert.equal(st.summary, "核对完成。");
    const tr = await sessions.trace(id);
    assert.equal(tr.turns.length, 1);
    assert.equal(tr.turns[0].status, "done");
    const plan = await sessions.plan(id);
    assert.equal(plan?.steps?.length, 2);
  }
});
