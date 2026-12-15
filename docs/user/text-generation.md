# Text generation models

Hobotnica uses a language model for lightweight background text tasks such as generating thread titles, branch names, commit messages, and pull request titles/descriptions.

By default, one of your configured coding agents (**Claude**, **Codex**, or **Antigravity**) handles these tasks. Configuring a dedicated **text generator** API in `<hobotnica-home>/userdata/settings.json` is usually much faster and cheaper.

## Supported text generator drivers

Open `userdata/settings.json` from **Settings → General → System** (**Open settings.json in editor**, `Ctrl+S`) to configure a text generator under `textGenerators` and select it as `textGenerationModelSelection`:

- **OpenAI-compatible (`openaiCompatible`)**: Works with OpenAI, OpenRouter, or local OpenAI-compatible endpoints (such as Ollama at `http://localhost:11434/v1` or LM Studio on the host).
- **Anthropic (`anthropic`)**: Calls the Anthropic Messages API directly with an API key.

For background tasks, disabling or removing a configured generator falls back automatically to an enabled coding provider on the server. [Voice transcript cleanup](./voice.md#transcript-cleanup-optional) uses only the model you explicitly select and returns the raw transcript if it fails.
