# Voice dictation

Dictation inserts text into the composer for review. It sends only if you choose a send or queue action. Built-in recording and the external bridge are independent and both start off.

## Set up built-in recording

1. On the Linux machine running the Hobotnica server, start PipeWire and make sure the server can run `pw-record`. The microphone belongs to that machine, even if you open Cockpit elsewhere.
2. Open **Settings -> Voice** and check the PipeWire and `pw-record` status. Choose **System default** or a specific **Microphone input**. **Refresh** reads device descriptions from `pactl`, marks the default input and excludes playback monitors. The system default still works without a device list.
3. Select **Test microphone** and speak. Watch for moving bars. **No sound detected** suggests a muted or incorrect input. Red bars indicate clipping, so lower the input gain. Select **Stop test** when done. Changing the input or leaving the tab also stops the test. This works with voice recording disabled and sends no audio to speech recognition.
4. Run a local speech service (see below). Under **Local speech-to-text**, enter the base URL (default `http://127.0.0.1:8000`) and model (default `large-v3-turbo`). Use HTTP or HTTPS on loopback without credentials, query or fragment. Port zero is invalid. Leave off the API path.
5. Choose **Test connection**. The probe reports reachability and latency, checks `/v1/models` (falling back to `/health` on a 404) and lists loaded models when available. If the configured model is missing, check its ID and what the server loaded. **Realtime handshake** reports whether the server accepts a connection at `/v1/realtime`. Neither check records or sends audio. A successful handshake alone cannot verify transcription, and a batch server can work without it.
6. Choose **Save** to apply the URL and model. Pick **Auto (multilingual)** or a language, select a maximum duration of 60, 120, 180 or 300 seconds and turn on **Enable voice recording**.

If speakers feed back into the microphone, you can enable echo cancellation in PipeWire and select its virtual microphone. Hobotnica leaves this system setting under your control.

## Choose a local speech service

Hobotnica detects WhisperLiveKit from `/v1/models` and tries its binary `/v1/listen` stream first (16 kHz mono PCM). It also supports OpenAI-compatible `/v1/realtime` streaming. If streaming is unavailable, a compatible `/v1/audio/transcriptions` endpoint can transcribe the full recording after you stop.

For live preview and a second, offline transcription on the same server, use [hobotnica-wlk-server.py](../../packaging/linux/hobotnica-wlk-server.py). Install WhisperLiveKit, faster-whisper and the model locally first. Run this command from the repository root.

```sh
python3 packaging/linux/hobotnica-wlk-server.py \
  --host 127.0.0.1 --port 8000 \
  --backend faster-whisper --backend-policy simulstreaming \
  --model large-v3-turbo --asr-coalesce-min-s 0.35 \
  --min-silence-ms 600 --offline-model reuse
```

The example groups short audio chunks for recognition and waits for 600 ms of silence before splitting speech. `--offline-model reuse` shares the live faster-whisper model. For a dedicated final model, replace `reuse` with a cached model name or local path. Add `--offline-only` with an explicit model to run just the batch service on a separate port.

In **Settings -> Voice**, turn on **Offline final pass** for dual-pass dictation. Leave **Final pass URL** and **Final pass model** blank to inherit the live settings, or enter the separate service and model. Choose **Test final pass** to check reachability and **Save** to apply edits. Disable **Send dictionary prompt to final pass** if that service rejects prompts. When you stop, the server transcribes the entire recording again. A successful final pass replaces the preview. If it fails, Hobotnica can still use the live result.

You can also run a local GPU server for live English and French dictation with vLLM.

```sh
vllm serve mistralai/Voxtral-Mini-4B-Realtime-2602 \
  --tokenizer-mode mistral \
  --config-format mistral \
  --load-format mistral \
  --compilation-config '{"cudagraph_mode":"PIECEWISE"}' \
  --host 127.0.0.1 --port 8000
```

## Dictate into a draft

Place the cursor or select text in the composer. Click the microphone, speak, then click **Stop recording**. Live words appear at the caret or replace the selection. The tentative text is visually marked while recognition can still revise it. Batch-only services return text after recording stops.

The meter shows microphone activity for both in-app and CLI recordings. Watch for silence, red clipping peaks and the countdown near the duration limit. Reaching the limit stops recording and finalizes the audio automatically.

- **Keep editing.** Edits before or after the live words stay in place as the transcript changes. Editing inside the tentative text protects your changes and can cause new words to append. You can switch panes and stop from another pane. The transcript stays with its starting draft.
- **Cancel or recover.** **Cancel recording** or **Esc** discards a pending recording and reverts unedited live words. Menus and overlays close first. If transcription fails after words appear, they stay in the draft with **Undo**. Undo restores the text from before insertion, including surrounding edits. Use it before editing, sending, clearing the draft or dictating again.
- **Queue a send.** During recording or transcription, press **Enter**, **Ctrl+Enter**, or click the send or queue button. Cockpit stops recording if needed and remembers the [selected action](./composer.md) for that draft. While **Sending after transcription...** is visible, the first **Esc** disarms the send and a second **Esc** cancels the pending capture. A cancellation, error or connection reset drops the send request. If uploads, unsupported attachments or a change of run require attention, review and send again. Empty text is never sent this way.

## Record a shortcut

Check the current binding, trigger mode and whether voice recording is enabled in **Settings -> Keybindings**. To change the binding or mode, open **Settings -> Voice -> Shortcut & trigger**. Choose **Record shortcut**, then press a key with any modifiers. The default is **Alt+V**. For a mouse button such as Razer M6, map it to a spare key such as **F13** through **F24** in the mouse profile, then press it while recording the shortcut. The binding uses the physical key and exact modifiers. Voice takes priority over a conflicting workspace shortcut while enabled. The warning identifies the affected action.

Press **Esc** to abandon the change. **Clear** disables the in-app shortcut and **Reset** restores **Alt+V**. The microphone button and global bindings still work with the shortcut cleared.

| Trigger mode        | How to use it                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| Auto (tap or hold)  | Tap for less than 300 ms to start, then press again to stop. Hold for at least 300 ms and release to stop. |
| Hold (push-to-talk) | Press to start and release to stop.                                                                        |
| Toggle              | Press once to start and again to stop.                                                                     |

In Auto and Hold, losing window focus with the key held also stops recording. These shortcuts work inside Cockpit. Use the global bindings below for other applications.

## Razer M6 on Hyprland

Enable voice recording and focus the desired draft in a signed-in Cockpit window. Run `wev` and press M6. Replace `mouse:275` with the [reported button](https://wiki.hypr.land/configuring/core/binds/devices/mouse/) or the key sent by the mouse profile, such as `F13`. Bind each button only once. Global bindings use the installed CLI and work independently of the in-app trigger mode and external dictation switch.

Use press and release for push-to-talk in your [Hyprland configuration](https://wiki.hypr.land/configuring/core/binds/).

```lua
hl.bind("mouse:275", hl.dsp.exec_cmd("hobotnica voice start"))
hl.bind("mouse:275", hl.dsp.exec_cmd("hobotnica voice stop"), { release = true })
```

For older `hyprland.conf` configurations, use this pair.

```ini
bind = , mouse:275, exec, hobotnica voice start
bindr = , mouse:275, exec, hobotnica voice stop
```

For tap-to-toggle, replace both lines with a single press binding that runs `hobotnica voice toggle`. Run `hobotnica voice cancel` to discard the recording or pending transcript. Cockpit also offers **Stop recording**, **Esc** and **Skip cleanup** for CLI captures. The CLI reads the private bridge token itself.

## Target a draft from the CLI

CLI dictation pins the capture to the starting Cockpit window, even when you switch workspaces. With the composer focused, dictation uses the caret or selection. Otherwise it appends to the target draft. You can start another CLI recording while the previous one is finalizing. Captures in the same draft retain their order. Only one recording can use the microphone at a time.

Use `hobotnica voice start --thread-id <id>` to target an exact thread and include its project dictionary. Override the spoken language with `--language` (or `-l`, for example `-l sr-Latn`) and the microphone with `--device-id` for a single recording. Use the source name from `pactl list short sources`, excluding monitors. These options also work when `toggle` starts a recording. See the [CLI reference](./cli.md) for server selection.

```sh
hobotnica voice start --language en --device-id "$(pactl get-default-source)"
hobotnica voice stop
```

## Dictionary

Under **Settings -> Voice -> Dictionary**, enter a preferred **Term**, optionally add comma-separated spoken aliases, then choose **Add**. Choose **Edit** to change an entry inline, then **Save** or **Cancel**. Use **Remove** to delete it. A warning flags terms or aliases already used in personal or loaded project entries. You can still save.

Enable **Prompt only** for a spelling that should hint recognition without automatically replacing matching words. In a project file, set `"promptOnly": true` on that entry. You can keep up to 100 personal entries with up to 8 aliases each. Each term or alias can contain up to 128 characters. Cyrillic and other Unicode spellings are supported.

To share spellings, check a `voiceDictionary` into the project’s [hobotnica.json](./hobotnica-json.md). Voice settings show loaded project terms for reference. Edit them in the project file.

```json
{
  "voiceDictionary": [
    { "term": "Effect.fn", "aliases": ["effect dot fn"] },
    { "term": "Хоботница", "aliases": ["hobotnica"] },
    { "term": "Go", "promptOnly": true }
  ]
}
```

Project spellings take priority over personal ones. Hobotnica combines up to 100 entries and compiles the replacement rules once per recording. The longest matching phrase wins. A rule for `Effect` can fix `effect` in prose without rewriting `--effect`, `src/effect/index.ts` or longer kebab-case names like `my-effect`. Rules apply to live text and to the transcript before optional cleanup.

Recognition hints can include the project name, repository folder, non-default Git branch, dictionary terms and, as lower-priority prompt-only hints, enabled provider names, visible model names and team roster keywords. Enabled provider, model and roster hints also reach optional transcript cleanup without adding automatic dictionary replacements. The speech service never receives your draft as a prompt.

## Transcript cleanup (optional)

Cleanup starts off. Choose **Cleanup model** in **Settings -> Voice**. Select a text-generation-capable provider and model, or choose a configured [text generator](./text-generation.md), enter its exact model ID if needed and choose **Save**. Read the notice before switching on **Enable transcript cleanup**.

Audio goes to the local speech service. With cleanup enabled and consent recorded, the pinned model can receive the raw transcript, spelling hints and up to 4,096 characters of the current draft for in-app recordings. The model may be remote. Cleanup runs in an empty directory outside the repository and never falls back to a different provider or model. Consent applies to the selected provider instance, model and backing endpoint. Changing the recipient requires fresh consent.

The raw transcript, including dictionary corrections, goes into your draft immediately. You can edit or send it while cleanup runs in the background. If the draft stays unchanged, the cleaned version replaces the raw words automatically. If you edit the draft, **Use cleaned transcript** offers the replacement when the original words can still be identified unambiguously. Otherwise your edits stay in place.

Hobotnica keeps the raw text if cleanup fails, times out, returns no text or appears to drop a flag, path or negation. Review the result before sending, especially for commands.

Set **Correction cue** to a phrase you say before correcting yourself, such as `actually` or `исправка`, and choose **Save**. Clear and save to remove it.

- **Skip cleanup** stops waiting and uses the raw transcript. A request may already have reached the model.
- **Use raw transcript** and **Use cleaned transcript** let you switch back and forth before further edits. **Undo** still restores the draft from before dictation.
- Switch cleanup off to pause it. **Revoke consent** turns it off and clears the consent record.

## External Wayland dictation bridge

Use a dictation tool to put text in a Hobotnica draft. Your tool handles the microphone and speech recognition. Hobotnica receives text only and never sends the draft automatically.

1. Open **Settings -> Voice** and turn on **External dictation bridge**. It starts off.
2. Keep a signed-in cockpit window visible. Select the pane where you want the text.
3. Send a transcript using the helper below. Review the draft before sending. The same **Undo** control works here.

## Send a transcript

The bridge accepts `POST /api/integrations/dictation/draft` on loopback only. Use the dedicated bearer from `$HOBOTNICA_HOME/userdata/secrets/dictation-bridge-token` (mode `0600`). Hobotnica creates it when you enable either voice recording or the bridge. Turning the switch off blocks delivery and keeps the file for reuse. Never include cookies or put the token in a keybinding.

The entire UTF-8 JSON body must fit in 32 KiB. Only `text` is required.

```json
{ "text": "Провери тестове.", "threadId": "thread-example", "mode": "append" }
```

- `text` must have non-whitespace content after filtering. Newlines and tabs survive. Other control and formatting characters are removed.
- Omit `threadId` to use the selected pane in the most recently focused visible owner window, including a new-thread draft. An exact ID updates that thread's draft without switching panes.
- `mode` defaults to `append`, adding a space between existing text and the new text unless either boundary already has whitespace. Use `replace` to overwrite the text. Attachments stay in place.

Save this Python 3 helper as `~/.local/bin/hobotnica-dictate`. It reads the transcript from standard input and keeps the bearer out of process arguments. The defaults match the [installed service](./background-service.md). For a custom install, set `HOBOTNICA_HOME` and `HOBOTNICA_PORT` to match the server.

```python
#!/usr/bin/env python3
import http.client
import json
import os
from pathlib import Path
import sys

home = Path(os.environ.get("HOBOTNICA_HOME", "~/.local/share/hobotnica")).expanduser()
token = (home / "userdata/secrets/dictation-bridge-token").read_text().strip()
text = sys.stdin.read()
if not text.strip():
    sys.exit("No transcript.")
body = json.dumps({"text": text}, ensure_ascii=False).encode("utf-8")
conn = http.client.HTTPConnection("127.0.0.1", int(os.environ.get("HOBOTNICA_PORT", "3873")), timeout=5)
conn.request("POST", "/api/integrations/dictation/draft", body, {
    "Content-Type": "application/json", "Authorization": "Bearer " + token,
})
response = conn.getresponse()
print(response.status, response.read().decode("utf-8"))
sys.exit(0 if response.status == 200 else 1)
```

```sh
chmod 700 ~/.local/bin/hobotnica-dictate
printf '%s' 'Провери тестове.' | ~/.local/bin/hobotnica-dictate
```

A `200` with `"status":"delivered"` means the server queued the command for one window. Check the draft before retrying to avoid duplicate text. For `503 cockpit_unavailable`, bring a signed-in cockpit window into view. A `401` means the bearer failed verification. A valid token with the bridge off returns `403 bridge_disabled`. Missing or deleted threads return `404`, archived or fenced threads return `409`, and oversized bodies return `413`.

## Wayland recipes

Configure your speech tool with a suitable local model and language first. Choose one of these workflows.

### Voxtype

With the [Voxtype daemon](https://github.com/peteonrails/voxtype/blob/dev/docs/USER_MANUAL.md) running, record into a private temporary directory. Run the stop command when you finish speaking. Wait for transcription to finish before running the last two commands.

```sh
dir=$(mktemp -d "$XDG_RUNTIME_DIR/dictation.XXXXXXXX")
voxtype record start --file="$dir/text"
voxtype record stop
~/.local/bin/hobotnica-dictate < "$dir/text"
rm -- "$dir/text" && rmdir -- "$dir"
```

### hyprwhspr

To dictate from an existing WAV recording, pipe [hyprwhspr's transcription output](https://github.com/goodroot/hyprwhspr#cli-commands) directly to the helper.

```sh
hyprwhspr transcribe recording.wav | ~/.local/bin/hobotnica-dictate
```

### nerd-dictation

[nerd-dictation](https://github.com/ideasman42/nerd-dictation#subcommand-begin) can record through PipeWire. This command waits for a pause and passes the completed transcript to the helper.

```sh
nerd-dictation begin --input=PW-CAT --output=STDOUT --defer-output --timeout=1.5 | ~/.local/bin/hobotnica-dictate
```
