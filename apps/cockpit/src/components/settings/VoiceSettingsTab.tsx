import type {
  WireVoiceStatusResult,
  WireVoiceSettings,
  WireVoiceShortcutBinding,
  WireModelSelection,
  WireVoiceTestEndpointResult,
} from "@hobotnica/contracts/cockpitWireTypes";
import { findVoiceDictionaryCollisions } from "@hobotnica/shared/voiceDictionary";
import { isValidLoopbackSttBaseUrl } from "@hobotnica/shared/hostClassification";
import {
  DEFAULT_VOICE_SHORTCUT,
  VOICE_DICTIONARY_MAX_ALIASES,
  VOICE_DICTIONARY_MAX_ENTRIES,
  VOICE_DICTIONARY_MAX_TERM_LENGTH,
} from "@hobotnica/shared/wireConstants";
import { Cable, Mic, AudioLines, Keyboard, BookOpen, Sparkles } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { getT, useT } from "../../i18n/index.ts";
import { useCockpitStore } from "../../state/cockpitStore.ts";
import { errorMessageOf } from "../../state/valueHelpers.ts";
import { isImeKeyEvent } from "../../state/cockpitHelpers.ts";
import { setVoiceShortcutRecorderActive } from "../../state/voiceBridge.ts";
import { SHORTCUT, workspaceCommand } from "../../state/workspaceShortcuts.ts";
import { formatShortcut, KEYBINDING_REFERENCE_ROWS } from "./KeybindingsTab.tsx";
import { HudSelect } from "../HudSelect.tsx";
import {
  encodeModelSelectionKey,
  decodeModelSelectionKey,
  SettingsGroup,
  SettingsRow,
  SettingsSwitchRow,
  useSettingsDraft,
  useSettingsPatch,
} from "./shared.tsx";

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

function EndpointTestResult({ result }: { readonly result: WireVoiceTestEndpointResult | null }) {
  const t = useT("preferences");
  if (!result) return null;
  const { ok, loadedModels, modelMatched, realtimeReady } = result;
  return (
    <div className="space-y-2" role={ok ? "status" : "alert"}>
      <div className="stg-note" data-tone={ok ? "ready" : "fail"}>
        <div>
          {ok
            ? t("OK · {latency} ms", { latency: result.latencyMs })
            : (result.detail ?? t("Connection failed"))}
          {!!loadedModels?.length && (
            <p>{t("Loaded models: {models}", { models: loadedModels.join(", ") })}</p>
          )}
          {realtimeReady !== undefined && (
            <p>
              {realtimeReady
                ? t("Realtime handshake: Ready")
                : t("Realtime handshake: Unavailable")}
            </p>
          )}
        </div>
      </div>
      {modelMatched === false && (
        <p className="stg-note" data-tone="warn">
          {t("The configured model was not found in the loaded models.")}
        </p>
      )}
    </div>
  );
}

const METER_BARS = 24;
type MicLevel = { readonly rms: number; readonly peak: number };

function MicrophoneTest({
  deviceId,
  epoch,
}: {
  readonly deviceId: string | null;
  readonly epoch: number;
}) {
  const t = useT("preferences");
  const [levels, setLevels] = useState<readonly MicLevel[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const testing = levels !== null;

  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- Own the microphone stream only while this device and session are being tested.
  useEffect(() => {
    if (!testing) return;
    const runtime = () => useCockpitStore.getState().getVoiceRuntime();
    const { client, epoch: currentEpoch } = runtime();
    let disposed = false;
    const stop = (message?: string) => {
      if (disposed) return;
      setLevels(null);
      if (message && runtime().epoch === epoch) setError(message);
    };
    if (currentEpoch !== epoch) return stop();
    if (!client) return stop(getT("shell")("Connect to the server to record audio."));
    try {
      const stream = client.subscribe(
        "voice.captureSession",
        { mode: "test_mic", deviceId },
        {
          onValue(event) {
            if (disposed) return;
            if (runtime().epoch !== epoch) return stop();
            if (event.type === "level") {
              setLevels((previous) => previous && [...previous.slice(1 - METER_BARS), event]);
            } else if (event.type === "error") stop(event.message);
            else if (event.type === "cancelled" || event.type === "completed") stop();
          },
          onError: (reason) => stop(errorMessageOf(reason)),
          onEnd: () => stop(),
        },
      );
      return () => {
        disposed = true;
        stream.unsubscribe();
      };
    } catch (reason) {
      stop(errorMessageOf(reason));
    }
  }, [testing, deviceId, epoch]);

  return (
    <>
      {levels && (
        <>
          <svg
            role="meter"
            aria-label={t("Microphone input")}
            aria-valuemin={0}
            aria-valuemax={1}
            aria-valuenow={levels.at(-1)?.peak ?? 0}
            width="72"
            height="18"
            viewBox="0 0 72 18"
            shapeRendering="crispEdges"
          >
            {Array.from({ length: METER_BARS }, (_, i) => {
              const { rms, peak } = levels.at(i - METER_BARS) ?? { rms: 0, peak: 0 };
              const height = 2 + Math.round(Math.sqrt(rms) * 8) * 2;
              return (
                <rect
                  key={i}
                  x={i * 3}
                  y={(18 - height) / 2}
                  width={2}
                  height={height}
                  fill={peak >= 0.98 ? "var(--status-failed)" : "var(--accent-brand)"}
                />
              );
            })}
          </svg>
          {levels.length > 0 && levels.every(({ peak }) => peak < 0.01) && (
            <span role="status" className="stg-stamp" data-tone="warn">
              {t("No sound detected")}
            </span>
          )}
        </>
      )}
      <button
        type="button"
        className="stg-btn"
        onClick={() => {
          setError(null);
          setLevels(testing ? null : []);
        }}
      >
        {testing ? t("Stop test") : t("Test microphone")}
      </button>
      {error && (
        <p role="alert" className="stg-note" data-tone="fail">
          {error}
        </p>
      )}
    </>
  );
}

export function VoiceSettingsTab({
  onActionError,
}: {
  readonly onActionError: (message: string | null) => void;
}) {
  const t = useT("preferences");
  const voice = useCockpitStore((state) => state.settings?.voice);
  const { savingFields, runPatch } = useSettingsPatch(onActionError);
  const saving = savingFields.has("voice");
  const dictationEnabled = voice?.externalDictationBridgeEnabled === true;
  const { status, error, refresh } = useVoiceStatus();
  const probing = !status && error === null;
  const ready =
    status?.platformSupported && status.pwRecordAvailable && status.pipewireSocketPresent;
  const deviceId = voice?.deviceId ?? "";
  const epoch = useCockpitStore((state) => state.getVoiceRuntime().epoch);
  const [urlInput, setUrlInput] = useState<string | null>(null);
  const [modelInput, setModelInput] = useState<string | null>(null);
  const [finalUrlInput, setFinalUrlInput] = useState<string | null>(null);
  const [finalModelInput, setFinalModelInput] = useState<string | null>(null);
  const [testTarget, setTestTarget] = useState<"live" | "final" | null>(null);
  const testing = testTarget !== null;
  const [result, setResult] = useState<WireVoiceTestEndpointResult | null>(null);
  const [finalResult, setFinalResult] = useState<WireVoiceTestEndpointResult | null>(null);
  const baseUrl = (urlInput ?? voice?.local.baseUrl ?? "").trim();
  const model = (modelInput ?? voice?.local.model ?? "").trim();
  const changed = !!voice && (baseUrl !== voice.local.baseUrl || model !== voice.local.model);
  const finalUrl = (finalUrlInput ?? voice?.local.finalPass.baseUrl ?? "").trim();
  const finalModel = (finalModelInput ?? voice?.local.finalPass.model ?? "").trim();
  const finalPassChanged =
    !!voice &&
    voice.local.finalPass.enabled &&
    (finalUrl !== (voice.local.finalPass.baseUrl ?? "") ||
      finalModel !== (voice.local.finalPass.model ?? ""));
  useSettingsDraft(changed || finalPassChanged);
  if (!voice) return <span role="status">{t("Loading...")}</span>;
  const { local } = voice;
  const { finalPass } = local;
  const validUrl = isValidLoopbackSttBaseUrl(baseUrl);
  const valid = validUrl && model.length > 0;
  const validFinalUrl = finalUrl === "" || isValidLoopbackSttBaseUrl(finalUrl);
  const effectiveFinalUrl = finalUrl || baseUrl;
  const effectiveFinalModel = finalModel || model;
  const validFinalTarget =
    isValidLoopbackSttBaseUrl(effectiveFinalUrl) && effectiveFinalModel.length > 0;
  // An empty final-pass field inherits the live value, so live edits invalidate both results.
  const clearResults = () => {
    setResult(null);
    setFinalResult(null);
  };
  const test = async (
    target: "live" | "final",
    endpoint: { readonly baseUrl: string; readonly model: string },
  ) => {
    const { getVoiceRuntime, testVoiceEndpoint } = useCockpitStore.getState();
    const { epoch } = getVoiceRuntime();
    const publish = target === "live" ? setResult : setFinalResult;
    setTestTarget(target);
    publish(null);
    try {
      const response = await testVoiceEndpoint(endpoint);
      if (epoch === getVoiceRuntime().epoch) publish(response);
    } catch (reason) {
      if (epoch === getVoiceRuntime().epoch)
        publish({ ok: false, latencyMs: 0, detail: errorMessageOf(reason) });
    } finally {
      setTestTarget(null);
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
            <>
              {status?.micTestSupported === true && (
                <MicrophoneTest
                  key={`${epoch}:${deviceId}`}
                  deviceId={voice.deviceId}
                  epoch={epoch}
                />
              )}
              <button type="button" className="stg-btn" disabled={probing} onClick={refresh}>
                {t("Refresh")}
              </button>
            </>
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
                  {device.isDefault
                    ? t("{label} (Default)", { label: device.label })
                    : device.label}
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
      <ShortcutSettings voice={voice} saving={saving} runPatch={runPatch} />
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
                clearResults();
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
                clearResults();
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
                onClick={() => void test("live", { baseUrl, model })}
              >
                {testTarget === "live" ? t("Testing...") : t("Test connection")}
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
          footer={<EndpointTestResult result={result} />}
        />
        <SettingsSwitchRow
          id="settings-voice-final-pass-enabled"
          title={t("Offline final pass")}
          description={t(
            "Re-transcribe the full recording after stopping for higher accuracy while keeping live streaming preview.",
          )}
          checked={finalPass.enabled}
          disabled={saving || testing}
          onToggle={(enabled) => {
            if (!enabled) {
              setFinalUrlInput(null);
              setFinalModelInput(null);
              setFinalResult(null);
            }
            void runPatch("voice", { voice: { local: { finalPass: { enabled } } } });
          }}
        />
        {finalPass.enabled ? (
          <>
            <SettingsRow
              nested
              labelFor="settings-voice-final-pass-url"
              label={t("Final pass URL")}
              control={
                <input
                  id="settings-voice-final-pass-url"
                  type="url"
                  className="stg-input"
                  data-mono="true"
                  maxLength={2048}
                  placeholder={t("Same as live endpoint")}
                  disabled={saving || testing}
                  value={finalUrlInput ?? finalPass.baseUrl ?? ""}
                  aria-invalid={!validFinalUrl}
                  onChange={(event) => {
                    setFinalUrlInput(event.target.value);
                    setFinalResult(null);
                  }}
                />
              }
              footer={
                !validFinalUrl && (
                  <p className="stg-note" role="alert" data-tone="fail">
                    {t(
                      "Use HTTP or HTTPS on localhost, 127.x.x.x or [::1] without credentials, query or fragment.",
                    )}
                  </p>
                )
              }
            />
            <SettingsRow
              nested
              labelFor="settings-voice-final-pass-model"
              label={t("Final pass model")}
              control={
                <input
                  id="settings-voice-final-pass-model"
                  className="stg-input"
                  data-mono="true"
                  maxLength={256}
                  placeholder={t("Same as live model")}
                  disabled={saving || testing}
                  value={finalModelInput ?? finalPass.model ?? ""}
                  onChange={(event) => {
                    setFinalModelInput(event.target.value);
                    setFinalResult(null);
                  }}
                />
              }
            />
            <SettingsSwitchRow
              nested
              id="settings-voice-final-pass-prompt"
              title={t("Send dictionary prompt to final pass")}
              description={t("Turn off if your final-pass server rejects prompts.")}
              checked={finalPass.sendPrompt}
              disabled={saving}
              onToggle={(sendPrompt) =>
                void runPatch("voice", { voice: { local: { finalPass: { sendPrompt } } } })
              }
            />
            <SettingsRow
              nested
              label={t("Final pass endpoint")}
              description={t("Test reachability without recording audio.")}
              control={
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="stg-btn"
                    disabled={!validFinalTarget || testing || saving}
                    onClick={() =>
                      void test("final", {
                        baseUrl: effectiveFinalUrl,
                        model: effectiveFinalModel,
                      })
                    }
                  >
                    {testTarget === "final" ? t("Testing...") : t("Test final pass")}
                  </button>
                  <button
                    type="button"
                    className="stg-btn"
                    data-variant="primary"
                    disabled={!finalPassChanged || !validFinalUrl || testing || saving}
                    onClick={() =>
                      void runPatch(
                        "voice",
                        {
                          voice: {
                            local: {
                              finalPass: { baseUrl: finalUrl || null, model: finalModel || null },
                            },
                          },
                        },
                        {
                          onSuccess: () => {
                            setFinalUrlInput(null);
                            setFinalModelInput(null);
                          },
                        },
                      )
                    }
                  >
                    {t("Save")}
                  </button>
                </div>
              }
              footer={<EndpointTestResult result={finalResult} />}
            />
          </>
        ) : null}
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
      <DictionarySettings voice={voice} saving={saving} runPatch={runPatch} />
      <CleanupSettings voice={voice} saving={saving} runPatch={runPatch} />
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

interface VoiceGroupProps {
  readonly voice: WireVoiceSettings;
  readonly saving: boolean;
  readonly runPatch: ReturnType<typeof useSettingsPatch>["runPatch"];
}

function shortcutConflict(binding: WireVoiceShortcutBinding) {
  const command = workspaceCommand(binding);
  const shortcut = command ? SHORTCUT[command] : formatShortcut(binding);
  const action = KEYBINDING_REFERENCE_ROWS.find((row) => row.shortcut === shortcut);
  if (action) return action.description;
  const { code, ctrlKey, metaKey, altKey } = binding;
  if (
    ["Enter", "NumpadEnter", "Tab", "ArrowUp", "ArrowDown"].includes(code) ||
    (!ctrlKey && !metaKey && !altKey && !/^F\d+$/u.test(code))
  )
    return "typing";
  return null;
}

function ShortcutSettings({ voice, saving, runPatch }: VoiceGroupProps) {
  const t = useT("preferences");
  const [recording, setRecording] = useState(false);
  const [pending, setPending] = useState<WireVoiceShortcutBinding | null>(null);
  const binding = pending ?? voice.shortcut;
  const conflict = binding && shortcutConflict(binding);
  useSettingsDraft(pending !== null);
  // oxlint-disable-next-line hobotnica/no-unreasoned-state-sync -- Own the window keyboard while the recorder is armed, including Escape outside the button.
  useEffect(() => {
    if (!recording) return;
    setVoiceShortcutRecorderActive(true);
    const cancel = () => setRecording(false);
    const capture = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.repeat || isImeKeyEvent(event)) return;
      const { code, key, altKey, ctrlKey, shiftKey, metaKey } = event;
      if (key === "Escape") return cancel();
      if (
        ["Shift", "Control", "Alt", "Meta", "AltGraph"].includes(key) ||
        !code ||
        code === "Unidentified"
      )
        return;
      cancel();
      const shortcut = { code, key, altKey, ctrlKey, shiftKey, metaKey };
      if (shortcutConflict(shortcut)) setPending(shortcut);
      else void runPatch("voice", { voice: { shortcut } });
    };
    window.addEventListener("keydown", capture, true);
    window.addEventListener("blur", cancel);
    return () => {
      setVoiceShortcutRecorderActive(false);
      window.removeEventListener("keydown", capture, true);
      window.removeEventListener("blur", cancel);
    };
  }, [recording, runPatch]);

  return (
    <SettingsGroup
      id="settings-group-voice-shortcut"
      icon={<Keyboard size={16} />}
      title={t("Shortcut & trigger")}
    >
      <SettingsRow
        label={t("Shortcut")}
        description={
          <kbd className="cockpit-kbd">
            {voice.shortcut ? formatShortcut(voice.shortcut) : t("None")}
          </kbd>
        }
        control={
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className="stg-btn"
              aria-pressed={recording}
              disabled={saving}
              onClick={() => {
                setPending(null);
                setRecording(!recording);
              }}
            >
              {recording ? t("Press a key...") : t("Record shortcut")}
            </button>
            <button
              type="button"
              className="stg-btn"
              disabled={saving || recording || !!pending || !voice.shortcut}
              onClick={() => void runPatch("voice", { voice: { shortcut: null } })}
            >
              {t("Clear")}
            </button>
            <button
              type="button"
              className="stg-btn"
              disabled={saving || recording || !!pending}
              onClick={() =>
                void runPatch("voice", { voice: { shortcut: DEFAULT_VOICE_SHORTCUT } })
              }
            >
              {t("Reset")}
            </button>
          </div>
        }
        footer={
          binding &&
          conflict && (
            <div className="stg-note" data-tone="warn" role="alert">
              {conflict === "typing"
                ? t(
                    "Voice will intercept {shortcut} even when typing or navigating in the composer.",
                    { shortcut: formatShortcut(binding) },
                  )
                : t("Voice takes priority over {action} ({shortcut}).", {
                    action: t(conflict),
                    shortcut: formatShortcut(binding),
                  })}
              {pending && (
                <div className="flex gap-2">
                  <button
                    type="button"
                    className="stg-btn"
                    disabled={saving}
                    onClick={() => setPending(null)}
                  >
                    {t("Cancel")}
                  </button>
                  <button
                    type="button"
                    className="stg-btn"
                    disabled={saving}
                    onClick={() =>
                      void runPatch(
                        "voice",
                        { voice: { shortcut: pending } },
                        { onSuccess: () => setPending(null) },
                      )
                    }
                  >
                    {t("Use shortcut anyway")}
                  </button>
                </div>
              )}
            </div>
          )
        }
      />
      <SettingsRow
        labelFor="settings-voice-trigger"
        label={t("Trigger mode")}
        description={t("In Auto, tap to toggle or hold for at least 300 ms and release to stop.")}
        control={
          <HudSelect
            id="settings-voice-trigger"
            className="w-full"
            value={voice.shortcutMode}
            disabled={saving || recording}
            onChange={(event) => {
              const shortcutMode = event.target.value;
              if (shortcutMode === "auto" || shortcutMode === "hold" || shortcutMode === "toggle")
                void runPatch("voice", { voice: { shortcutMode } });
            }}
          >
            <option value="auto">{t("Auto (tap or hold)")}</option>
            <option value="hold">{t("Hold (push-to-talk)")}</option>
            <option value="toggle">{t("Toggle")}</option>
          </HudSelect>
        }
        footer={
          <p className="stg-note">
            {t("Global Hyprland bindings can run {start}, {stop} or {toggle}.", {
              start: "hobotnica voice start",
              stop: "hobotnica voice stop",
              toggle: "hobotnica voice toggle",
            })}
          </p>
        }
      />
    </SettingsGroup>
  );
}

const emptyWord = { word: "", alternatives: "", promptOnly: false };

function DictionarySettings({ voice: { customWords }, saving, runPatch }: VoiceGroupProps) {
  const t = useT("preferences");
  const projects = useCockpitStore((state) => state.shell.projectsById);
  const activeProjects = Object.values(projects).filter(
    (project) => project.archivedAt == null && project.voiceDictionary?.length,
  );
  const occurrences = new Map<string, number>();
  const rows = customWords.map((entry) => {
    const count = occurrences.get(entry.term) ?? 0;
    occurrences.set(entry.term, count + 1);
    return { ...entry, key: `${count}:${entry.term}` };
  });
  const [addition, setAddition] = useState(emptyWord);
  const [editing, setEdit] = useState<(typeof emptyWord & { key: string }) | null>(null);
  const editIndex = rows.findIndex((row) => row.key === editing?.key);
  const edit = editIndex >= 0 ? editing : null;
  const { word, alternatives, promptOnly } = edit ?? addition;
  const change = (patch: Partial<typeof emptyWord>) => {
    if (edit) setEdit({ ...edit, ...patch });
    else setAddition({ ...addition, ...patch });
  };
  const original = customWords[editIndex];
  const changed =
    word.trim() !== (original?.term ?? "") ||
    alternatives.trim() !== (original?.aliases?.join(", ") ?? "") ||
    promptOnly !== !!original?.promptOnly;
  useSettingsDraft(
    changed || !!addition.word.trim() || !!addition.alternatives.trim() || addition.promptOnly,
  );
  const term = word.trim().normalize("NFC");
  const aliases = alternatives
    .split(",")
    .map((alias) => alias.trim().normalize("NFC"))
    .filter(Boolean);
  const entry = {
    term,
    ...(aliases.length ? { aliases } : {}),
    ...(promptOnly ? { promptOnly } : {}),
  };
  const collisions =
    term || aliases.length
      ? findVoiceDictionaryCollisions(
          [entry],
          [
            ...customWords.filter((_, index) => index !== editIndex),
            ...activeProjects.flatMap((project) => project.voiceDictionary ?? []),
          ],
        )
      : [];
  const disabled = saving || (!edit && customWords.length >= VOICE_DICTIONARY_MAX_ENTRIES);
  const invalid =
    aliases.length > VOICE_DICTIONARY_MAX_ALIASES ||
    aliases.some((alias) => alias.length > VOICE_DICTIONARY_MAX_TERM_LENGTH);
  const canSave =
    !disabled &&
    changed &&
    !invalid &&
    term.length > 0 &&
    term.length <= VOICE_DICTIONARY_MAX_TERM_LENGTH;
  const editor = (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!canSave) return;
        const next = edit
          ? customWords.map((current, index) => (index === editIndex ? entry : current))
          : [...customWords, entry];
        void runPatch(
          "voice",
          { voice: { customWords: next } },
          { onSuccess: () => (edit ? setEdit(null) : setAddition(emptyWord)) },
        );
      }}
    >
      <input
        className="stg-input"
        disabled={disabled}
        aria-label={t("Term")}
        placeholder={t("Term")}
        maxLength={VOICE_DICTIONARY_MAX_TERM_LENGTH}
        value={word}
        onChange={(event) => change({ word: event.target.value })}
      />
      <input
        className="stg-input"
        disabled={disabled}
        aria-label={t("Aliases (comma-separated)")}
        placeholder={t("Aliases (comma-separated)")}
        value={alternatives}
        aria-invalid={invalid}
        onChange={(event) => change({ alternatives: event.target.value })}
      />
      <label className="stg-switch-wrap">
        <button
          type="button"
          className="stg-switch"
          role="switch"
          aria-label={t("Prompt only")}
          aria-checked={promptOnly}
          aria-describedby="settings-voice-prompt-only-desc"
          disabled={disabled}
          onClick={() => change({ promptOnly: !promptOnly })}
        >
          <span aria-hidden="true" className="stg-switch-knob" />
        </button>
        {t("Prompt only")}
      </label>
      <button type="submit" className="stg-btn" disabled={!canSave}>
        {edit ? t("Save") : t("Add")}
      </button>
      {edit && (
        <button type="button" className="stg-btn" disabled={saving} onClick={() => setEdit(null)}>
          {t("Cancel")}
        </button>
      )}
      {collisions.length > 0 && (
        <p className="stg-note w-full" data-tone="warn" role="status">
          {t("Another dictionary entry already uses {words}.", { words: collisions.join(", ") })}
        </p>
      )}
    </form>
  );
  return (
    <SettingsGroup
      id="settings-group-voice-dictionary"
      icon={<BookOpen size={16} />}
      title={t("Dictionary")}
      meta={
        <span className="stg-stamp">
          {customWords.length}/{VOICE_DICTIONARY_MAX_ENTRIES}
        </span>
      }
    >
      <SettingsRow
        stacked
        label={t("Personal words")}
        description={
          <>
            {t(
              "Add preferred spellings and up to 8 spoken aliases per term. Each can have up to 128 characters.",
            )}{" "}
            <span id="settings-voice-prompt-only-desc">
              {t("Prompt only helps recognition without replacing words in the transcript.")}
            </span>
          </>
        }
        control={!edit && editor}
      />
      {rows.map(({ key, term, aliases, promptOnly }, index) => (
        <SettingsRow
          key={key}
          nested
          stacked={editIndex === index}
          label={
            <>
              {term}{" "}
              {promptOnly && (
                <span className="stg-stamp" data-tone="info">
                  {t("Prompt only")}
                </span>
              )}
            </>
          }
          description={editIndex === index ? null : aliases?.join(", ")}
          control={
            editIndex === index ? (
              editor
            ) : (
              <div className="flex gap-2">
                <button
                  type="button"
                  className="stg-btn"
                  disabled={saving || edit !== null}
                  aria-label={t("Edit {term}", { term })}
                  onClick={() =>
                    setEdit({
                      key,
                      word: term,
                      alternatives: aliases?.join(", ") ?? "",
                      promptOnly: !!promptOnly,
                    })
                  }
                >
                  {t("Edit")}
                </button>
                <button
                  type="button"
                  className="stg-btn"
                  disabled={saving || edit !== null}
                  aria-label={t("Remove {term}", { term })}
                  onClick={() =>
                    void runPatch("voice", {
                      voice: { customWords: customWords.filter((_, i) => i !== index) },
                    })
                  }
                >
                  {t("Remove")}
                </button>
              </div>
            )
          }
        />
      ))}
      {activeProjects.map((project) => (
        <SettingsRow
          key={project.id}
          label={t("{project} · hobotnica.json", { project: project.title })}
          description={project.voiceDictionary?.map((entry) => entry.term).join(", ")}
        />
      ))}
    </SettingsGroup>
  );
}

function CleanupSettings({ voice: { cleanup }, saving, runPatch }: VoiceGroupProps) {
  const t = useT("preferences");
  const providers = useCockpitStore((state) => state.providers);
  const settings = useCockpitStore((state) => state.settings)!;
  const [cue, setCue] = useState<string | null>(null);
  const [generator, setGenerator] = useState<string | null>(null);
  const [model, setModel] = useState("");
  const selected = encodeModelSelectionKey(cleanup.modelSelection);
  const choices = new Map<string, string>();
  const addModel = (selection: WireModelSelection, label: string) => {
    choices.set(encodeModelSelectionKey(selection), label + " / " + selection.model);
  };
  const generators = Object.entries(settings.textGenerators).filter(([, config]) => config.enabled);
  for (const [instanceId, config] of generators) {
    const selection = settings.textGenerationModelSelection;
    if (selection.instanceId === instanceId) addModel(selection, config.label || instanceId);
  }
  for (const provider of providers) {
    const { instanceId } = provider;
    if (
      !provider.enabled ||
      provider.supportsTextGeneration === false ||
      Object.hasOwn(settings.textGenerators, instanceId)
    )
      continue;
    for (const model of provider.models) {
      if (model.supportsTextGeneration !== false)
        addModel({ instanceId, model: model.slug }, provider.displayName || instanceId);
    }
  }
  if (cleanup.modelSelection && !choices.has(selected))
    addModel(cleanup.modelSelection, cleanup.modelSelection.instanceId);
  const select = (modelSelection: WireModelSelection | null) =>
    runPatch(
      "voice",
      { voice: { cleanup: { modelSelection, enabled: false, consentedAt: null } } },
      {
        onSuccess: () => {
          setGenerator(null);
          setModel("");
        },
      },
    );
  const correctionCue = (cue ?? cleanup.correctionCue).trim();
  useSettingsDraft(generator !== null || correctionCue !== cleanup.correctionCue);
  return (
    <SettingsGroup
      id="settings-group-voice-cleanup"
      icon={<Sparkles size={16} />}
      title={t("Transcript cleanup (optional)")}
    >
      <SettingsRow
        labelFor="settings-voice-cleanup-model"
        label={t("Cleanup model")}
        control={
          <HudSelect
            id="settings-voice-cleanup-model"
            className="w-full"
            value={generator === null ? selected : generator}
            disabled={saving}
            onChange={(event) => {
              const value = event.target.value;
              if (generators.some(([id]) => id === value)) {
                setGenerator(value);
                setModel("");
              } else void select(decodeModelSelectionKey(value));
            }}
          >
            <option value="">{t("Select a model...")}</option>
            {Array.from(choices, ([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
            {generators.map(([id, config]) => (
              <option key={id} value={id}>
                {t("{generator} / Enter model ID...", { generator: config.label || id })}
              </option>
            ))}
          </HudSelect>
        }
        footer={
          generator !== null && (
            <div className="flex flex-wrap gap-2">
              <input
                className="stg-input"
                aria-label={t("Model ID")}
                placeholder={t("Model ID")}
                disabled={saving}
                value={model}
                onChange={(event) => setModel(event.target.value)}
              />
              <button
                type="button"
                className="stg-btn"
                disabled={saving || !model.trim()}
                onClick={() => void select({ instanceId: generator, model: model.trim() })}
              >
                {t("Save")}
              </button>
              <button
                type="button"
                className="stg-btn"
                disabled={saving}
                onClick={() => setGenerator(null)}
              >
                {t("Cancel")}
              </button>
            </div>
          )
        }
      />
      <SettingsSwitchRow
        id="settings-voice-cleanup-enabled"
        title={t("Enable transcript cleanup")}
        description={t(
          "By enabling cleanup, you agree to send raw transcripts, spelling hints and optional draft context only to the selected model. Cleanup runs in an empty directory outside your repository. It never switches models or providers.",
        )}
        checked={cleanup.enabled}
        disabled={saving || !cleanup.modelSelection || generator !== null}
        toggleOnLabelClick={false}
        onToggle={(enabled) =>
          void runPatch("voice", {
            voice: {
              cleanup: enabled
                ? {
                    enabled,
                    modelSelection: cleanup.modelSelection,
                    consentedAt: cleanup.consentedAt ?? new Date().toISOString(),
                  }
                : { enabled },
            },
          })
        }
      />
      {cleanup.consentedAt !== null && (
        <SettingsRow
          nested
          label={t("Cleanup consent")}
          control={
            <button
              type="button"
              className="stg-btn"
              disabled={saving}
              onClick={() =>
                void runPatch("voice", {
                  voice: { cleanup: { enabled: false, consentedAt: null } },
                })
              }
            >
              {t("Revoke consent")}
            </button>
          }
        />
      )}
      <SettingsRow
        label={t("Correction cue")}
        labelFor="settings-voice-cue"
        description={t("A phrase that signals a correction, such as “actually”.")}
        control={
          <div className="flex items-center gap-2">
            <input
              className="stg-input"
              id="settings-voice-cue"
              maxLength={64}
              disabled={saving}
              value={cue ?? cleanup.correctionCue}
              onChange={(event) => setCue(event.target.value)}
            />
            <button
              type="button"
              className="stg-btn"
              disabled={saving || correctionCue === cleanup.correctionCue}
              onClick={() =>
                void runPatch(
                  "voice",
                  { voice: { cleanup: { correctionCue } } },
                  { onSuccess: () => setCue(null) },
                )
              }
            >
              {t("Save")}
            </button>
          </div>
        }
      />
    </SettingsGroup>
  );
}
