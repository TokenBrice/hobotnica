import * as Schema from "effect/Schema";

import {
  CheckpointScopeId,
  IsoDateTime,
  NonNegativeInt,
  RunId,
  ThreadId,
  TurnItemId,
} from "./baseSchemas.ts";

export const VerifyGateName = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
);
export const VerifyGateDefinitionHash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export const VerifyGateGitOid = Schema.String.check(
  Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
);
export const VerifyGateDefaultTimeoutMs = 60_000;
export const VerifyGateDefaultMaxConsecutiveFailures = 3;

export const VerifyGateAction = Schema.Literals(["pr_create", "pr_merge"]);
export type VerifyGateAction = typeof VerifyGateAction.Type;
const VerifyGateStatus = Schema.Literals(["green", "stale", "failed", "unrun"]);
const VerifyGateRequireBefore = Schema.Array(VerifyGateAction).check(
  Schema.isMaxLength(2),
  Schema.isUnique(),
);
const VerifyGateAutoRunOn = Schema.Array(Schema.Literal("pre_pr")).check(
  Schema.isMaxLength(1),
  Schema.isUnique(),
);
const VerifyGateTrigger = Schema.Literals(["agent", "operator", "pre_pr"]);

const VerifyGateFields = {
  name: VerifyGateName,
  command: Schema.String.check(
    Schema.isMaxLength(4096),
    Schema.isPattern(/^[^\0]*$/),
    Schema.isPattern(/\S/),
  ),
  cwd: Schema.optionalKey(
    Schema.String.check(
      Schema.isMaxLength(512),
      Schema.isPattern(
        /^(?:\.|(?!\.{1,2}(?:\/|$))[^/\\:\x00-\x1f]+(?:\/(?!\.{1,2}(?:\/|$))[^/\\:\x00-\x1f]+)*)$/,
      ),
    ),
  ),
  timeoutMs: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 600_000 })),
  ),
  isolatedCheckout: Schema.optionalKey(Schema.Boolean),
  maxConsecutiveFailures: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
  ),
  requireBefore: Schema.optionalKey(VerifyGateRequireBefore),
  autoRunOn: Schema.optionalKey(VerifyGateAutoRunOn),
};

export const VerifyGateDefinition = Schema.Struct(VerifyGateFields);
export type VerifyGateDefinition = typeof VerifyGateDefinition.Type;

export const ApprovedVerifyGate = Schema.Struct({
  ...VerifyGateFields,
  definitionHash: VerifyGateDefinitionHash,
  approvedAt: IsoDateTime.check(
    Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/),
  ),
});
export type ApprovedVerifyGate = typeof ApprovedVerifyGate.Type;

export const ProposedVerifyGate = Schema.Struct({
  ...VerifyGateFields,
  definitionHash: VerifyGateDefinitionHash,
  approvalStatus: Schema.Literals(["unapproved", "matches", "differs"]),
});
export type ProposedVerifyGate = typeof ProposedVerifyGate.Type;

export const VerifyGateSubmodulePins = Schema.Record(
  Schema.String,
  Schema.Struct({
    pinCommitOid: VerifyGateGitOid,
    commonDirHash: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  }),
);
export type VerifyGateSubmodulePins = typeof VerifyGateSubmodulePins.Type;

export const VerifyGateResult = Schema.Struct({
  gate: VerifyGateName,
  definitionHash: VerifyGateDefinitionHash,
  passed: Schema.Boolean,
  verifiedGreen: Schema.Boolean,
  verificationReason: Schema.optionalKey(
    Schema.Literals([
      "command_failed",
      "command_unavailable",
      "timed_out",
      "aborted",
      "workspace_snapshot_unavailable",
      "submodule_snapshot_unavailable",
      "workspace_mutated_during_gate",
      "isolated_export_unavailable",
      "isolated_export_mutated_during_gate",
    ]),
  ),
  exitCode: Schema.NullOr(Schema.Int),
  durationMs: NonNegativeInt,
  treeOid: Schema.NullOr(VerifyGateGitOid),
  submoduleOids: Schema.Record(
    Schema.String,
    Schema.Struct({
      commitOid: VerifyGateGitOid,
      treeOid: VerifyGateGitOid,
    }),
  ),
  submodulePins: Schema.optionalKey(VerifyGateSubmodulePins),
  commitOid: Schema.NullOr(VerifyGateGitOid),
  headSha: Schema.NullOr(VerifyGateGitOid),
  scopeId: Schema.NullOr(CheckpointScopeId),
  runId: Schema.NullOr(RunId),
  trigger: Schema.optionalKey(VerifyGateTrigger),
  tailOutput: Schema.String,
  headOutput: Schema.optionalKey(Schema.String),
  mutatedFiles: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(50))),
  mutationDetail: Schema.optionalKey(
    Schema.Literals([
      "working_tree_changed",
      "dirty_submodules",
      "commit_only",
      "isolated_export_mutated_during_gate",
    ]),
  ),
  consecutiveFailures: NonNegativeInt,
  maxConsecutiveFailures: NonNegativeInt,
});
export type VerifyGateResult = typeof VerifyGateResult.Type;

export const VerifyGateReceiptRef = Schema.Struct({ threadId: ThreadId, itemId: TurnItemId });
export const VerifyGateToolResult = VerifyGateResult.mapFields((fields) => ({
  ...fields,
  receipt: VerifyGateReceiptRef,
}));

export const VerifyGateReceipt = Schema.Struct({
  receipt: VerifyGateReceiptRef,
  gate: VerifyGateName,
  definitionHash: VerifyGateDefinitionHash,
  approvalAt: Schema.optionalKey(IsoDateTime),
  verdict: Schema.Literals(["green", "failed"]),
  trigger: VerifyGateTrigger,
  headSha: Schema.NullOr(VerifyGateGitOid),
  commitOid: Schema.NullOr(VerifyGateGitOid),
});

const VerifyGateSummary = Schema.Struct({
  gate: VerifyGateName,
  command: VerifyGateFields.command,
  cwd: Schema.String,
  timeoutMs: NonNegativeInt,
  isolatedCheckout: Schema.Boolean,
  requireBefore: VerifyGateRequireBefore,
  autoRunOn: VerifyGateAutoRunOn,
  consecutiveFailures: NonNegativeInt,
  maxConsecutiveFailures: NonNegativeInt,
  canRun: Schema.Boolean,
  refusalReason: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  running: Schema.Boolean,
  lastExitCode: VerifyGateResult.fields.exitCode,
  lastDurationMs: Schema.NullOr(NonNegativeInt),
  lastVerificationReason: VerifyGateResult.fields.verificationReason,
  receipt: Schema.NullOr(VerifyGateReceiptRef),
});

const VerifyGateLogPage = Schema.Struct({
  receipt: VerifyGateReceiptRef,
  output: Schema.String,
  nextOffset: Schema.NullOr(NonNegativeInt),
  truncated: Schema.Boolean,
});

export const VerifyGateListInput = Schema.Struct({
  checkFreshness: Schema.optionalKey(Schema.Boolean),
  gate: Schema.optionalKey(VerifyGateName),
  receipt: Schema.optionalKey(VerifyGateReceiptRef),
  logOffset: Schema.optionalKey(NonNegativeInt),
  logBytes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 4, maximum: 32_768 }))),
});

export const VerifyGateStatusResult = Schema.Struct({
  freshness: Schema.Literal("checked"),
  snapshotUnavailable: Schema.Boolean,
  headSha: Schema.NullOr(VerifyGateGitOid),
  matchesCommit: Schema.Boolean,
  proposedGates: Schema.Array(ProposedVerifyGate),
  gates: Schema.Array(
    VerifyGateSummary.mapFields((fields) => ({ ...fields, status: VerifyGateStatus })),
  ),
});
export type VerifyGateStatusResult = typeof VerifyGateStatusResult.Type;

export const VerifyGateListResult = Schema.Union([
  VerifyGateStatusResult.mapFields((fields) => ({
    ...fields,
    log: Schema.optionalKey(Schema.NullOr(VerifyGateLogPage)),
  })),
  Schema.Struct({
    freshness: Schema.Literal("unchecked"),
    proposedGates: Schema.Array(ProposedVerifyGate),
    gates: Schema.Array(
      VerifyGateSummary.mapFields((fields) => ({
        ...fields,
        lastReceiptStatus: Schema.Literals(["green", "failed", "unrun"]),
      })),
    ),
    log: Schema.optionalKey(Schema.NullOr(VerifyGateLogPage)),
  }),
]);

export const VerifyGateDiffInput = Schema.Struct({
  threadId: ThreadId,
  treeOid: VerifyGateGitOid,
  baseCommitOid: Schema.optionalKey(VerifyGateGitOid),
  resultId: Schema.optionalKey(TurnItemId),
});
export const VerifyGateDiffResult = Schema.Struct({
  diff: Schema.String,
  truncated: Schema.Boolean,
  treeOid: VerifyGateGitOid,
  headSha: VerifyGateGitOid,
  changedFiles: Schema.Array(Schema.String),
  restoreResultId: Schema.optionalKey(TurnItemId),
});

export class VerifyGateError extends Schema.TaggedError<VerifyGateError>()("VerifyGateError", {
  code: Schema.Literals([
    "owner_required",
    "not_recorded",
    "workspace_unavailable",
    "diff_unavailable",
  ]),
}) {
  override get message(): string {
    switch (this.code) {
      case "owner_required":
        return "A local owner session is required for verification.";
      case "not_recorded":
        return "This thread has no matching verified green snapshot.";
      case "workspace_unavailable":
        return "The thread's Git workspace is unavailable.";
      case "diff_unavailable":
        return "Could not read the verification diff.";
    }
  }
}

export class VerifyGateFailure extends Schema.TaggedError<VerifyGateFailure>()(
  "VerifyGateFailure",
  {
    code: Schema.Literal("failure_cap_reached"),
    message: Schema.String,
    gate: VerifyGateName,
    definitionHash: VerifyGateDefinitionHash,
    consecutiveFailures: NonNegativeInt,
    maxConsecutiveFailures: NonNegativeInt,
  },
) {}

export const VerifyGateStatusInput = Schema.Struct({ threadId: ThreadId });
export const RunVerifyGateInput = Schema.Struct({ threadId: ThreadId, gate: VerifyGateName });
export class VerifyGateRequiredError extends Schema.TaggedError<VerifyGateRequiredError>()(
  "VerifyGateRequiredError",
  {
    action: VerifyGateAction,
    gates: Schema.Array(
      Schema.Struct({ gate: VerifyGateName, status: VerifyGateStatus, reason: Schema.String }),
    ),
  },
) {
  override get message(): string {
    return this.gates.map(({ gate, reason }) => gate + ": " + reason).join("; ");
  }
}

export const VerifyGateHistoryInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId).check(Schema.isMaxLength(64)),
});
export const VerifyGateHistoryResult = Schema.Array(
  Schema.Struct({ threadId: ThreadId, green: Schema.Boolean }),
);
