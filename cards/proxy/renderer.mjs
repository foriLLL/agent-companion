import { createTranslator } from "../../sdk/renderer.mjs";

export const titles = Object.freeze({ en: "Proxy Status" });

const REFRESH_MS = 30_000;
// 取消、实例替换和卡片关闭都不是需要提示用户的失败。
const SILENT_CODES = new Set(["ABORTED", "RPC_CANCELLED", "RPC_STALE_GENERATION", "CARD_DISABLED"]);
const REFRESH_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.3-3.45"/><path d="M13.2 2.8v2.3h-2.3"/></svg>';
// 标准 Lucide 24×24 线框图标：与设置页确认槽及卡片告警条保持统一视觉。
const RESTART_ICON = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/></svg>';
const WARN_ICON = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>';
// 平台拒绝重启时返回机器原因码，这里只展示对用户有意义的说明；{app} 换成宿主名。
const RESTART_REFUSALS = {
  "proxy-unreachable": ["本机代理端口没有响应，请先打开代理软件", "Local proxy port is not responding. Start your proxy app first."],
  busy: ["后台正在处理其他操作，请稍后再试", "Background service is busy. Please try again later."],
  "rate-limited": ["刚刚重启过，请稍后再试", "Recently restarted. Please try again later."],
  "not-running": ["{app} 未运行", "{app} is not running"],
  "multiple-instances": ["检测到多个 {app} 实例，请手动退出后重新打开", "Multiple {app} instances detected. Quit and reopen manually."],
  "foreign-debug": ["{app} 由其他工具以调试模式启动，请手动重启", "{app} was launched in debug mode by another tool. Please restart manually."],
  unknown: ["无法确认当前 {app} 进程", "Unable to identify the current {app} process"],
  stopped: ["后台服务正在停止", "Background service is stopping"],
  "native-helper-missing": ["缺少原生助手，请在设置里打开「通过代理启动」后手动重启 {app}", 'Native helper is missing. Enable "Launch with proxy" in Settings and restart {app} manually.'],
  unsupported: ["此系统暂不支持一键重启", "One-click restart is not supported on this platform"]
};

export function mount({ root, rpc, effects, signal, locale = "zh-CN" }) {
  const t = createTranslator(locale);
  root.innerHTML = `<style>
    :host{display:block;--text:var(--cc-card-fg-muted,color-mix(in srgb,currentColor 52%,transparent));
      --hover:var(--cc-card-hover,color-mix(in srgb,currentColor 5%,transparent));
      --accent:var(--cc-card-accent,#2563eb);
      font-family:var(--cc-card-font,var(--hg-font-family,inherit));letter-spacing:-.006em;-webkit-font-smoothing:antialiased}
    *{box-sizing:border-box}
    .row{display:flex;align-items:center;gap:8px;padding:10px calc(var(--cc-card-pad-x,13px) - 2px) 10px var(--cc-card-pad-x,13px);font-size:12px;line-height:1.35}
    .dot{flex:none;width:6px;height:6px;border-radius:50%;background:transparent;border:1px solid var(--text)}
    .dot[data-tone=ok]{background:var(--cc-ok,#238559);border-color:transparent}
    .dot[data-tone=warn]{background:var(--cc-warn,#9f4f0c);border-color:transparent}
    .text{flex:1;min-width:0;display:flex;align-items:baseline;gap:6px;overflow:hidden}
    strong{flex:none;font-weight:500;white-space:nowrap}
    .row[data-tone=warn] strong{color:var(--cc-warn,#9f4f0c)}
    .row[data-tone=off] strong{color:var(--text)}
    .meta{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11.5px;color:var(--text);font-variant-numeric:tabular-nums}
    .meta:empty{display:none}
    button{font:inherit;letter-spacing:inherit;cursor:pointer;transition:background-color .14s,color .14s,opacity .14s}
    button:focus-visible{outline:2px solid var(--cc-card-focus,color-mix(in srgb,currentColor 30%,transparent));outline-offset:1px}
    button:disabled{opacity:.5;cursor:default}
    .refresh{flex:none;display:grid;place-items:center;width:22px;height:22px;padding:0;border:0;border-radius:6px;
      background:transparent;color:var(--text)}
    .refresh:hover:not(:disabled){background:var(--hover);color:inherit}
    .refresh svg{display:block;width:13px;height:13px;fill:none;stroke:currentColor;stroke-width:1.4;stroke-linecap:round;stroke-linejoin:round}
    .refresh[data-busy] svg{animation:spin .75s linear infinite}
    .text-button{flex:none;height:24px;padding:0 9px;border:1px solid var(--cc-card-border-strong,color-mix(in srgb,currentColor 15%,transparent));border-radius:7px;font-size:11.5px;font-weight:500;white-space:nowrap;
      background:transparent;color:inherit}
    .text-button:hover:not(:disabled){background:var(--hover)}
    .text-button.primary{border-color:transparent;background:var(--cc-card-fg,var(--color-token-text-primary,CanvasText));color:var(--cc-card-bg,var(--color-token-main-surface-primary,Canvas))}
    .text-button.primary:hover:not(:disabled){opacity:.86}
    .ico{width:14px;height:14px;flex:none;fill:none;stroke:currentColor;stroke-width:1.85;stroke-linecap:round;stroke-linejoin:round}
    .confirm{display:grid;gap:7px;padding:9px 11px 10px 13px;border-top:1px solid var(--cc-card-border,color-mix(in srgb,currentColor 9%,transparent));
      background:color-mix(in srgb,currentColor 2.8%,transparent)}
    .confirm-head{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:600;color:var(--cc-card-fg,currentColor)}
    .confirm-head .ico{color:var(--cc-warn,#c76916)}
    .confirm p{margin:0;font-size:11.5px;line-height:1.45;color:color-mix(in srgb,currentColor 74%,transparent)}
    .confirm-actions{display:flex;align-items:center;justify-content:flex-end;gap:6px}
    .notice{display:flex;align-items:flex-start;gap:7px;margin:0 10px 9px 13px;padding:7px 9px;border-radius:9px;font-size:11.5px;line-height:1.45;
      color:var(--cc-card-fg,currentColor);background:color-mix(in srgb,currentColor 3.2%,transparent);border:1px solid var(--cc-card-border,color-mix(in srgb,currentColor 9%,transparent))}
    .notice-ico{display:none;margin-top:1px;color:var(--cc-warn,#c76916)}
    .notice[data-tone=warn] .notice-ico{display:inline-flex}
    .notice-text{min-width:0;flex:1;overflow-wrap:anywhere}
    [hidden]{display:none!important}
    @keyframes spin{to{transform:rotate(360deg)}}
    @media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
  </style><div class="row"><span class="dot" aria-hidden="true"></span><div class="text" role="status"><strong>${t("读取代理…", "Checking proxy…")}</strong><span class="meta"></span></div><button type="button" class="text-button restart" hidden>${t("以代理重启", "Restart with proxy")}</button><button type="button" class="refresh" aria-label="${t("刷新代理状态", "Refresh proxy status")}" title="${t("刷新", "Refresh")}">${REFRESH_ICON}</button></div><div class="confirm" role="group" aria-label="${t("确认以代理重启", "Confirm restart with proxy")}" tabindex="-1" hidden><div class="confirm-head">${RESTART_ICON}<span class="confirm-title"></span></div><p></p><div class="confirm-actions"><button type="button" class="text-button cancel">${t("取消", "Cancel")}</button><button type="button" class="text-button primary confirm-restart">${t("重启", "Restart")}</button></div></div><p class="notice" role="status" hidden><span class="notice-ico" aria-hidden="true">${WARN_ICON}</span><span class="notice-text"></span></p>`;
  const row = root.querySelector(".row");
  const dot = root.querySelector(".dot");
  const title = root.querySelector("strong");
  const meta = root.querySelector(".meta");
  const refreshButton = root.querySelector(".refresh");
  const restartButton = root.querySelector(".restart");
  const confirm = root.querySelector(".confirm");
  const confirmTitle = confirm.querySelector(".confirm-title");
  const confirmText = confirm.querySelector("p");
  const cancelButton = confirm.querySelector(".cancel");
  const confirmButton = confirm.querySelector(".confirm-restart");
  const notice = root.querySelector(".notice");
  const noticeText = notice.querySelector(".notice-text");
  let pending = null;
  let restarting = false;
  let appName = t("宿主应用", "Host App");
  let lastStatus = null;

  function show(tone, heading, text, hint = "") {
    row.dataset.tone = tone;
    dot.dataset.tone = tone;
    title.textContent = heading;
    meta.textContent = text;
    row.title = hint;
  }

  function say(text = "", tone = "") {
    noticeText.textContent = text;
    notice.hidden = !text;
    if (tone) notice.dataset.tone = tone; else delete notice.dataset.tone;
  }

  function closeConfirm(focus = false) {
    if (confirm.hidden) return;
    confirm.hidden = true;
    if (focus) (!restartButton.hidden ? restartButton : refreshButton).focus();
  }

  function canOfferRestart(status) {
    return status?.supported !== false && status?.running === true && status?.proxyPort === null && status?.canRestart === true;
  }

  function render(status) {
    lastStatus = status;
    const { supported = true, app = t("宿主应用", "Host App"), running, proxyPort, reachable, canRestart = false } = status;
    appName = app;
    const offerRestart = canOfferRestart(status);
    restartButton.hidden = !offerRestart || restarting;
    restartButton.title = t("正常退出并重新打开 {app}，让对话与界面请求都走本机代理", "Quit and reopen {app} gracefully to route traffic through the local proxy", { app });
    if (!offerRestart && !restarting) closeConfirm();
    if (!supported) {
      show("off", t("暂不检测代理", "Proxy check unsupported"), "", t("请在系统或 {app} 设置中配置网络代理", "Configure proxy in system or {app} settings", { app }));
    } else if (proxyPort === null) {
      show("off", t("未开启代理", "Proxy off"), running ? t("直连", "Direct") : t("{app} 未运行", "{app} not running", { app }),
        !running ? t("未找到 {app} 进程", "{app} process not found", { app })
          : canRestart ? t("点「以代理重启」让 {app} 走本机代理", 'Click "Restart with proxy" to route {app} through the local proxy', { app })
            : t("在设置里打开「通过代理启动」后重启 {app}", 'Enable "Launch with proxy" in Settings and restart {app}', { app }));
    } else if (reachable) {
      show("ok", t("代理已开启", "Proxy active"), `127.0.0.1:${proxyPort}`, t("已通过代理启动（127.0.0.1:{port}），对话与界面请求均走此代理", "Launched with proxy (127.0.0.1:{port})", { port: proxyPort }));
    } else {
      show("warn", t("代理无响应", "Proxy unreachable"), `127.0.0.1:${proxyPort}`, t("请检查代理软件是否在运行", "Check whether your proxy app is running"));
    }
  }

  function refresh() {
    if (pending) return pending;
    refreshButton.disabled = true;
    refreshButton.setAttribute("data-busy", "");
    pending = (async () => {
      try {
        const status = await rpc("status");
        if (!signal.aborted) render(status);
      } catch (error) {
        if (signal.aborted || SILENT_CODES.has(error?.code)) return;
        show("off", t("代理状态未知", "Proxy unknown"), t("读取失败", "Failed"), error?.message || t("读取失败，请稍后重试", "Failed to read status. Please retry."));
      } finally {
        pending = null;
        if (!signal.aborted) {
          refreshButton.disabled = false;
          refreshButton.removeAttribute("data-busy");
        }
      }
    })();
    return pending;
  }

  async function restart() {
    if (restarting) return;
    restarting = true;
    let accepted = false;
    // 禁用按钮前把焦点稳在确认区，避免键盘焦点掉到宿主 document.body。
    confirm.focus({ preventScroll: true });
    confirmButton.disabled = cancelButton.disabled = true;
    say(t("正在请求重启…", "Requesting restart…"));
    try {
      const result = await rpc("restart");
      if (signal.aborted) return;
      if (result?.accepted) {
        accepted = true;
        // 宿主马上会退出，页面随之销毁；万一没退（例如弹了确认框），按钮保持隐藏，下次刷新再按实际状态显示。
        closeConfirm();
        restartButton.hidden = true;
        say(t("正在以代理（127.0.0.1:{port}）重启 {app}…", "Restarting {app} with proxy (127.0.0.1:{port})…", { port: result.proxyPort, app: appName }));
        return;
      }
      const pair = RESTART_REFUSALS[result?.reason] ?? ["请求未被接受", "Request was rejected"];
      say(t("无法重启：{reason}", "Unable to restart: {reason}", { reason: t(pair[0], pair[1], { app: appName }) }), "warn");
    } catch (error) {
      if (signal.aborted || SILENT_CODES.has(error?.code)) return;
      say(t("无法重启：{msg}", "Unable to restart: {msg}", { msg: error?.message || t("后台服务出错", "Background service error") }), "warn");
    } finally {
      if (!signal.aborted) {
        restarting = false;
        confirmButton.disabled = cancelButton.disabled = false;
        if (!accepted) {
          restartButton.hidden = !canOfferRestart(lastStatus);
          closeConfirm(true);
        }
      }
    }
  }

  effects.listen(refreshButton, "click", () => { void refresh(); });
  effects.listen(restartButton, "click", () => {
    say();
    confirmTitle.textContent = t("确认以代理重启 {app}？", "Restart {app} with proxy?", { app: appName });
    confirmText.textContent = t("将正常退出并重新打开 {app}，未发送的输入可能丢失", "{app} will quit and reopen gracefully. Unsent input may be lost.", { app: appName });
    confirm.hidden = false;
    cancelButton.focus();
  });
  effects.listen(cancelButton, "click", () => closeConfirm(true));
  effects.listen(confirmButton, "click", () => { void restart(); });
  effects.listen(confirm, "keydown", (event) => {
    if (event.key !== "Escape" || restarting) return;
    event.preventDefault();
    closeConfirm(true);
  });
  // hidden=suspend：收起时平台暂停这个轮询，展开时由 visibilityChanged 立即补一次。
  effects.interval(() => { void refresh(); }, REFRESH_MS);
  void refresh();
  return {
    visibilityChanged({ visible }) { if (visible) void refresh(); },
    dispose() { root.replaceChildren(); }
  };
}
