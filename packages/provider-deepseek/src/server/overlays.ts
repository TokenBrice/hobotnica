import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import {
  ensurePrivateDirectory,
  PrivatePathError,
  writePrivateFileAtomically,
} from "@hobotnica/shared/privateFile";
import { fromYaml } from "@hobotnica/shared/schemaYaml";
import * as Digest from "effect/crypto/Digest";
import * as Schema from "effect/Schema";
import { DEEPSEEK_API_KEY } from "./acpSupport.ts";
import { usagePatchSource } from "./usage.ts";

const POLICIES = {
  supervised: {
    preset: "workspace-write",
    sandbox: "workspace-write",
    approval: "ask",
    gateActive: true,
  },
  full: {
    preset: "danger-full-access",
    sandbox: "danger-full-access",
    approval: "never",
    gateActive: false,
  },
  read_only: {
    preset: "read-only-never",
    sandbox: "read-only",
    approval: "never",
    gateActive: false,
  },
} as const;

export type DeepSeekPolicy = keyof typeof POLICIES;
export const deepSeekPolicy = (policy: DeepSeekPolicy) => POLICIES[policy];

const pluginSource = (
  policy: DeepSeekPolicy,
  enableUsagePatchPlugin: boolean,
) => `import { writeSync } from "node:fs";
${
  enableUsagePatchPlugin
    ? `import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { Readable, Writable } from "node:stream";`
    : ""
}

export const inject = ["tools", "approval", "sandboxPolicy", "permissionPresets"];
const { preset: slotTargetPreset, gateActive } = ${JSON.stringify(POLICIES[policy])};
const isAllowlisted = (name) =>
  ["read", "read_image", "glob", "grep", "todo_write", "web_search"].includes(name) ||
  name.startsWith("mcp__hobotnica__");
const emit = (frame) => writeSync(3, JSON.stringify(frame) + "\\n");
${enableUsagePatchPlugin ? usagePatchSource : ""}

export function apply(ctx) {
  if (gateActive) {
    if (typeof ctx.tools.guard !== "function") throw new Error("DSH does not support tool guards");
    const seenByPreExecute = new WeakSet();
    ctx.on("tools/pre-execute", async (exec, next) => {
      seenByPreExecute.add(exec.token);
      const downstream = await next();
      return !isAllowlisted(exec.name) && downstream.kind === "allow" ? { kind: "ask" } : downstream;
    }, { prepend: true });
    ctx.tools.guard((exec) =>
      isAllowlisted(exec.name) || seenByPreExecute.has(exec.token)
        ? undefined
        : "Supervised permission gate did not intercept tool execution");
  }

  ctx.on("agent/created", ({ agent: { session } }) => {
    ctx.permissionPresets.set(session, slotTargetPreset);
    emit({
      kind: "session_policy",
      sessionId: session.id,
      preset: ctx.permissionPresets.current(session),
      sandbox: ctx.sandboxPolicy.resolve({ session }).mode,
      approval: ctx.approval.overrideOf(session) ?? ctx.approval.config.policy,
      gateActive,
    });
  });

  const ready = ${JSON.stringify({ kind: "slot_ready", version: 1, policy, preset: POLICIES[policy].preset, gateActive: POLICIES[policy].gateActive })};
  ${
    enableUsagePatchPlugin
      ? `try {
    ready.incarnation = installUsage(ctx);
  } catch {
    // An unavailable usage hook must not prevent policy admission.
  }`
      : ""
  }
  emit(ready);
  ctx.provide("hobotnicaPolicy", { ready: true });
}
`;

const overlaySource = (policy: DeepSeekPolicy, pluginPath: string, credentialsPath: string) => {
  const { preset, sandbox, approval } = POLICIES[policy];
  return `- id: tool-subagent
  disabled: true
- id: tool-subagent-fork
  disabled: true
- id: tool-agent-team
  disabled: true
- id: tool-workflow
  disabled: true
- id: tool-subagent-control
  disabled: true
- id: session-log-deepseek
  disabled: true
- id: credentials
  config:
    path: ${JSON.stringify(credentialsPath)}
    watch: false
- id: acp
  disabled: false
  inject: [acpAppStartup, hobotnicaPolicy]
- id: sandbox-policy
  config:
    mode: ${sandbox}
    workspaceRoot: !!js process.cwd()
- id: approval
  config:
    policy: ${approval}
- id: permission
  config:
    defaultPreset: ${preset}
    presets:
      read-only:
        sandbox: read-only
        approval: ask
      workspace-write:
        sandbox: workspace-write
        approval: ask
      danger-full-access:
        sandbox: danger-full-access
        approval: never
      read-only-never:
        sandbox: read-only
        approval: never
- insert:
    - id: hobotnica-policy
      name: ${JSON.stringify(pluginPath)}
`;
};

const CredentialMapping = Schema.Record(Schema.String, Schema.Unknown);
const CredentialsYaml = fromYaml(Schema.NullOr(CredentialMapping));
const isCredentialMapping = Schema.is(CredentialMapping);
const decodeCredentialsYaml = Schema.decodeEffect(CredentialsYaml);
const encodeCredentialsYaml = Schema.encodeEffect(CredentialsYaml);

const readProviderCredentials = Effect.fn("DeepSeek.readProviderCredentials")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const source = yield* fs.readFileString(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(""),
    ),
  );
  const invalidFile = () =>
    new PrivatePathError({
      path: filePath,
      operation: "write",
      cause: "Could not read the DeepSeek home credentials document.",
    });
  const document = yield* decodeCredentialsYaml(source).pipe(Effect.mapError(invalidFile));
  if (document === null || Object.keys(document).length === 0) return "{}\n";
  const legacy = !Object.hasOwn(document, "version");
  const refs = legacy ? document : document["refs"];
  if (refs == null) return source;
  if (!isCredentialMapping(refs)) return yield* invalidFile();
  const { [DEEPSEEK_API_KEY]: _deepSeekKey, ...otherRefs } = refs;
  return yield* encodeCredentialsYaml({
    ...(legacy ? { version: 1 } : document),
    refs: otherRefs,
  }).pipe(Effect.mapError(invalidFile));
});

export const materializeDeepSeekOverlay = Effect.fn("DeepSeek.materializeOverlay")(function* (
  home: string,
  policy: DeepSeekPolicy,
  enableUsagePatchPlugin = false,
) {
  const path = yield* Path.Path;
  const runtime = yield* ensurePrivateDirectory(
    path.join(home, "runtime"),
    yield* HostProcess.UserId,
  );
  const digest = yield* Digest.Digest;
  const encoder = new TextEncoder();
  const source = pluginSource(policy, enableUsagePatchPlugin);
  const pluginHash = yield* digest.digestHex(Digest.sha256, encoder.encode(source));
  const pluginPath = path.join(runtime, `policy-${pluginHash}.mjs`);
  const credentialsPath = path.join(runtime, "credentials.yaml");
  const overlay = overlaySource(policy, pluginPath, credentialsPath);
  const hash = yield* digest.digestHex(Digest.sha256, encoder.encode(overlay));
  const overlayPath = path.join(runtime, `policy-${hash}.yml`);
  const credentials = yield* readProviderCredentials(path.join(home, ".credentials.yaml"));
  yield* writePrivateFileAtomically(credentialsPath, credentials);
  yield* writePrivateFileAtomically(pluginPath, source);
  yield* writePrivateFileAtomically(overlayPath, overlay);
  return { hash, overlayPath, pluginPath };
});
