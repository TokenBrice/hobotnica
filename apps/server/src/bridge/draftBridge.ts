import { linkOriginIsFenced, ThreadId, type OrchestrationV2AppThread } from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import {
  inspectPrivateTokenFile,
  readValidatedPrivateTokenFile,
} from "../security/privateTokenFile.ts";
import { timingSafeEqualStrings } from "../security/utils.ts";
import { sanitizeExternalText } from "./externalText.ts";

export const makeDraftToken = Effect.fn("DraftBridge.makeDraftToken")(function* (name: string) {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const uid = yield* HostProcess.UserId;
  const platform = yield* HostProcess.Platform;
  const random = yield* SecureRandom.SecureRandom;
  const tokenPath = path.join(config.secretsDir, name);
  const identity = { platform, uid };

  const ensureToken = Effect.gen(function* () {
    if (inspectPrivateTokenFile(tokenPath, identity).status !== "missing") return;
    const token = Buffer.from(yield* random.randomBytes(32)).toString("hex");
    const tempPath = `${tokenPath}.${yield* random.uuidV4()}.tmp`;
    yield* fs.makeDirectory(config.secretsDir, { recursive: true, mode: 0o700 });
    yield* fs
      .writeFileString(tempPath, `${token}\n`, { flag: "wx", mode: 0o600 })
      .pipe(
        Effect.andThen(fs.chmod(tempPath, 0o600)),
        Effect.andThen(fs.link(tempPath, tokenPath)),
        Effect.ensuring(fs.remove(tempPath, { force: true }).pipe(Effect.ignore)),
      );
  }).pipe(Effect.ignore);
  const readToken = () => readValidatedPrivateTokenFile(tokenPath, identity);
  const verifyToken = Effect.fn("DraftBridge.verifyToken")((bearer: string) =>
    Effect.sync(() => {
      const token = readToken();
      return token !== null && timingSafeEqualStrings(bearer, token);
    }),
  );
  return { ensureToken, readToken, verifyToken };
});

export function threadIsEligible(
  thread: OrchestrationV2AppThread | null,
): thread is OrchestrationV2AppThread {
  return (
    thread !== null &&
    thread.deletedAt === null &&
    thread.archivedAt === null &&
    (thread.linkOrigin === undefined || !linkOriginIsFenced(thread.linkOrigin))
  );
}

export const resolveDraftThread = Effect.fn("DraftBridge.resolveDraftThread")(function* (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  raw: string,
) {
  const threadId = sanitizeExternalText(raw, 256).trim();
  if (threadId === "" || threadId !== raw) {
    return { ok: false, status: 404, error: "thread_not_found" } as const;
  }
  const thread = yield* projections.findThread(ThreadId.make(threadId)).pipe(Effect.result);
  if (thread._tag === "Failure")
    return { ok: false, status: 503, error: "thread_lookup_failed" } as const;
  if (thread.success === null || thread.success.deletedAt !== null) {
    return { ok: false, status: 404, error: "thread_not_found" } as const;
  }
  if (!threadIsEligible(thread.success)) {
    return { ok: false, status: 409, error: "thread_unavailable" } as const;
  }
  return { ok: true, id: thread.success.id, projectId: thread.success.projectId } as const;
});
