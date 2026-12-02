# Verification gates

Verification gates are checks, such as tests or a lint script, that you approve once and that agents or you can run to prove a worktree is green. Gates can also be required before Hobotnica's pull request tools create or merge a pull request.

A project proposes gates in [`hobotnica.json`](./hobotnica-json.md). Nothing runs until you approve the exact definition.

## Propose gates in `hobotnica.json`

```json
{
  "verifyGates": [
    {
      "name": "check-changed",
      "command": "PATH=\"$PWD/node_modules/.bin:$PATH\" node scripts/check-changed.ts",
      "timeoutMs": 600000,
      "requireBefore": ["pr_create"],
      "autoRunOn": ["pre_pr"]
    }
  ]
}
```

| Field                    | Values / Description                                                                                         |
| ------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `name`                   | Up to 64 letters, digits, `_`, or `-`, starting with a letter or digit.                                      |
| `command`                | Shell command run with `/bin/sh` (up to 4,096 characters).                                                   |
| `cwd`                    | Workspace-relative directory. Defaults to `.`.                                                               |
| `timeoutMs`              | 100 to 600,000 (10 minutes). Defaults to 60,000.                                                             |
| `isolatedCheckout`       | `true` runs the gate in an exported copy of the worktree instead of in place. Defaults to `false`.           |
| `maxConsecutiveFailures` | 1 to 10. Defaults to 3.                                                                                      |
| `requireBefore`          | `["pr_create"]`, `["pr_merge"]`, or both: require a green result before the built-in pull request tools act. |
| `autoRunOn`              | `["pre_pr"]` runs required gates automatically before those pull request actions.                            |

Only `hobotnica.json` can propose gates. Hobotnica ignores `verifyGates` in a fallback `t3.json`.

## Approve gates

Open **Settings → General** (`Ctrl+,`) and find **Verification gates**. Choose the project if you have several.

- Each proposal shows its full definition and a badge: **Needs approval**, **Approved**, or **Changed in hobotnica.json**.
- Click **Approve** (or **Approve update** for a changed proposal). Approval pins a SHA-256 hash of the exact definition, with omitted fields filled in with their defaults.
- If `hobotnica.json` changes later, the gate shows **Changed in hobotnica.json** and keeps running the definition you approved until you approve the update.
- Click **Add local gate** to approve a gate that is not in `hobotnica.json`, or remove an approved gate from the list.

Approvals are saved in the server's `userdata/settings.json` for that project, up to 50 per project.

## Run gates

- **From a thread:** open the **Verification** menu (shield icon) in the thread header and click **Run gate**. The menu shows each gate's status: `green`, `stale`, `failed`, or `unrun`. Hover a disabled button to see why the gate cannot run.
- **From an agent:** agents call `hobotnica_verify_gate` with the gate name, and `hobotnica_verify_gate_list` to see approved gates and their status.

Agents can run gates only from a live local thread in **Full access** with the **Default** interaction mode (not Plan). A delegated child also needs a **Full access** parent. Read-only delegates, linked environments, and outside clients cannot run gates. [Permission modes](./permission-modes.md)

## What green means

A run is green only when the command exits with code 0 and the worktree is unchanged afterward. Hobotnica compares Git snapshots taken before and after the run, including untracked files that are not ignored and every populated submodule. A command that edits tracked files fails with `workspace_mutated_during_gate`. Ignored build output is not compared.

With `isolatedCheckout: true`, the command runs in an exported copy so it never touches your worktree. Changes it makes to that copy fail the run the same way.

## Receipts and restore

Each run adds a receipt to the thread timeline with the exit code, duration, and the end of the output.

- **Output** expands the output tail. Failed logs are redacted before they are stored.
- **Copy receipt reference** copies a reference to this receipt.
- **Inspect diff since last green** (on a green receipt) shows what changed since that verified tree.
- In that diff, **Restore last verified green** (then **Confirm restore**) puts the worktree and index back to the verified state. The thread must be idle, and the restore does not open a provider session.

## Failure cap

After `maxConsecutiveFailures` failed runs in a row, the gate stops running in that thread. A verified green run resets the count. Otherwise, approve the gate again (which records a fresh approval time) or continue in a new thread.

## Environment

Gates run as the Hobotnica server user with a cleaned environment:

- Hobotnica removes `HOBOTNICA_*` and `T3CODE_*` variables and anything that looks like a credential (names containing `TOKEN`, `SECRET`, `PASSWORD`, `API_KEY`, `CREDENTIALS`, `COOKIE`, and similar).
- `TMPDIR`, `TMP`, and `TEMP` point to a private directory under the Hobotnica home. Standard input is empty.
- The server's `PATH` can differ from your shell's, especially under the [background service](./background-service.md). Set `PATH` inside the command when a gate needs project tools, as in the example above.
- `cwd` must resolve inside the thread's worktree.
