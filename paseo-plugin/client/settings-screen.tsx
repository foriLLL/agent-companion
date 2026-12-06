import { type PluginSurfaceProps, useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import {
  Loading,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { Platform, Text } from "react-native";
import type { z } from "zod";
import { type AlertLevel, attentionTestRpc, type CompanionSettings, companionSettings, statusRpc } from "../shared/contracts.ts";
import { messages } from "./i18n.ts";

const statusOutput = statusRpc.output;
type StatusSchema = typeof statusOutput;
type Status = z.output<StatusSchema>;

/** Agent Companion 设置：功能开关、提醒级别、长任务先列计划与诊断。 */
export function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(companionSettings);
  const fetchStatus = useRpc(statusRpc);
  const sendTest = useRpc(attentionTestRpc);
  const [status, setStatus] = useState(null as Status | null);
  const [statusError, setStatusError] = useState(null as string | null);
  const [testResult, setTestResult] = useState(null as string | null);
  const [testing, setTesting] = useState(false);

  const refreshStatus = useCallback(() => {
    fetchStatus({})
      .then((next) => {
        setStatus(next);
        setStatusError(null);
      })
      .catch((error: unknown) => setStatusError(error instanceof Error ? error.message : String(error)));
  }, [fetchStatus]);

  // 诊断会让后台加载媒体核心：只在会显示媒体的桌面 / 网页端请求。
  const isWeb = Platform.OS === "web";
  useEffect(() => {
    if (isWeb) refreshStatus();
  }, [isWeb, refreshStatus]);

  if (settings.status === "loading") return <Loading />;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title={t("plugin.settings")}>
        <SettingsRow label={t("settings.loading")} error={settings.error} />
      </SettingsSection>
    );
  }

  const values = settings.values;
  const disabled = settings.saving;
  const save = (patch: Partial<CompanionSettings>) => {
    void settings.save({ ...values, ...patch }, settings.revision);
  };
  const levels: { label: string; value: AlertLevel }[] = [
    { label: t("settings.off"), value: "off" },
    { label: t("settings.notify"), value: "notify" },
    { label: t("settings.pause"), value: "pause" },
  ];
  const missing = t("settings.missing");

  return (
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: layout.compact ? 12 : 24, gap: layout.compact ? 16 : 24 }}>
      <SettingsSection title={t("settings.cards")}>
        <SettingsCard>
          <SettingsSwitch label={t("settings.usage")} value={values.usage} disabled={disabled} onValueChange={(usage) => save({ usage })} />
          <SettingsSwitch label={t("settings.tasks")} value={values.tasks} disabled={disabled} onValueChange={(tasks) => save({ tasks })} />
          {/* 只作用于桌面 / 网页端全局抽屉里的任务看板。 */}
          {isWeb ? (
            <SettingsSwitch
              label={t("settings.tasksAutoAdd")}
              hint={t("settings.tasksAutoAddHint")}
              value={values.tasksAutoAdd}
              disabled={disabled || !values.tasks}
              onValueChange={(tasksAutoAdd) => save({ tasksAutoAdd })}
            />
          ) : null}
          {/* 红果 / Emby 只在桌面端和网页端可用；手机上不显示，也不能改所有客户端共用的媒体开关。 */}
          {isWeb ? (
            <SettingsSwitch label={t("settings.hongguo")} value={values.hongguo} disabled={disabled} onValueChange={(hongguo) => save({ hongguo })} />
          ) : null}
          {isWeb ? (
            <SettingsSwitch label={t("settings.emby")} value={values.emby} disabled={disabled} onValueChange={(emby) => save({ emby })} />
          ) : null}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={t("settings.alerts")}>
        <SettingsCard>
          <SettingsSelect
            label={t("settings.alertAttention")}
            value={values.alertAttention}
            options={levels}
            disabled={disabled || !values.tasks}
            onValueChange={(alertAttention) => save({ alertAttention })}
          />
          <SettingsSelect
            label={t("settings.alertDone")}
            value={values.alertDone}
            options={levels}
            disabled={disabled || !values.tasks}
            onValueChange={(alertDone) => save({ alertDone })}
          />
          <SettingsSwitch
            label={t("settings.planHint")}
            hint={t("settings.planHintHint")}
            value={values.planHint}
            disabled={disabled}
            onValueChange={(planHint) => save({ planHint })}
          />
          <SettingsAction
            label={t("settings.test")}
            hint={testResult ?? undefined}
            actionLabel={t("settings.testAction")}
            disabled={testing || !values.tasks}
            onPress={() => {
              setTesting(true);
              sendTest({})
                .then((result) => setTestResult(t("settings.testResult", { count: result.delivered, status: result.notification })))
                .catch((error: unknown) => setTestResult(error instanceof Error ? error.message : String(error)))
                .finally(() => setTesting(false));
            }}
          />
        </SettingsCard>
        {settings.saveError ? <Text style={{ color: theme.colors.statusDanger, fontSize: 12 }}>{settings.saveError}</Text> : null}
      </SettingsSection>
      {isWeb ? (
        <SettingsSection title={t("settings.diagnostics")}>
          <SettingsCard>
            <SettingsRow label={t("settings.core")} hint={status?.coreVersion ?? status?.coreError ?? missing} error={statusError} />
            <SettingsRow label={t("settings.ffmpeg")} hint={status?.ffmpegPath ?? missing} />
            <SettingsRow label={t("settings.hongguoRuntime")} hint={status?.hongguoRuntime ?? missing} />
            <SettingsRow label={t("settings.sessions")} hint={String(status?.activeSessions ?? 0)} />
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </ScrollView>
  );
}
