import type {
  WireVoiceStatusResult,
  WireVoiceTestEndpointResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import { Cable, Mic, AudioLines } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { HudSelect } from "../HudSelect.tsx";
import { SettingsGroup, SettingsRow, SettingsSwitchRow, useSettingsPatch } from "./shared.tsx";

// Match the wire validator, including its rejection of normalized shorthand or octal IPv4.
function isLoopback(value: string) {
  const host = /^https?:\/\/(\[::1\]|localhost|127(?:\.\d{1,3}){3})(?::\d+)?(?:\/|$)/i.exec(
    value,
  )?.[1];
  if (!host || /[?#\\\p{Cc}]/u.test(value)) return false;
  try {
    return new URL(value).hostname === host.toLowerCase();
  } catch {
    return false;
  }
}

function useVoiceStatus() {
  const [status, setStatus] = useState<WireVoiceStatusResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const disposeRef = useRef<(() => void) | null>(null);
  const load = useCallback(() => {
    disposeRef.current?.();
    let disposed = false;
    const { getVoiceRuntime, getVoiceStatus } = useCockpitStore.getState();
    const { epoch } = getVoiceRuntime();
    const current = () => !disposed && epoch === getVoiceRuntime().epoch;
    void getVoiceStatus({}).then(
      (response) => {
        if (current()) setStatus(response);
      },
      (reason: unknown) => {
        if (current()) setError(errorMessageOf(reason));
      },
    );
    const cleanup = () => {
      disposed = true;
    };
    disposeRef.current = cleanup;
    return cleanup;
  }, []);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- Probe the server's PipeWire devices when opening Voice.
  useEffect(() => {
    load();
    return () => {
      disposeRef.current?.();
      disposeRef.current = null;
    };
  }, [load]);
  const refresh = () => {
    setStatus(null);
    setError(null);
    load();
  };
  return { status, error, refresh };
}

export function VoiceSettingsTab({
  onActionError,
}: {
  readonly onActionError: (message: string | null) => void;
}) {
  const t = useT("preferences");
  const voice = useCockpitStore((state) => state.settings?.voice);
  const { savingField, runPatch } = useSettingsPatch(onActionError);
  const saving = savingField === "voice";
  const dictationEnabled = voice?.externalDictationBridgeEnabled === true;
  const { status, error, refresh } = useVoiceStatus();
  const probing = !status && error === null;
  const ready =
    status?.platformSupported && status.pwRecordAvailable && status.pipewireSocketPresent;
  const deviceId = voice?.deviceId ?? "";
  const [urlInput, setUrlInput] = useState<string | null>(null);
  const [modelInput, setModelInput] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<WireVoiceTestEndpointResult | null>(null);
  if (!voice) return <span role="status">{t("Loading...")}</span>;
  const { local } = voice;
  const baseUrl = (urlInput ?? local.baseUrl).trim();
  const model = (modelInput ?? local.model).trim();
  const validUrl = isLoopback(baseUrl);
  const valid = validUrl && model.length > 0;
  const changed = baseUrl !== local.baseUrl || model !== local.model;
  const test = async () => {
    const { getVoiceRuntime, testVoiceEndpoint } = useCockpitStore.getState();
    const { epoch } = getVoiceRuntime();
    setTesting(true);
    setResult(null);
    try {
      const response = await testVoiceEndpoint({ baseUrl, model });
      if (epoch === getVoiceRuntime().epoch) setResult(response);
    } catch (reason) {
      if (epoch === getVoiceRuntime().epoch)
        setResult({ ok: false, latencyMs: 0, detail: errorMessageOf(reason) });
    } finally {
      setTesting(false);
    }
  };
  return (
    <div className="stg-stack">
      <SettingsGroup
        id="settings-group-voice"
        title={t("Voice capture")}
        icon={<Mic size={16} />}
        meta={
          <span
            role="status"
            className="stg-stamp"
            data-tone={probing ? "muted" : ready ? "ready" : "warn"}
          >
            {probing ? t("Checking...") : ready ? t("Ready") : t("Unavailable")}
          </span>
        }
      >
        <SettingsSwitchRow
          id="settings-voice-enabled"
          title={t("Enable voice recording")}
          description={t("Record into the composer and review the transcript before sending.")}
          checked={voice.enabled}
          disabled={saving}
          onToggle={(enabled) => void runPatch("voice", { voice: { enabled } })}
        />
        <SettingsRow
          label={t("PipeWire and pw-record")}
          description={
            status &&
            t("PipeWire: {socket} · pw-record: {recorder}", {
              socket: status.pipewireSocketPresent ? t("Ready") : t("Unavailable"),
              recorder: status.pwRecordAvailable ? t("Ready") : t("Unavailable"),
            })
          }
          control={
            <button type="button" className="stg-btn" disabled={probing} onClick={refresh}>
              {t("Refresh")}
            </button>
          }
          footer={
            <>
              {error && (
                <p role="alert" className="stg-note" data-tone="fail">
                  {error}
                </p>
              )}
              {status?.issues.map((issue) => (
                <p key={issue.code} role="alert" className="stg-note" data-tone="warn">
                  {issue.message}
                </p>
              ))}
            </>
          }
        />
        <SettingsRow
          labelFor="settings-voice-device"
          label={t("Microphone input")}
          control={
            <HudSelect
              id="settings-voice-device"
              className="w-full"
              value={deviceId}
              disabled={saving}
              onChange={(event) =>
                void runPatch("voice", { voice: { deviceId: event.target.value || null } })
              }
            >
              <option value="">{t("System default")}</option>
              {deviceId && !status?.devices.some((device) => device.id === deviceId) ? (
                <option value={deviceId}>{deviceId}</option>
              ) : null}
              {status?.devices.map((device) => (
                <option key={device.id} value={device.id}>
                  {device.label}
                </option>
              ))}
            </HudSelect>
          }
        />
        <SettingsRow
          labelFor="settings-voice-duration"
          label={t("Maximum duration")}
          control={
            <HudSelect
              id="settings-voice-duration"
              className="w-full"
              value={voice.maxDurationMs}
              disabled={saving}
              onChange={(event) =>
                void runPatch("voice", { voice: { maxDurationMs: Number(event.target.value) } })
              }
            >
              {![60_000, 120_000, 180_000, 300_000].includes(voice.maxDurationMs) ? (
                <option value={voice.maxDurationMs}>
                  {t("{seconds} s", { seconds: Math.round(voice.maxDurationMs / 1000) })}
                </option>
              ) : null}
              {[60, 120, 180, 300].map((seconds) => (
                <option key={seconds} value={seconds * 1000}>
                  {t("{seconds} s", { seconds })}
                </option>
              ))}
            </HudSelect>
          }
        />
      </SettingsGroup>
      <SettingsGroup
        id="settings-group-speech"
        title={t("Local speech-to-text")}
        icon={<AudioLines size={16} />}
      >
        <SettingsRow
          labelFor="settings-voice-url"
          label={t("Loopback base URL")}
          control={
            <input
              id="settings-voice-url"
              type="url"
              className="stg-input"
              data-mono="true"
              maxLength={2048}
              disabled={saving || testing}
              value={urlInput ?? local.baseUrl}
              aria-invalid={!validUrl}
              onChange={(event) => {
                setUrlInput(event.target.value);
                setResult(null);
              }}
            />
          }
          footer={
            !validUrl && (
              <p className="stg-note" role="alert" data-tone="fail">
                {t(
                  "Use HTTP or HTTPS on localhost, 127.x.x.x or [::1] without credentials, query or fragment.",
                )}
              </p>
            )
          }
        />
        <SettingsRow
          labelFor="settings-voice-model"
          label={t("Model")}
          control={
            <input
              id="settings-voice-model"
              className="stg-input"
              data-mono="true"
              maxLength={256}
              disabled={saving || testing}
              value={modelInput ?? local.model}
              aria-invalid={!model}
              onChange={(event) => {
                setModelInput(event.target.value);
                setResult(null);
              }}
            />
          }
        />
        <SettingsRow
          label={t("Speech endpoint")}
          description={t("Test reachability without recording audio.")}
          control={
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                className="stg-btn"
                disabled={!valid || testing || saving}
                onClick={() => void test()}
              >
                {testing ? t("Testing...") : t("Test connection")}
              </button>
              <button
                type="button"
                className="stg-btn"
                data-variant="primary"
                disabled={!changed || !valid || testing || saving}
                onClick={() =>
                  void runPatch(
                    "voice",
                    { voice: { local: { baseUrl, model } } },
                    {
                      onSuccess: () => {
                        setUrlInput(null);
                        setModelInput(null);
                      },
                    },
                  )
                }
              >
                {t("Save")}
              </button>
            </div>
          }
          footer={
            result && (
              <p
                className="stg-note"
                role={result.ok ? "status" : "alert"}
                data-tone={result.ok ? "ready" : "fail"}
              >
                {result.ok
                  ? t("OK · {latency} ms", { latency: result.latencyMs })
                  : (result.detail ?? t("Connection failed"))}
              </p>
            )
          }
        />
        <SettingsRow
          labelFor="settings-voice-language"
          label={t("Language")}
          control={
            <HudSelect
              id="settings-voice-language"
              className="w-full"
              value={voice.language}
              disabled={saving}
              onChange={(event) =>
                void runPatch("voice", { voice: { language: event.target.value } })
              }
            >
              {!["auto", "en", "sr", "de", "fr", "es", "ru"].includes(voice.language) ? (
                <option value={voice.language}>{voice.language}</option>
              ) : null}
              <option value="auto">{t("Auto (multilingual)")}</option>
              <option value="en">{t("English")}</option>
              <option value="sr">{t("Serbian")}</option>
              <option value="de">{t("German")}</option>
              <option value="fr">{t("French")}</option>
              <option value="es">{t("Spanish")}</option>
              <option value="ru">{t("Russian")}</option>
            </HudSelect>
          }
        />
      </SettingsGroup>
      <SettingsGroup
        id="settings-group-dictation"
        title={t("External dictation bridge")}
        icon={<Cable size={16} />}
      >
        <SettingsSwitchRow
          id="settings-external-dictation"
          title={t("External dictation bridge")}
          description={t(
            "Let a local dictation tool add or replace draft text without sending it.",
          )}
          checked={dictationEnabled}
          disabled={saving}
          onToggle={(nextChecked) => {
            void runPatch("voice", { voice: { externalDictationBridgeEnabled: nextChecked } });
          }}
        />
        {dictationEnabled ? (
          <div className="stg-row">
            <dl className="stg-facts">
              <dt>{t("Loopback URL")}</dt>
              <dd>POST /api/integrations/dictation/draft</dd>
              <dt>{t("Token path")}</dt>
              <dd>$HOBOTNICA_HOME/userdata/secrets/dictation-bridge-token</dd>
            </dl>
          </div>
        ) : null}
      </SettingsGroup>
    </div>
  );
}
