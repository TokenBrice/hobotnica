# External Wayland dictation bridge

Use a dictation tool to put text in a Hobotnica draft. Your tool handles the microphone and speech recognition. Hobotnica receives text only and never sends the draft automatically.

1. Open **Settings -> General -> Integrations** and turn on **External dictation bridge** under **Desktop**. It starts off.
2. Keep a signed-in cockpit window visible. Select the pane where you want the text.
3. Send a transcript using the helper below. Review the draft before sending. **Undo** restores the text from before the latest dictation until you edit, submit or clear that draft, dictate again, or reset the session.

## Send a transcript

The bridge accepts `POST /api/integrations/dictation/draft` on loopback only. Use the dedicated bearer from `$HOBOTNICA_HOME/userdata/secrets/dictation-bridge-token` (mode `0600`). Hobotnica creates it when you enable the bridge. Turning the switch off blocks delivery and keeps the file for reuse. Never include cookies or put the token in a keybinding.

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

## Razer M6 on Hyprland

Run `wev` and press M6. Use the [reported mouse button code](https://wiki.hypr.land/configuring/core/binds/devices/mouse/) in place of `275` below. If your mouse profile sends a keyboard key such as `F13`, substitute that key for `mouse:275`. Disable any competing bind for the same button.

For push-to-talk, press to record and release to finish. The helper receives text when nerd-dictation exits. Use the syntax for your [Hyprland configuration](https://wiki.hypr.land/configuring/core/binds/).

```lua
hl.bind("mouse:275", hl.dsp.exec_cmd("nerd-dictation begin --input=PW-CAT --output=STDOUT --defer-output | ~/.local/bin/hobotnica-dictate"))
hl.bind("mouse:275", hl.dsp.exec_cmd("nerd-dictation end"), { release = true })
```

For older `hyprland.conf` configurations, use the equivalent pair.

```ini
bind = , mouse:275, exec, nerd-dictation begin --input=PW-CAT --output=STDOUT --defer-output | ~/.local/bin/hobotnica-dictate
bindr = , mouse:275, exec, nerd-dictation end
```
