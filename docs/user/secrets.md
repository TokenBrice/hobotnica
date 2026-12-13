# Secrets

Let agents request one-off credentials through a private in-thread card instead of asking you to paste secrets into chat history.

## When an agent asks for a secret

When an agent calls `request_secret`, Hobotnica displays a private **Secret Request** card in the thread's **Needs You** tray (`Ctrl+Shift+G`) with masked password inputs (`autoComplete="new-password"`):

- Enter the requested value (or multi-field credentials such as email + password) and click **Submit**, or click **Decline** to refuse.
- If the agent provided a setup or sign-in link, an **Open setup** button opens it externally.
- **No persistence in chat or browser storage**: Entered values are held only in ephemeral React state while typing—never written to `localStorage`, never logged, and never recorded in conversation history.
- **Delivery modes**:
  - **Secret reference (`secretRef`)**: Returned as a single-use opaque reference consumed directly by a Hobotnica server tool without exposing the raw value to the model.
  - **Temporary file (`file`)**: Written to a private `0600` temporary file on the host for shell commands that need to read the credential from disk, then cleaned up automatically.
