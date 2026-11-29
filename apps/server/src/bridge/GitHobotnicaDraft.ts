import {
  GitHobotnicaDraftInput,
  linkOriginIsFenced,
  ThreadId,
  type OrchestrationV2AppThread,
} from "@hobotnica/contracts";
import * as HostProcess from "@hobotnica/shared/HostProcess";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import {
  inspectPrivateTokenFile,
  readValidatedPrivateTokenFile,
} from "../security/privateTokenFile.ts";
import { timingSafeEqualStrings } from "../security/utils.ts";
import * as CockpitUiCommandHub from "./CockpitUiCommandHub.ts";
import { sanitizeExternalText } from "./externalText.ts";

export const GITHOBOTNICA_DRAFT_PATH = "/api/integrations/githobotnica/draft";
export const GITHOBOTNICA_DRAFT_MAX_BYTES = 64 * 1024;
const TOKEN_NAME = "githobotnica-bridge-token";
const decodeDraft = Schema.decodeUnknownEffect(Schema.fromJsonString(GitHobotnicaDraftInput));

type DraftResult =
  | { readonly ok: true; readonly status: "delivered"; readonly threadId: ThreadId }
  | {
      readonly ok: true;
      readonly status: "ambiguous";
      readonly candidateThreadIds: ReadonlyArray<ThreadId>;
    }
  | { readonly ok: false; readonly status: 400 | 404 | 409 | 503; readonly error: string };

export class GitHobotnicaDraft extends Context.Service<
  GitHobotnicaDraft,
  {
    readonly verifyToken: (bearer: string) => Effect.Effect<boolean>;
    readonly receive: (body: string) => Effect.Effect<DraftResult>;
  }
>()("hobotnica/bridge/GitHobotnicaDraft") {}

function threadIsEligible(
  thread: OrchestrationV2AppThread | null,
): thread is OrchestrationV2AppThread {
  return (
    thread !== null &&
    thread.deletedAt === null &&
    thread.archivedAt === null &&
    (thread.linkOrigin === undefined || !linkOriginIsFenced(thread.linkOrigin))
  );
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const uid = yield* HostProcess.UserId;
  const platform = yield* HostProcess.Platform;
  const random = yield* SecureRandom.SecureRandom;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const commands = yield* CockpitUiCommandHub.CockpitUiCommandHub;
  const tokenPath = path.join(config.secretsDir, TOKEN_NAME);
  const identity = { platform, uid };

  if (inspectPrivateTokenFile(tokenPath, identity).status === "missing") {
    yield* Effect.gen(function* () {
      const token = Buffer.from(yield* random.randomBytes(32)).toString("hex");
      const tempPath = `${tokenPath}.${yield* random.uuidV4()}.tmp`;
      yield* fs.makeDirectory(config.secretsDir, { recursive: true, mode: 0o700 });
      yield* fs.writeFileString(tempPath, `${token}\n`, { flag: "wx", mode: 0o600 });
      yield* fs
        .chmod(tempPath, 0o600)
        .pipe(
          Effect.andThen(fs.link(tempPath, tokenPath)),
          Effect.ensuring(fs.remove(tempPath, { force: true }).pipe(Effect.ignore)),
        );
    }).pipe(Effect.ignore);
  }
  if (readValidatedPrivateTokenFile(tokenPath, identity) === null) {
    yield* Effect.logWarning("GitHobotnica draft token is unavailable or unsafe.");
  }

  const verifyToken = Effect.fn("GitHobotnicaDraft.verifyToken")((bearer: string) =>
    Effect.sync(() => {
      const token = readValidatedPrivateTokenFile(tokenPath, identity);
      return token !== null && timingSafeEqualStrings(bearer, token);
    }),
  );

  const canonicalDirectory = Effect.fn("GitHobotnicaDraft.canonicalDirectory")(
    function* (value: string) {
      if (!path.isAbsolute(value)) return null;
      const resolved = yield* fs.realPath(value);
      return (yield* fs.stat(resolved)).type === "Directory" ? resolved : null;
    },
    Effect.orElseSucceed(() => null),
  );

  const matchingThreads = Effect.fn("GitHobotnicaDraft.matchingThreads")(function* (
    worktree: string,
  ) {
    const [threads, worktrees, projectShells] = yield* Effect.all([
      projections.listActiveThreads(),
      projections.getThreadWorktreePaths(),
      projects.listShells(),
    ]);
    const pathsByThread = new Map(
      worktrees.map(({ threadId, worktreePath }) => [threadId, worktreePath]),
    );
    const pathsByProject = new Map(
      projectShells.map(({ id, workspaceRoot }) => [id, workspaceRoot]),
    );
    const matchedPaths = new Map<string, boolean>();
    const matches: ThreadId[] = [];
    for (const { id, projectId } of threads) {
      const candidatePath = pathsByThread.get(id) ?? pathsByProject.get(projectId);
      if (candidatePath === undefined) continue;
      let matched = matchedPaths.get(candidatePath);
      if (matched === undefined) {
        matched = (yield* canonicalDirectory(candidatePath)) === worktree;
        matchedPaths.set(candidatePath, matched);
      }
      if (!matched) continue;
      const thread = yield* projections.findThread(id);
      if (
        threadIsEligible(thread) &&
        (thread.worktreePath ?? pathsByProject.get(thread.projectId)) === candidatePath
      ) {
        matches.push(id);
      }
    }
    return matches.toSorted();
  });

  const receive = Effect.fn("GitHobotnicaDraft.receive")(function* (
    body: string,
  ): Effect.fn.Return<DraftResult> {
    const decoded = yield* decodeDraft(body).pipe(Effect.orElseSucceed(() => null));
    if (decoded === null) return { ok: false, status: 400, error: "invalid_request" };
    const { worktreePath } = decoded;
    const title = sanitizeExternalText(decoded.title, 256).trim();
    const content = sanitizeExternalText(decoded.content, GITHOBOTNICA_DRAFT_MAX_BYTES, true);
    if (
      worktreePath.length > 4096 ||
      /[\p{Cc}\p{Cf}]/u.test(worktreePath) ||
      !worktreePath.isWellFormed() ||
      !path.isAbsolute(worktreePath) ||
      title === "" ||
      content.trim() === ""
    ) {
      return { ok: false, status: 400, error: "invalid_request" };
    }
    const optional = {
      ...(decoded.filePath === undefined
        ? {}
        : { filePath: sanitizeExternalText(decoded.filePath, 4096) }),
      ...(decoded.lineRange === undefined
        ? {}
        : { lineRange: sanitizeExternalText(decoded.lineRange, 64) }),
      ...(decoded.commitSha === undefined
        ? {}
        : { commitSha: sanitizeExternalText(decoded.commitSha, 128) }),
      ...(decoded.prNumber === undefined ? {} : { prNumber: decoded.prNumber }),
      ...(decoded.author === undefined
        ? {}
        : { author: sanitizeExternalText(decoded.author, 256) }),
      ...(decoded.branch === undefined
        ? {}
        : { branch: sanitizeExternalText(decoded.branch, 512) }),
    };
    let candidates: ReadonlyArray<ThreadId>;
    if (decoded.threadId !== undefined) {
      const threadId = sanitizeExternalText(decoded.threadId, 256).trim();
      if (threadId === "" || threadId !== decoded.threadId) {
        return { ok: false, status: 404, error: "thread_not_found" };
      }
      const thread = yield* projections.findThread(ThreadId.make(threadId)).pipe(Effect.result);
      if (thread._tag === "Failure")
        return { ok: false, status: 503, error: "thread_lookup_failed" };
      if (thread.success === null || thread.success.deletedAt !== null) {
        return { ok: false, status: 404, error: "thread_not_found" };
      }
      if (!threadIsEligible(thread.success)) {
        return { ok: false, status: 409, error: "thread_unavailable" };
      }
      candidates = [thread.success.id];
    } else {
      const worktree = yield* canonicalDirectory(worktreePath);
      if (worktree === null) return { ok: false, status: 404, error: "worktree_not_found" };
      const matched = yield* matchingThreads(worktree).pipe(Effect.result);
      if (matched._tag === "Failure")
        return { ok: false, status: 503, error: "thread_lookup_failed" };
      candidates = matched.success;
      if (candidates.length === 0) return { ok: false, status: 404, error: "thread_not_found" };
    }
    const targetThreadId = candidates.length === 1 ? (candidates[0] ?? null) : null;
    const candidateThreadIds = targetThreadId === null ? candidates : [];
    const delivered = yield* commands.dispatchDraft({
      type: "insertDraft",
      source: "githobotnica",
      targetThreadId,
      candidateThreadIds,
      kind: decoded.kind,
      title,
      content,
      ...optional,
      untrustedExternal: decoded.kind === "pr_comment" || decoded.untrustedExternal === true,
      receivedAt: DateTime.formatIso(yield* DateTime.now),
    });
    if (!delivered) return { ok: false, status: 503, error: "cockpit_unavailable" };
    return targetThreadId === null
      ? { ok: true, status: "ambiguous", candidateThreadIds }
      : { ok: true, status: "delivered", threadId: targetThreadId };
  });

  return GitHobotnicaDraft.of({ verifyToken, receive });
});

export const layer = Layer.effect(GitHobotnicaDraft, make);
