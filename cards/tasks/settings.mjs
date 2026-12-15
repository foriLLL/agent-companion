import { alertLevel } from "./alerts.mjs";
import { createTranslator } from "../../sdk/renderer.mjs";

// 任务看板在 Companion 设置面板里的一节。所有宿主差异均通过 kit.capabilities()、kit.planHint() 与 kit.hostName() 驱动，
// 零宿主名硬编码。
export function settings(kit) {
  const { group, node } = kit;
  const t = kit.t ?? createTranslator(kit.locale);
  const current = () => kit.settings();
  const off = () => !kit.enabled();
  const offHint = t("需先启用任务看板", "Enable Task Board first");
  const pickText = (pair, fallbackZh, fallbackEn, vars) => (
    pair && typeof pair.zh === "string" && typeof pair.en === "string"
      ? t(pair.zh, pair.en, vars)
      : t(fallbackZh, fallbackEn, vars)
  );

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
    label: t("确认修改全局指令", "Confirm editing global instructions"),
    className: "cc-plan-hint-confirm",
    onCancel(restoreFocus) { if (restoreFocus && kit.isOpen()) planHint.focus({ preventScroll: true }); }
  });
  const confirmHeading = node("strong");
  const title = kit.confirmHead ? kit.confirmHead("file", "") : node("p");
  const titleStrong = title.querySelector?.("strong") ?? confirmHeading;
  if (!title.querySelector?.("strong")) title.append(confirmHeading);
  const descriptionWrap = node("div");
  const preview = node("details");
  const previewSummary = node("summary", t("查看将追加的完整规则与配置", "Preview rules & config to append"));
  const previewBody = node("pre");
  const previewSnippet = node("pre");
  preview.append(previewSummary, previewBody, previewSnippet);
  const confirmPlanHint = kit.button(t("同意修改并开启", "Confirm & enable"), () => {
    if (!confirmation.isOpen() || !kit.ready() || off()) return;
    planHint.focus({ preventScroll: true });
    confirmation.cancel(false);
    void kit.save({ planHint: true });
  }, { className: "cc-primary", disabled: off });
  const cancelPlanHint = kit.button(t("暂不开启", "Cancel"), () => confirmation.cancel());
  const actions = node("div", null, "cc-settings-actions");
  actions.append(cancelPlanHint, confirmPlanHint);
  confirmation.element.append(title, descriptionWrap, preview, actions);
  group.append(confirmation.element);

  let renderedPlanHintRef = null;
  function syncPlanHintMeta(info, hostName) {
    if (!info || renderedPlanHintRef === info) return;
    renderedPlanHintRef = info;
    confirmation.element.setAttribute("aria-label", pickText(
      info.confirmLabel,
      "确认修改 {host} 全局指令",
      "Confirm editing {host} global instructions",
      { host: hostName }
    ));
    titleStrong.textContent = pickText(
      info.confirmHeading,
      "开启将修改 {host} 全局指令",
      "This edits {host} global instructions",
      { host: hostName }
    );
    descriptionWrap.replaceChildren(
      ...(Array.isArray(info.description) ? info.description : []).map((item) => node("p", pickText(item, "", "")))
    );
    previewBody.textContent = info.body ?? "";
    previewBody.hidden = !info.body;
    previewSnippet.textContent = info.toolSnippet ?? "";
    previewSnippet.hidden = !info.toolSnippet;
  }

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
      const capabilities = kit.capabilities?.() ?? {};
      const hostName = kit.hostName();
      const planHintInfo = kit.planHint?.() ?? null;
      const values = current();
      const hasPlanHint = capabilities.planHint === true && Boolean(planHintInfo);
      planHint.parentNode.hidden = !hasPlanHint;
      if (hasPlanHint) syncPlanHintMeta(planHintInfo, hostName);
      planHint.checked = values.planHint === true;
      planHintHint.textContent = off() ? offHint : pickText(
        planHintInfo?.hintText,
        "会修改 {host} 全局指令以开启计划进度跟踪；开启前需确认，关闭即删除",
        "Updates {host} global instructions to track step progress. Requires confirmation; removed when off.",
        { host: hostName }
      );
      autoAdd.checked = values.autoAdd === true;
      autoAddHint.textContent = off() ? offHint : pickText(
        capabilities.autoAddHint,
        "打开后在 {host} 里新开的会话自动加入，移出后不再加回",
        "Automatically pin new {host} desktop chats; removed ones stay removed",
        { host: hostName }
      );
      switcher.checked = values.switcher !== false;
      const ctrl = values.switcherKey === "ctrl";
      const [held, symbol] = ctrl ? ["Control", "⌃"] : ["Option", "⌥"];
      switcherHint.textContent = off() ? offHint : t(
        "按住 {held} 连按 Tab 选择，松开即切换；{symbol}J 跳到需要你处理的会话",
        "Hold {held} and press Tab to switch tasks; press {symbol}J to jump to the next task needing attention",
        { held, symbol }
      );
      switcherKeyHint.textContent = pickText(
        capabilities.shortcutsHint,
        "⌃Tab 可能和 {host} 自己的快捷键冲突",
        "⌃Tab may conflict with {host} shortcuts",
        { host: hostName }
      );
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
