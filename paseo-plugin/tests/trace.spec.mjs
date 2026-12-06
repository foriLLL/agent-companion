// 任务看板悬停 Trace：Paseo timeline → 原版 Trace 数据（client/timeline-trace.ts），按需订阅与长轮询（client/trace-feed.ts），
// 以及任务数据源 rpc("trace") 的接线。条目形状照本机 Paseo 0.19.2 的真实 refetch / subscribe 结果
// （投影条目的 timestamp 是工具完成时刻、tool_lifecycle 合并了 running→completed；实时事件带 seq / timestamp）。
import assert from "node:assert/strict";
import { test } from "node:test";
import { createPaseoTaskSource } from "../client/drawer-tasks.ts";
import {
  TraceRecorder,
  endsWithQuestion,
  planSteps,
  reportedDurationMs,
  seqNeighborStarts,
  toolLabel,
  toolLane,
  traceSignature,
} from "../client/timeline-trace.ts";
import { MAX_IDLE_FEEDS, createTraceFeeds } from "../client/trace-feed.ts";

const T0 = Date.UTC(2026, 11, 6, 9, 11, 0);
const at = (seconds) => new Date(T0 + seconds * 1000).toISOString();
const ms = (seconds) => T0 + seconds * 1000;

let seq = 0;
function entry(seconds, item, { turnId = "turn-1", span = 0 } = {}) {
  const seqStart = ++seq;
  seq += span;
  return { provider: "antigravity", item, turnId, timestamp: at(seconds), seqStart, seqEnd: seq, sourceSeqRanges: [], collapsed: span ? ["tool_lifecycle"] : [] };
}
const shell = (callId, command, extra = {}) => ({ type: "tool_call", callId, name: "run_command", status: "completed", error: null, detail: { type: "shell", command, ...extra } });

function noBad(trace) {
  for (const turn of trace.turns) {
    for (const segment of turn.segments) {
      assert.ok(segment.start >= turn.start, `段不早于回合开始：${segment.label}`);
      if (segment.end !== null) assert.ok(segment.end >= segment.start, `没有负时长：${segment.label}`);
      if (turn.end !== null && segment.end !== null) assert.ok(segment.end <= turn.end, `段不晚于回合结束：${segment.label}`);
    }
  }
}

test("工具分泳道与说明：命令 / 读取 / 改文件 / 搜索 / 网页 / 子代理 / MCP / 问你；工具自报用时", () => {
  assert.equal(toolLane("run_command", { type: "shell" }), "shell");
  assert.equal(toolLane("read_file", { type: "read" }), "read");
  assert.equal(toolLane("Edit", { type: "edit" }), "edit");
  assert.equal(toolLane("Write", { type: "write" }), "edit");
  assert.equal(toolLane("Grep", { type: "search", toolName: "grep" }), "search");
  assert.equal(toolLane("WebSearch", { type: "search", toolName: "web_search" }), "web");
  assert.equal(toolLane("WebFetch", { type: "fetch" }), "web");
  assert.equal(toolLane("Task", { type: "sub_agent" }), "agent");
  assert.equal(toolLane("request_user_input", { type: "unknown" }), "you");
  assert.equal(toolLane("mcp__paseo__list_agents", { type: "unknown" }), "other", "名字里带 agents 的 MCP 工具不算子代理");
  assert.equal(toolLane("spawn_agent", { type: "unknown" }), "agent");
  assert.equal(toolLabel("run_command", { type: "shell", command: "git status\nmore" }), "运行 git status");
  assert.equal(toolLabel("read_file", { type: "read", filePath: "/a/b/c.ts" }, "en"), "Read c.ts");
  assert.equal(toolLabel("WebFetch", { type: "fetch", url: "https://example.com/x?y" }), "打开 example.com");
  assert.equal(toolLabel("mcp__paseo__list_agents", { type: "unknown" }), "MCP · paseo.list_agents");
  assert.equal(toolLabel("update_steps", { type: "unknown", input: { steps: [{ title: "a", status: "done" }] } }), "更新计划");
  assert.equal(reportedDurationMs({ durationMs: 1200 }), 1200);
  assert.equal(reportedDurationMs({ output: "Duration: 26s\\nCommand exited" }), 26_000);
  assert.equal(reportedDurationMs({ output: "no duration" }), null);
  assert.deepEqual(planSteps([{ title: "a", status: "done" }, { content: "b", status: "in_progress" }, { text: "c" }]), [
    { text: "a", status: "completed" },
    { text: "b", status: "in_progress" },
    { text: "c", status: "pending" },
  ]);
  assert.equal(endsWithQuestion("要我继续吗？"), true);
  assert.equal(endsWithQuestion("done."), false);
});

test("历史：投影条目的工具起点按 seq 邻居推算（并行的长命令横跨中间条目），模型段首尾相接；不出现负时长", () => {
  seq = 0;
  const entries = [
    entry(0, { type: "user_message", text: "push blog" }),
    entry(14, { type: "reasoning", text: "Images require exact placement" }),
    entry(20, shell("c1", "git status"), { span: 2 }),
    entry(25, { type: "reasoning", text: "Next" }),
    // 长命令：seqStart 紧跟上一条思考（25s 起），完成于 75s；中间夹着并行的读取与思考。
    entry(75, shell("c2", "ssh mini 'build'"), { span: 6 }),
    entry(80, { type: "assistant_message", text: "都推上去了。\n细节……" }),
  ];
  // 把长命令的 seq 区间撑到覆盖中间条目：中间两条读取用更早的 timestamp、更大的 seq。
  const long = entries[4];
  const read1 = { provider: "x", item: { type: "tool_call", callId: "r1", name: "read_file", status: "completed", error: null, detail: { type: "read", filePath: "/a/b.md" } }, turnId: "turn-1", timestamp: at(40), seqStart: long.seqStart + 1, seqEnd: long.seqStart + 2 };
  const think = { provider: "x", item: { type: "reasoning", text: "parse" }, turnId: "turn-1", timestamp: at(48), seqStart: long.seqStart + 3, seqEnd: long.seqStart + 3 };
  const all = [...entries, read1, think];
  const starts = seqNeighborStarts([...all].sort((a, b) => a.seqStart - b.seqStart));
  assert.ok(starts.every((value, index) => index === 0 || value !== null));

  const recorder = new TraceRecorder();
  recorder.history(all);
  const trace = recorder.build({ status: "idle", model: "gemini-4-neon", lastUsage: { inputTokens: 1000, cachedInputTokens: 9000, outputTokens: 1200, contextWindowMaxTokens: 1_048_576 } }, ms(90));
  noBad(trace);
  assert.equal(trace.turns.length, 1);
  const [turn] = trace.turns;
  assert.equal(turn.start, ms(0));
  assert.equal(turn.end, ms(80), "结束于最后一个事件");
  assert.equal(turn.status, "done");
  assert.equal(trace.model, "gemini-4-neon");
  assert.equal(trace.contextWindow, 1_048_576);
  const tool = (label) => turn.segments.find((segment) => segment.kind === "tool" && segment.label.includes(label));
  assert.deepEqual([tool("git status").start, tool("git status").end], [ms(14), ms(20)], "从上一条思考结束算起");
  assert.deepEqual([tool("ssh mini").start, tool("ssh mini").end], [ms(25), ms(75)], "并行长命令从 seq 上紧挨着的事件算起，不被中间条目截短");
  assert.equal(tool("b.md").lane, "read");
  assert.deepEqual([tool("b.md").start, tool("b.md").end], [ms(25), ms(40)]);
  const thinks = turn.segments.filter((segment) => segment.kind === "think");
  assert.deepEqual(thinks.map((segment) => [segment.start, segment.end]), [[ms(0), ms(14)], [ms(20), ms(25)], [ms(40), ms(48)]]);
  const reply = turn.segments.find((segment) => segment.kind === "reply");
  assert.equal(reply.label, "都推上去了。");
  // 最后一个已结束回合用 agent.lastUsage：输出 token 与速度挂在最后一段模型段上。
  assert.equal(turn.tokens.output, 1200);
  assert.equal(turn.tokens.input, 10_000);
  const busy = turn.segments.filter((segment) => segment.lane === "model").reduce((sum, segment) => sum + segment.end - segment.start, 0);
  const last = turn.segments.findLast((segment) => segment.lane === "model");
  assert.equal(last.tokens.output, 1200);
  assert.equal(last.tokens.perSecond, Math.round((1200 * 1000) / busy));
  assert.equal(turn.ttftMs, null, "历史回合没有可信的首字时间");
  assert.deepEqual(turn.notes, [], "已结束回合的最终答复不算进度说明");
});

test("历史：多回合按 turnId 切；工具自报用时优先；正在进行的最后一回合 end 为 null 并补「思考中」；没有 turnId 时按用户消息切", () => {
  seq = 0;
  const entries = [
    entry(0, { type: "user_message", text: "one" }, { turnId: "t1" }),
    entry(10, shell("a", "npm test", { output: "Duration: 4s\nok" }), { turnId: "t1", span: 1 }),
    entry(12, { type: "assistant_message", text: "测试过了，要我提交吗？" }, { turnId: "t1" }),
    entry(100, { type: "user_message", text: "two" }, { turnId: "t2" }),
    entry(105, { type: "reasoning", text: "think" }, { turnId: "t2" }),
  ];
  const recorder = new TraceRecorder();
  recorder.history(entries);
  const trace = recorder.build({ status: "running", activeTurn: { turnId: "t2", startedAt: at(100) } }, ms(110));
  noBad(trace);
  assert.equal(trace.turns.length, 2);
  const [first, second] = trace.turns;
  assert.equal(first.end, ms(12));
  assert.equal(first.asking, false, "只有最后一回合标「需要你」");
  const npm = first.segments.find((segment) => segment.kind === "tool");
  assert.deepEqual([npm.start, npm.end], [ms(6), ms(10)], "输出里的 Duration: 4s 倒推起点");
  assert.equal(second.end, null);
  assert.equal(second.status, "running");
  const live = second.segments.at(-1);
  assert.equal(live.kind, "think");
  assert.equal(live.end, null, "进行中的思考画成还在生长");

  // 没有 turnId 的 provider：用户消息开启新回合；最后一回合以问句结束 → asking。
  seq = 0;
  const plain = [
    entry(0, { type: "user_message", text: "a" }, { turnId: null }),
    entry(5, { type: "assistant_message", text: "好的" }, { turnId: null }),
    entry(50, { type: "user_message", text: "b" }, { turnId: null }),
    entry(55, { type: "assistant_message", text: "需要我继续吗？" }, { turnId: null }),
  ];
  const other = new TraceRecorder();
  other.history(plain);
  const built = other.build({ status: "idle" }, ms(60));
  assert.equal(built.turns.length, 2);
  assert.equal(built.turns[1].asking, true);
});

test("实时：turn_started → 思考分片并成一段 → 工具 running（参数补全）→ 并行工具 → completed → usage → turn_completed；TTFT 与 tok/s", () => {
  const recorder = new TraceRecorder({ locale: "en" });
  const send = (seconds, event) => recorder.stream(event, at(seconds));
  send(0, { type: "turn_started", provider: "claude", turnId: "t" });
  send(2, { type: "timeline", turnId: "t", item: { type: "reasoning", text: "Let me " } });
  send(4, { type: "timeline", turnId: "t", item: { type: "reasoning", text: "check" } });
  send(5, { type: "timeline", turnId: "t", item: { type: "tool_call", callId: "x", name: "Bash", status: "running", error: null, detail: { type: "shell", command: "" } } });
  send(6, { type: "timeline", turnId: "t", item: { type: "tool_call", callId: "x", name: "Bash", status: "running", error: null, detail: { type: "shell", command: "ls -la" } } });
  send(6.5, { type: "timeline", turnId: "t", item: { type: "tool_call", callId: "y", name: "Grep", status: "running", error: null, detail: { type: "search", query: "TODO", toolName: "grep" } } });
  const mid = recorder.build({ status: "running" }, ms(7));
  const midTurn = mid.turns.at(-1);
  assert.equal(midTurn.end, null);
  assert.deepEqual(
    midTurn.segments.filter((segment) => segment.kind === "tool").map((segment) => [segment.label, segment.end]),
    [["Run ls -la", null], ["Search TODO", null]],
    "参数补全后标签更具体；两个工具都还在跑",
  );
  assert.ok(!midTurn.segments.some((segment) => segment.end === null && segment.lane === "model"), "工具在跑时不补「思考中」");
  send(9, { type: "timeline", turnId: "t", item: { type: "tool_call", callId: "y", name: "Grep", status: "completed", error: null, detail: { type: "search", query: "TODO", toolName: "grep" } } });
  send(12, { type: "timeline", turnId: "t", item: { type: "tool_call", callId: "x", name: "Bash", status: "failed", error: "exit 1", detail: { type: "shell", command: "ls -la" } } });
  send(13, { type: "timeline", turnId: "t", item: { type: "assistant_message", text: "Done" } });
  send(14, { type: "timeline", turnId: "t", item: { type: "assistant_message", text: " now." } });
  send(14, { type: "usage_updated", provider: "claude", turnId: "t", usage: { outputTokens: 300 } });
  const streaming = recorder.build({ status: "running" }, ms(14));
  assert.equal(streaming.turns.at(-1).segments.at(-1).kind, "reply");
  assert.equal(streaming.turns.at(-1).segments.at(-1).end, null, "流式回复还在生长");
  assert.equal(streaming.turns.at(-1).notes.at(-1).text, "Done now.", "进行中的回合里回复算进度说明");
  send(15, { type: "turn_completed", provider: "claude", turnId: "t", usage: { inputTokens: 10, outputTokens: 400 } });
  const trace = recorder.build({ status: "idle" }, ms(20));
  noBad(trace);
  const [turn] = trace.turns;
  assert.deepEqual([turn.start, turn.end, turn.status], [ms(0), ms(15), "done"]);
  assert.equal(turn.ttftMs, 2000, "turn_started 到第一个思考分片");
  const kinds = turn.segments.map((segment) => [segment.kind, segment.start, segment.end]);
  assert.deepEqual(kinds, [
    ["think", ms(0), ms(4)],
    ["call", ms(4), ms(5)],
    ["tool", ms(5), ms(12)],
    ["tool", ms(6.5), ms(9)],
    ["reply", ms(12), ms(14)],
  ]);
  assert.equal(turn.segments[2].failed, true);
  assert.equal(turn.segments[2].lane, "shell");
  assert.equal(turn.segments[3].lane, "search");
  assert.equal(turn.tokens.output, 400, "turn_completed 的 usage 为准");
  const busy = 4000 + 1000 + 2000;
  assert.deepEqual(turn.segments[4].tokens, { output: 400, reasoning: 0, perSecond: Math.round((400 * 1000) / busy) });
});

test("实时：审批请求 → 「你」泳道段与 asking；处理后结束；取消 / 失败的回合状态；计划步骤带起止与推断", () => {
  const recorder = new TraceRecorder();
  const send = (seconds, event) => recorder.stream(event, at(seconds));
  send(0, { type: "turn_started", turnId: "t" });
  send(1, { type: "timeline", turnId: "t", item: { type: "todo", items: [{ text: "读代码", completed: false, status: "in_progress" }, { text: "改代码", completed: false }] } });
  send(3, { type: "permission_requested", turnId: "t", request: { id: "p1", name: "Bash", title: "运行 rm -rf build", kind: "tool" } });
  let trace = recorder.build({ status: "running", requiresAttention: true, attentionReason: "permission" }, ms(5));
  const you = trace.turns[0].segments.find((segment) => segment.lane === "you");
  assert.deepEqual([you.label, you.start, you.end], ["运行 rm -rf build", ms(3), null]);
  assert.equal(trace.turns[0].asking, true);
  send(8, { type: "permission_resolved", turnId: "t", requestId: "p1" });
  send(10, { type: "timeline", turnId: "t", item: { type: "todo", items: [{ text: "读代码", completed: true }, { text: "改代码", completed: true }] } });
  send(11, { type: "turn_canceled", turnId: "t", reason: "user" });
  trace = recorder.build({ status: "idle" }, ms(12));
  assert.equal(trace.turns[0].status, "stopped");
  assert.equal(trace.turns[0].segments.find((segment) => segment.lane === "you").end, ms(8));
  assert.deepEqual(trace.plan.steps, [
    { text: "读代码", status: "completed", start: ms(1), end: ms(10) },
    { text: "改代码", status: "completed", start: ms(10), end: ms(10), inferred: true },
  ]);
  assert.equal(trace.plan.createdAt, ms(1));

  const failed = new TraceRecorder();
  failed.stream({ type: "turn_started", turnId: "f" }, at(0));
  failed.stream({ type: "turn_failed", turnId: "f", error: "boom" }, at(3));
  assert.equal(failed.build({ status: "error" }, ms(4)).turns[0].status, "interrupted");
});

test("收尾：刚发出消息还没有事件时按 activeTurn 补一个进行中的回合；历史里在等审批时补「等你」段；最多 6 回合", () => {
  seq = 0;
  const recorder = new TraceRecorder();
  recorder.history([entry(0, { type: "user_message", text: "a" }, { turnId: "t1" }), entry(5, { type: "assistant_message", text: "ok" }, { turnId: "t1" })]);
  const fresh = recorder.build({ status: "running", activeTurn: { turnId: "t2", startedAt: at(30) } }, ms(31));
  assert.equal(fresh.turns.length, 2);
  assert.deepEqual([fresh.turns[1].start, fresh.turns[1].end, fresh.turns[1].segments[0].end], [ms(30), null, null]);

  seq = 0;
  const asking = new TraceRecorder();
  asking.history([entry(0, { type: "user_message", text: "a" }, { turnId: "t1" }), entry(5, { type: "reasoning", text: "x" }, { turnId: "t1" })]);
  const waiting = asking.build({ status: "running", requiresAttention: true, attentionReason: "permission", attentionTimestamp: at(6), pendingPermissions: [{ title: "Allow edit?" }] }, ms(9));
  const segment = waiting.turns[0].segments.find((item) => item.lane === "you");
  assert.deepEqual([segment.label, segment.start, segment.end], ["Allow edit?", ms(6), null]);
  assert.equal(waiting.turns[0].asking, true);

  const many = new TraceRecorder();
  for (let index = 0; index < 9; index += 1) {
    many.stream({ type: "turn_started", turnId: `t${index}` }, at(index * 10));
    many.stream({ type: "turn_completed", turnId: `t${index}` }, at(index * 10 + 5));
  }
  assert.equal(many.build({ status: "idle" }, ms(100)).turns.length, 6);
});

test("签名：内容不变签名不变（流式回复的分片不改变签名）；有新事件就变", () => {
  const recorder = new TraceRecorder();
  recorder.stream({ type: "turn_started", turnId: "t" }, at(0));
  recorder.stream({ type: "timeline", turnId: "t", item: { type: "assistant_message", text: "Hello" } }, at(1));
  const agent = { status: "running" };
  const first = traceSignature(recorder.build(agent, ms(2)));
  assert.equal(first.length, 16);
  assert.equal(traceSignature(recorder.build(agent, ms(3))), first, "时间流逝不改签名");
  recorder.stream({ type: "timeline", turnId: "t", item: { type: "assistant_message", text: "\n第二行……" } }, at(2));
  assert.equal(traceSignature(recorder.build(agent, ms(3))), first, "只往后面的行追加：显示的首行不变，签名不变，浮层不重画");
  recorder.stream({ type: "timeline", turnId: "t", item: { type: "assistant_message", text: "更多" } }, at(2.5));
  const second = traceSignature(recorder.build(agent, ms(3)));
  assert.equal(second, first);
  const fresh = new TraceRecorder();
  fresh.stream({ type: "turn_started", turnId: "t" }, at(0));
  fresh.stream({ type: "timeline", turnId: "t", item: { type: "assistant_message", text: "Hello" } }, at(1));
  fresh.stream({ type: "timeline", turnId: "t", item: { type: "assistant_message", text: " world" } }, at(2));
  assert.notEqual(traceSignature(fresh.build(agent, ms(3))), first, "首行（标签）变了：签名变");
  recorder.stream({ type: "timeline", turnId: "t", item: { type: "tool_call", callId: "z", name: "Read", status: "running", error: null, detail: { type: "read", filePath: "a" } } }, at(3));
  assert.notEqual(traceSignature(recorder.build(agent, ms(4))), first);
});

// ---------- 订阅与长轮询 ----------

/** 假的 paseo.agents.ref(id)：记录订阅 / 退订 / refetch，测试手动推实时事件。 */
function fakeTimeline({ entries = [], maxSeq = null, agent = null, refetchGate = null } = {}) {
  const log = { subscribes: 0, unsubscribes: 0, refetches: [], handlers: [] };
  const ref = (agentId) => ({
    timeline: {
      async refetch(options) {
        log.refetches.push([agentId, options]);
        if (refetchGate) await refetchGate.promise;
        if (log.fail) throw Object.assign(new Error("offline"), { code: "TRANSPORT" });
        const list = typeof entries === "function" ? entries() : entries;
        return { entries: list, agent, window: { maxSeq: maxSeq ?? list.reduce((max, item) => Math.max(max, item.seqEnd), 0) } };
      },
      subscribe(handler) {
        log.subscribes += 1;
        log.handlers.push(handler);
        let active = true;
        const unsubscribe = () => {
          if (!active) return;
          active = false;
          log.unsubscribes += 1;
        };
        return Object.assign(unsubscribe, { ready: Promise.resolve(), subscriptionId: "s" });
      },
    },
  });
  const push = (payload) => log.handlers.at(-1)?.(payload);
  return { log, ref, push };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));
const sleep = (value) => new Promise((resolve) => setTimeout(resolve, value));
function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("按需订阅：第一次请求才订阅并读历史；since 为空立即返回（含 now）；同签名长轮询等到新事件；读历史期间到达的事件按 seq 去重补上", async () => {
  seq = 0;
  const history = [entry(0, { type: "user_message", text: "go" }, { turnId: "t" }), entry(3, { type: "reasoning", text: "a" }, { turnId: "t" })];
  const gate = deferred();
  const timeline = fakeTimeline({ entries: history, agent: { status: "running", model: "m" }, refetchGate: gate });
  let agentStatus = "running";
  const feeds = createTraceFeeds({ ref: timeline.ref, agent: () => ({ status: agentStatus }), throttleMs: 5, lingerMs: 30 });
  assert.equal(feeds.size, 0);
  const firstPromise = feeds.request("a1", null, 0);
  await tick();
  assert.equal(timeline.log.subscribes, 1, "先订阅再读历史");
  assert.deepEqual(timeline.log.refetches[0][1], { direction: "tail", limit: 400, wholeTurns: true });
  // 读历史期间：一条已包含在历史里的事件（seq 2）与一条新事件（seq 3）。
  timeline.push({ agentId: "a1", event: { type: "timeline", turnId: "t", item: { type: "reasoning", text: "a" } }, timestamp: at(3), seq: 2 });
  timeline.push({ agentId: "a1", event: { type: "timeline", turnId: "t", item: { type: "tool_call", callId: "c", name: "Read", status: "running", error: null, detail: { type: "read", filePath: "x.ts" } } }, timestamp: at(4), seq: 3 });
  gate.resolve();
  const first = await firstPromise;
  assert.equal(first.threadId, "a1");
  assert.equal(typeof first.now, "number");
  assert.equal(first.model, null, "快照里没有 model 时用 refetch 不覆盖任务数据源的快照");
  const turn = first.turns[0];
  assert.equal(turn.segments.filter((segment) => segment.kind === "think").length, 1, "历史里已有的事件不重复记");
  assert.equal(turn.segments.at(-1).label, "读取 x.ts");
  assert.equal(turn.segments.at(-1).end, null);

  // 长轮询：签名相同则等，有新事件（节流后）返回新签名。
  const waiting = feeds.request("a1", first.sig, 5_000);
  await sleep(10);
  timeline.push({ agentId: "a1", event: { type: "timeline", turnId: "t", item: { type: "tool_call", callId: "c", name: "Read", status: "completed", error: null, detail: { type: "read", filePath: "x.ts" } } }, timestamp: at(6), seq: 4 });
  const next = await waiting;
  assert.notEqual(next.sig, first.sig);
  assert.equal(next.turns[0].segments.find((segment) => segment.kind === "tool").end, ms(6));
  // 超时：没有变化原样返回。
  const same = await feeds.request("a1", next.sig, 20);
  assert.equal(same.sig, next.sig);
  // Agent 快照变了（回合结束）：任务数据源通知后重新收尾。
  const statusWait = feeds.request("a1", next.sig, 5_000);
  await sleep(5);
  agentStatus = "idle";
  feeds.agentChanged("a1");
  const done = await statusWait;
  assert.notEqual(done.turns[0].end, null);
  // 没有请求在等超过 lingerMs：退订。
  assert.equal(timeline.log.unsubscribes, 0);
  await sleep(60);
  assert.equal(timeline.log.unsubscribes, 1, "浮层关了稍后退订，不空挂");
  assert.equal(feeds.size, 0);
  feeds.dispose();
});

test("释放：取消请求报 ABORTED 并按宽限退订；dispose 立即退订全部、正在等的请求以 CARD_DISABLED 结束；空闲订阅最多留几个", async () => {
  const timeline = fakeTimeline();
  const feeds = createTraceFeeds({ ref: timeline.ref, throttleMs: 5, lingerMs: 10_000 });
  const first = await feeds.request("a", null, 0);
  const controller = new AbortController();
  const aborted = feeds.request("a", first.sig, 5_000, controller.signal);
  await tick();
  controller.abort();
  await assert.rejects(aborted, (error) => error.code === "ABORTED");

  // 快速划过一串任务：空闲订阅超过上限时先退闲得最久的。
  for (const id of ["b", "c", "d"]) await feeds.request(id, null, 0);
  assert.equal(feeds.size, MAX_IDLE_FEEDS);
  assert.equal(timeline.log.unsubscribes, 4 - MAX_IDLE_FEEDS);

  const pending = feeds.request("d", (await feeds.request("d", null, 0)).sig, 5_000);
  await tick();
  feeds.dispose();
  await assert.rejects(pending, (error) => error.code === "CARD_DISABLED");
  assert.equal(feeds.size, 0);
  assert.equal(timeline.log.unsubscribes, timeline.log.subscribes, "全部退订，没有泄漏");
  await assert.rejects(feeds.request("e", null, 0), (error) => error.code === "CARD_DISABLED");
});

test("出错与重连：读历史失败报错并退订（下次重新订阅）；订阅出错关掉；subscription_restored / replacement 重读历史并保留实时看到的精确起点", async () => {
  const timeline = fakeTimeline();
  timeline.log.fail = true;
  const feeds = createTraceFeeds({ ref: timeline.ref, throttleMs: 5, lingerMs: 10_000, onError: () => {} });
  await assert.rejects(feeds.request("a", null, 0), (error) => error.code === "TRANSPORT");
  assert.equal(timeline.log.unsubscribes, 1);
  timeline.log.fail = false;
  await feeds.request("a", null, 0);
  assert.equal(timeline.log.subscribes, 2, "失败后重新订阅");
  timeline.push({ event: { type: "error", error: "gone" } });
  assert.equal(feeds.size, 0, "订阅出错即关掉");
  assert.equal(timeline.log.unsubscribes, 2);

  // 重连：实时看到的工具起点（seq 1 于 2s）在重读的历史里保留，而不是按 seq 邻居估计。
  seq = 0;
  let list = [];
  const live = fakeTimeline({ entries: () => list });
  const precise = createTraceFeeds({ ref: live.ref, throttleMs: 5, lingerMs: 10_000 });
  await precise.request("p", null, 0);
  live.push({ event: { type: "turn_started", turnId: "t" }, timestamp: at(0) });
  live.push({ event: { type: "timeline", turnId: "t", item: { type: "tool_call", callId: "k", name: "Bash", status: "running", error: null, detail: { type: "shell", command: "make" } } }, timestamp: at(2), seq: 1 });
  list = [
    { item: { type: "user_message", text: "go" }, turnId: "t", timestamp: at(0), seqStart: 0, seqEnd: 0 },
    { item: shell("k", "make"), turnId: "t", timestamp: at(9), seqStart: 1, seqEnd: 2 },
  ];
  live.push({ event: { type: "subscription_restored" }, subscriptionId: "s" });
  const after = await precise.request("p", null, 0);
  const tool = after.turns[0].segments.find((segment) => segment.kind === "tool");
  assert.deepEqual([tool.start, tool.end], [ms(2), ms(9)]);
  assert.equal(live.log.refetches.length, 2, "重连后重读历史");
  live.push({ event: { type: "replacement", epoch: "e2" } });
  await precise.request("p", null, 0);
  assert.equal(live.log.refetches.length, 3, "epoch 替换后重读历史");
  precise.dispose();
  assert.equal(live.log.unsubscribes, 1);
});

test("任务数据源接线：rpc(\"trace\") 按需订阅该 Agent 的 timeline；Agent 更新唤醒长轮询；dispose 退订", async () => {
  seq = 0;
  const timeline = fakeTimeline({ entries: [entry(0, { type: "user_message", text: "hi" }, { turnId: "t" }), entry(4, { type: "reasoning", text: "x" }, { turnId: "t" })] });
  let push = null;
  const agent = { id: "a1", title: "A", status: "running", createdAt: at(-60), metadata: {}, model: "claude-opus" };
  const client = {
    paseo: {
      agents: {
        subscribe(handler) {
          push = handler;
          return () => {};
        },
        list: async () => ({ entries: [{ agent }], pageInfo: { nextCursor: null }, subscription: { release: () => undefined } }),
        ref: (id) => ({ setMetadata: async () => {}, timeline: timeline.ref(id).timeline }),
      },
    },
    composers: () => [],
    openScreen: () => {},
  };
  const source = createPaseoTaskSource(client, { traceThrottleMs: 5, traceLingerMs: 10_000 });
  await source.rpc("list");
  assert.equal(source.traceSubscriptions(), 0, "没悬停任何任务时不订阅 timeline");
  const first = await source.rpc("trace", { threadId: "a1", since: null, waitMs: 0 });
  assert.equal(first.threadId, "a1");
  assert.equal(first.model, "claude-opus", "用任务数据源里的最新快照");
  assert.equal(first.turns[0].end, null);
  assert.equal(source.traceSubscriptions(), 1);
  const waiting = source.rpc("trace", { threadId: "a1", since: first.sig, waitMs: 5_000 });
  await sleep(5);
  push({ kind: "upsert", agent: { ...agent, status: "idle" } });
  const ended = await waiting;
  assert.equal(ended.turns[0].status, "done", "Agent 回合结束后 Trace 收尾");
  source.dispose();
  assert.equal(timeline.log.unsubscribes, 1, "看板卸载 / 换 host 时退订");
  assert.equal(source.traceSubscriptions(), 0);
});

test("token 没上报（ACP 只报上下文用量，如 Antigravity）：tokens.output 为 null，不当成 0，也不挂 tok/s", () => {
  seq = 0;
  const recorder = new TraceRecorder();
  recorder.history([
    entry(0, { type: "user_message", text: "hi" }),
    entry(10, { type: "reasoning", text: "think" }),
    entry(20, { type: "assistant_message", text: "done" }),
  ]);
  const onlyContext = recorder.build({ status: "idle", model: "gemini-4-neon", lastUsage: { contextWindowMaxTokens: 1_048_576, contextWindowUsedTokens: 5000 } }, ms(30));
  assert.equal(onlyContext.turns[0].tokens.output, null);
  assert.equal(onlyContext.turns[0].segments.some((segment) => segment.tokens), false);
  const none = recorder.build({ status: "idle", model: "gemini-4-neon", lastUsage: null }, ms(30));
  assert.equal(none.turns[0].tokens.output, null);
  const reported = recorder.build({ status: "idle", model: "x", lastUsage: { outputTokens: 0 } }, ms(30));
  assert.equal(reported.turns[0].tokens.output, 0, "报了 0 就是 0");
});
