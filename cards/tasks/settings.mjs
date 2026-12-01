import { alertLevel } from "./alerts.mjs";
import { createTranslator } from "../../sdk/renderer.mjs";

// 任务看板在 Companion 设置面板里的一节。平台按 manifest 标题建好分组，交给这里一套与面板一致的控件（kit），
// 控件改动只写本卡的 settings；本卡未启用时这些控件由平台一并禁用。
// - 「长任务先列计划」由后台写进 Codex 的全局指令文件（AGENTS.md），并在 config.toml 打开自带的 update_plan 工具；
//   关闭即删除。开启会改动所有新会话，所以先弹确认框，规则全文由平台提供（kit.codex.planHint），和后台写入的一致。
// - 「新会话自动加入看板」由后台扫描宿主新生成的会话记录，各平台都有。
// - 快捷键只在 macOS 显示（Linux 桌面环境自己占用 Alt+Tab，Ctrl+Tab 是 Codex 的切换标签页）。
// - 播放提醒：卡片里有视频在播时，任务需要你或完成就弹出提醒；「暂停」先暂停播放再提醒。
export function settings(kit) {
  const { group, node } = kit;
  const t = kit.t ?? createTranslator(kit.locale);
  const current = () => kit.settings();
  const off = () => !kit.enabled();
  const offHint = t("需先启用任务看板", "Enable Task Board first");

  const planHintHint = node("small");
  const planHint = kit.checkbox(group, t("长任务先列计划", "Plan first for long tasks"), "plan-hint", (value) => {
    if (!value || current().planHint === true) return { planHint: value };
    // 开启前先确认；卡片未启用或面板已关闭时只把开关拨回去。
    planHint.checked = false;
    if (off() || !kit.isOpen()) return null;
    preview.open = false;
    confirmation.open(cancelPlanHint);
    return null;
  }, planHintHint, off);
  const confirmation = kit.confirmation({
    label: t("确认修改 Codex 全局指令", "Confirm editing Codex global instructions"),
    className: "cc-plan-hint-confirm",
    onCancel(restoreFocus) { if (restoreFocus && kit.isOpen()) planHint.focus({ preventScroll: true }); }
  });
  const confirmHeading = t("开启将修改 Codex 全局指令", "This edits Codex global instructions");
  const title = kit.confirmHead ? kit.confirmHead("file", confirmHeading) : (() => {
    const heading = node("p");
    heading.append(node("strong", confirmHeading));
    return heading;
  })();
  const preview = node("details");
  preview.append(node("summary", t("查看将追加的完整规则与配置", "Preview rules & config to append")),
    node("pre", kit.codex.planHint.body), node("pre", kit.codex.planHint.toolSnippet));
  const confirmPlanHint = kit.button(t("同意修改并开启", "Confirm & enable"), () => {
    if (!confirmation.isOpen() || !kit.ready() || off()) return;
    planHint.focus({ preventScroll: true });
    confirmation.cancel(false);
    void kit.save({ planHint: true });
  }, { className: "cc-primary", disabled: off });
  const cancelPlanHint = kit.button(t("暂不开启", "Cancel"), () => confirmation.cancel());
  const actions = node("div", null, "cc-settings-actions");
  actions.append(cancelPlanHint, confirmPlanHint);
  confirmation.element.append(title,
    node("p", t(
      "将向 Codex 的全局 AGENTS.md 追加计划规则（若 AGENTS.override.md 非空，则写入它），并在 Codex 的 config.toml 里开启它自带的 update_plan 计划工具。规则会进入模型上下文，两处都影响所有新会话，而不只是看板中的任务。",
      "Appends planning rules to Codex global AGENTS.md (or non-empty AGENTS.override.md) and enables the built-in update_plan tool in config.toml. Both apply to all new sessions, not just board tasks."
    )),
    node("p", t(
      "用途：要求长任务先列计划并同步步骤状态。Codex 用 update_plan 工具报告进度，不会出现在对话里；工具不可用时才通过专用进度消息报告，供看板显示进度。不会改写你的输入消息，也不保证任务完成正确。",
      "Purpose: asks Codex to outline steps and sync progress for long tasks via update_plan (falling back to structured progress notes if unavailable) so Task Board can show step progress."
    )),
    node("p", t(
      "关闭后只删除这段规则和 Companion 写入的 update_plan 设置，保留原有指令与配置；你在 config.toml 里自己设置过 update_plan 的，以你的设置为准。已加载规则的会话不会自动撤回。",
      "Disabling cleanly removes only Companion's block and update_plan entry while preserving your existing rules and custom config. Already-running sessions keep their loaded context."
    )),
    preview, actions);
  group.append(confirmation.element);

  const autoAddHint = node("small");
  const autoAdd = kit.checkbox(group, t("新会话自动加入看板", "Auto-add new sessions"), "auto-add", (value) => ({ autoAdd: value }), autoAddHint, off);
  const switcherOff = () => off() || current().switcher === false;
  const switcherHint = node("small");
  const switcher = kit.checkbox(group, t("快捷键切换看板会话", "Keyboard task switcher"), "switcher", (value) => ({ switcher: value }), switcherHint, off);
  const switcherKeyHint = node("small");
  const switcherKey = kit.choice(group, t("切换键", "Shortcut key"), switcherKeyHint, "switcherKey", [["alt", "⌥ Tab"], ["ctrl", "⌃ Tab"]],
    (value) => ({ switcherKey: value }), switcherOff);
  const switcherAllHint = node("small");
  const switcherAll = kit.checkbox(group, t("也列出看板外的会话", "Include non-board sessions"), "switcher-all", (value) => ({ switcherAll: value }),
    switcherAllHint, switcherOff);
  for (const row of [switcher.parentNode, switcherKey.row, switcherAll.parentNode]) row.hidden = !kit.mac;
  const alertNote = node("p", null, "cc-settings-note");
  group.append(alertNote);
  const alertChoices = new Map();
  for (const [key, label, hint] of [
    ["alertAttention", t("任务需要你时", "When a task needs you"), t("提问、中断或长时间没有动静", "Questions, interruptions, or stalled runs")],
    ["alertDone", t("任务完成时", "When a task finishes"), t("回复结束", "Turn completed")]
  ]) {
    alertChoices.set(key, kit.choice(group, label, hint, key, [["off", t("关", "Off")], ["notify", t("提醒", "Notify")], ["pause", t("暂停", "Pause")]],
      (value) => ({ [key]: value }), off));
  }

  return {
    render() {
      const host = kit.host();
      const hostName = kit.hostName();
      const values = current();
      // 「长任务先列计划」写的是 Codex 的全局指令，只在 Codex 里显示。
      planHint.parentNode.hidden = host !== "codex";
      planHint.checked = values.planHint === true;
      planHintHint.textContent = off() ? offHint : t(
        "会修改 Codex 全局 AGENTS.md 并开启 update_plan 工具，影响所有新会话；仅用于列计划和同步进度。开启前需确认，关闭即删除",
        "Updates Codex global AGENTS.md and enables update_plan for all new sessions to track step progress. Requires confirmation; removed when off."
      );
      autoAdd.checked = values.autoAdd === true;
      autoAddHint.textContent = off() ? offHint : host === "codex"
        ? t("打开后在 Codex 里新开的会话自动加入，移出后不再加回；终端里的 Codex 和子代理不算", "Automatically pin new Codex desktop chats; removed ones stay removed (excludes CLI & sub-agents)")
        : t("打开后在 Antigravity 里新开的会话自动加入，移出后不再加回；命令行（agy）里的会话不算", "Automatically pin new Antigravity desktop chats; removed ones stay removed (excludes agy CLI)");
      switcher.checked = values.switcher !== false;
      const ctrl = values.switcherKey === "ctrl";
      const [held, symbol] = ctrl ? ["Control", "⌃"] : ["Option", "⌥"];
      switcherHint.textContent = off() ? offHint : t(
        "按住 {held} 连按 Tab 选择，松开即切换；{symbol}J 跳到需要你处理的会话",
        "Hold {held} and press Tab to switch tasks; press {symbol}J to jump to the next task needing attention",
        { held, symbol }
      );
      switcherKeyHint.textContent = host === "codex"
        ? t("⌃Tab 会盖掉 Codex 的切换标签页", "⌃Tab overrides Codex's native tab switch shortcut")
        : t("⌃Tab 可能和 Antigravity 自己的快捷键冲突", "⌃Tab may conflict with Antigravity shortcuts");
      for (const [value, input] of switcherKey) input.checked = value === (ctrl ? "ctrl" : "alt");
      switcherAll.checked = values.switcherAll === true;
      switcherAllHint.textContent = t(
        "切换面板里加上最近在 {host} 里打开过、但没加入看板的会话",
        "Also include recent {host} sessions not pinned to Task Board",
        { host: hostName }
      );
      alertNote.textContent = off() ? offHint : t(
        "卡片里有视频在播时，任务状态变化会弹出提醒；「暂停」会先暂停播放",
        'Show alerts on task updates while media is playing; "Pause" also pauses playback'
      );
      for (const [key, inputs] of alertChoices) {
        const level = alertLevel(values, key);
        for (const [value, input] of inputs) input.checked = value === level;
      }
    }
  };
}
