# Voice dictation

Dictation inserts text into the composer for review. It sends only if you choose a send or queue action. Built-in recording and the external bridge are independent and both start off.

## Set up built-in recording

1. On the Linux machine running the Hobotnica server, start PipeWire and make sure the server can run `pw-record`. The microphone belongs to that machine, even if you open the cockpit elsewhere.
2. Run a local OpenAI-compatible speech-to-text service on loopback. For live streaming directly into the composer, use a server that exposes `/v1/realtime` such as vLLM with `mistralai/Voxtral-Mini-4B-Realtime-2602` (best English and French streaming on a 16 GB+ GPU), WhisperLiveKit (`wlk --model large-v3-turbo --backend-policy simulstreaming`, ~2 GB VRAM), or Speaches. Batch-only servers exposing `/v1/audio/transcriptions` also work and are used automatically as a fallback.
3. Open **Settings -> Voice**. Check the PipeWire and `pw-record` status. Choose **System default** or a detected microphone. **Refresh** checks the devices again. Device discovery uses `pactl`. The system default still works without a device list.
4. Under **Local speech-to-text**, enter the base URL (default `http://127.0.0.1:8000`) and model (default `mistralai/Voxtral-Mini-4B-Realtime-2602`). Use an HTTP or HTTPS loopback address without credentials, query or fragment. Leave off `/v1/realtime` and `/v1/audio/transcriptions`, which Hobotnica adds automatically.
5. Select **Test connection** to check reachability and latency without recording audio. This checks `/v1/models` and falls back to `/health` on a 404. A successful probe does not verify the model. Choose **Save** to apply changes to the URL and model.
6. Choose **Auto (multilingual)** or a language, select a maximum duration of 60, 120, 180 or 300 seconds, and turn on **Enable voice recording**.

Example local GPU server for live English and French dictation via vLLM:

```sh
vllm serve mistralai/Voxtral-Mini-4B-Realtime-2602 \
  --tokenizer-mode mistral \
  --config-format mistral \
  --load-format mistral \
  --compilation-config '{"cudagraph_mode":"PIECEWISE"}' \
  --host 127.0.0.1 --port 8000
```

## Dictate into a draft

Place the cursor or select text in the composer. Click the microphone, speak, then click **Stop recording**. When your local speech service supports `/v1/realtime`, words stream live into the composer at the cursor while you speak and finalize when you stop. Batch-only services transcribe once recording stops. The meter and timer show recording activity. Reaching the time limit also stops recording and finalizes the captured audio. To discard a recording or pending transcript, click **Cancel recording** or press **Esc**; unedited live text is reverted to the pre-dictation draft. Open menus and overlays close first.

You can switch panes and stop or cancel from another pane. The transcript goes to the draft where you started. It replaces the selection or lands at the cursor. If you edit that draft while dictating, your edits are preserved and subsequent dictated words append at the end. Other panes stay usable.

To send without waiting, press **Enter**, **Ctrl+Enter**, or click the composer’s send or queue button while recording, transcribing or cleaning. The composer stops recording if needed and remembers the [selected action](./composer.md) for that draft. **Sending after transcription...** appears until the transcript arrives. A cancellation, error or connection reset drops the request. If uploads, unsupported attachments or a change of run require attention, review the draft and send again. Empty text is never sent this way.

**Undo** restores the draft text from immediately before insertion, including edits made during recording. It remains available until you edit, submit or clear that draft, dictate again, or reset the session.

## Record a shortcut

Open **Settings -> Voice -> Shortcut & trigger**. Choose **Record shortcut**, then press a key with any modifiers. The default is **Alt+V**. For a mouse button such as Razer M6, map it to a spare key such as **F13** through **F24** in the mouse profile, then press it while recording the shortcut. The binding uses the physical key and exact modifiers. Voice takes priority over a conflicting workspace shortcut while enabled. The warning identifies the affected action.

Press **Esc** to abandon the change. **Clear** disables the in-app shortcut and **Reset** restores **Alt+V**. The microphone button and global bindings still work with the shortcut cleared.

| Trigger mode        | How to use it                                                                                              |
| ------------------- | ---------------------------------------------------------------------------------------------------------- |
| Auto (tap or hold)  | Tap for less than 300 ms to start, then press again to stop. Hold for at least 300 ms and release to stop. |
| Hold (push-to-talk) | Press to start and release to stop.                                                                        |
| Toggle              | Press once to start and again to stop.                                                                     |

In Auto and Hold, losing window focus with the key held also stops recording. These shortcuts work inside Cockpit. Use the global bindings below for other applications.

## Razer M6 on Hyprland

Enable voice recording and keep a signed-in Cockpit window visible. Run `wev` and press M6. Replace `mouse:275` with the [reported button](https://wiki.hypr.land/configuring/core/binds/devices/mouse/) or the key sent by the mouse profile, such as `F13`. Bind each button only once. Global bindings use the installed CLI and work independently of the in-app trigger mode and external dictation switch.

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

CLI dictation appends to a draft in the most recently focused visible owner window. Keep that window visible through completion. Use `hobotnica voice start --thread-id <id>` to target an exact thread and include its project dictionary. See the [CLI reference](./cli.md) for server selection.

## Dictionary

Under **Settings -> Voice -> Dictionary**, enter a preferred **Term**, optionally add comma-separated spoken aliases, then choose **Add**. Use **Remove** to delete an entry. You can keep up to 100 personal entries with up to 8 aliases each. Each term or alias can contain up to 128 characters. Cyrillic and other Unicode spellings are supported.

To share spellings, check a `voiceDictionary` into the project’s [hobotnica.json](./hobotnica-json.md). Voice settings show loaded project terms for reference. Edit them in the project file.

```json
{
  "voiceDictionary": [
    { "term": "Effect.fn", "aliases": ["effect dot fn"] },
    { "term": "Хоботница", "aliases": ["hobotnica"] }
  ]
}
```

Project spellings take priority. Hobotnica combines up to 100 entries, appends the active project name, repository folder name and non-default Git branch as local recognition hints, and applies whole-word spelling corrections both to live partials and before optional cleanup.

## Transcript cleanup (optional)

Cleanup starts off. Choose **Cleanup model** in **Settings -> Voice**. Select a text-generation-capable provider and model, or choose a configured [text generator](./text-generation.md), enter its exact model ID if needed and choose **Save**. Read the notice before switching on **Enable transcript cleanup**.

Audio goes to the local speech service. With cleanup enabled and consent recorded, the pinned model can receive the raw transcript, spelling hints and up to 4,096 characters of the current draft for in-app recordings. The model may be remote. The local speech service can also receive that draft context as a recognition prompt when no dictionary prompt is available. Cleanup runs in an empty directory outside the repository and never falls back to a different provider or model. If the model is unavailable, times out or returns no text, you get the raw transcript.

Set **Correction cue** to a phrase you say before correcting yourself, such as `actually` or `исправка`, and choose **Save**. Clear and save to remove it.

- **Skip cleanup** stops waiting and uses the raw transcript. A request may already have reached the model.
- **Use raw transcript** replaces a cleaned insertion with the version before model cleanup, including dictionary spellings. **Undo** still restores the draft from before dictation.
- Switch cleanup off to pause it. **Revoke consent** turns it off and clears the consent record. Changing the pinned model also requires fresh consent.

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
