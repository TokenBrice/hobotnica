/// <reference types="vite-plus/client" />
import type * as Brand from "effect/Brand";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import type * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import { CockpitUiVoiceStateCommand } from "./cockpitUi.ts";
import { VoiceStatusResult, VoiceCaptureSessionEvent } from "./voice.ts";
import { describe, expect, it } from "vite-plus/test";

import type { OmittedWhenNullEncoded } from "./baseSchemas.ts";

import goldenFixture from "./__fixtures__/orchestrationV2.golden.json" with { type: "json" };
import cockpitWireTypesGeneratedSource from "./cockpitWireTypes.gen.ts?raw";
import cockpitWireTypesSource from "./cockpitWireTypes.ts?raw";
import {
  LocalAuthCreateSessionRequest,
  LocalAuthCreateSessionResult,
  LocalAuthDeleteSessionResult,
  LocalAuthSessionState,
} from "./auth.ts";
import { ClaudeVilleFocusResult, CockpitFocusRequest, CockpitUiCommand } from "./cockpitUi.ts";
import type {
  RpcAckFrame,
  RpcChunkFrame,
  RpcDefectFrame,
  RpcExitFrame,
  RpcInterruptFrame,
  RpcPingFrame,
  RpcPongFrame,
  RpcRequestFrame,
  WireAssetCreateUrlResult,
  WireAttachmentCreateUploadUrlResult,
  WireClaudeVilleFocusResult,
  WireClientServerSettingsPatch,
  WireCockpitFocusRequest,
  WireCockpitUiFocusCommand,
  WireVoiceCaptureSessionEvent,
  WireCockpitUiInsertDictationCommand,
  WireCockpitUiInsertDraftCommand,
  WireCockpitUiVoiceStateCommand,
  WireVoiceStatusResult,
  WireCockpitUiCommandEvent,
  WireCommandOutputFrame,
  WireEnvironmentHttpError,
  WireExecutionEnvironmentDescriptor,
  WireFilesystemBrowseInput,
  WireFilesystemBrowseResult,
  WireLocalAuthCreateSessionRequest,
  WireLocalAuthCreateSessionResult,
  WireLocalAuthDeleteSessionResult,
  WireLocalAuthLaunchNonceResult,
  WireLocalAuthSessionState,
  WireModelSelection,
  WireOrchestrationV2CompactedThreadHistoryPage,
  WireOrchestrationV2CompactedThreadSnapshotStreamItem,
  WireOrchestrationV2DispatchCommandResult,
  WireOrchestrationV2DomainEvent,
  WireOrchestrationV2TurnItem,
  WireOrchestrationV2GetNativeChildWorkResult,
  WireOrchestrationV2GetThreadSubagentsResult,
  WireOrchestrationV2GetTurnItemResult,
  WireOrchestrationV2RawThreadSnapshotStreamItem,
  WireOrchestrationV2RawUnknownEventStreamItem,
  WireOrchestrationV2SearchThreadsResult,
  WireOrchestrationV2ShellHttpSnapshot,
  WireOrchestrationV2ShellResumable,
  WireOrchestrationV2ShellStreamItem,
  WireOrchestrationV2SubagentTelemetryFrame,
  WireOrchestrationV2SubscribeThreadInput,
  WireOrchestrationV2ThreadEventStreamItem,
  WireOrchestrationV2ThreadHistoryPage,
  WireOrchestrationV2ThreadShell,
  WireOrchestrationV2ThreadSnapshotStreamItem,
  WireOrchestrationV2ThreadStreamItem,
  WireProjectCloneActionInput,
  WireProjectCloneActionResult,
  WireProjectCloneListEvent,
  WireProjectCloneStartInput,
  WireProjectCloneStartResult,
  WireProjectCloneSubscribeInput,
  WireProjectCreateNewInput,
  WireProjectCreateNewResult,
  WireProjectMutation,
  WireProviderAuthCancelInput,
  WireProviderAuthRespondInput,
  WireProviderAuthStartInput,
  WireProviderAuthState,
  WireProviderModelPreferences,
  WireProviderSetupInput,
  WirePublicOrchestrationV2Command,
  WirePublicOrchestrationV2CommandType,
  WirePullRequestChecks,
  WirePullRequestSummary,
  WireSecretRequestAnswerInput,
  WireServerConfigStreamEvent,
  WireServerSettings,
  WireSourceControlRepositoryInfo,
  WireSourceControlRepositoryLookupInput,
  WireSourceControlWritingStyleSettings,
  WireTextGeneratorConfig,
  WireWorktreeCleanupRules,
  WireWorktreeSetupEvent,
  WireWorktreeSubmodules,
  WireWsStreamRpcMap,
  WireWsUnaryRpcMap,
  WireWsUnaryRpcTag,
  WireWsStreamRpcTag,
} from "./cockpitWireTypes.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";
import { EnvironmentHttpCommonError, LocalAuthLaunchNonceResult } from "./environmentHttp.ts";
import { FilesystemBrowseInput, FilesystemBrowseResult } from "./filesystem.ts";
import type { ModelSelection } from "./modelSelection.ts";
import {
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2CommandOutputFrame,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2NotificationSource,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2TurnItem,
  OrchestrationV2ShellHttpSnapshot,
  OrchestrationV2ShellResumable,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2ThreadShell,
  PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES,
  PublicOrchestrationV2Command,
} from "./orchestrationV2.ts";
import {
  ProjectCreateNewInput,
  ProjectCreateNewResult,
  type ProjectIconOverride,
} from "./project.ts";
import {
  ProjectCloneActionInput,
  ProjectCloneActionResult,
  ProjectCloneListEvent,
  ProjectCloneStartInput,
  ProjectCloneStartResult,
  ProjectCloneSubscribeInput,
} from "./projectClone.ts";
import {
  ProviderAuthCancelInput,
  ProviderAuthRespondInput,
  ProviderAuthStartInput,
  ProviderAuthState,
  ProviderSetupInput,
} from "./providerSetup.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";
import { SecretRequestAnswerInput } from "./secretRequest.ts";
import { ServerSettings, ServerSettingsPatch } from "./settings.ts";
import {
  SourceControlRepositoryInfo,
  SourceControlRepositoryLookupInput,
} from "./sourceControl.ts";
import {
  OrchestrationV2GetThreadSubagentsResult,
  OrchestrationV2SubagentTelemetryFrame,
} from "./subagentTelemetry.ts";

type AssertTrue<T extends true> = T;
type AssertExtends<From extends To, To> = [From, To];
type IsExact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type IsIdentical<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type UnbrandKey<K> = K extends Brand.Brand<string> ? string : K;
type OptionalKeys<T> = { [K in keyof T]-?: {} extends Pick<T, K> ? K : never }[keyof T];
type RequiredKeys<T> = Exclude<keyof T, OptionalKeys<T>>;

type Discriminants = "type" | "_tag" | "kind" | "operation";
type MatchingVariant<E, D> = D extends object
  ? D extends Pick<E, Extract<Discriminants, keyof E>>
    ? D
    : never
  : never;
type PresentAt<D, K> = D extends unknown ? (K extends keyof D ? D[K] : never) : never;
type ValueAt<D, K> = [PresentAt<D, K>] extends [never] ? unknown : PresentAt<D, K>;
type ArrayItem<T> = T extends ReadonlyArray<infer Item> ? Item : never;
type RecordValue<T> = T extends object ? T[keyof T] : never;
type HasOmittedWhenNullMarker<E> = unknown extends E
  ? false
  : [Extract<E, OmittedWhenNullEncoded>] extends [never]
    ? false
    : true;
type OmittedWhenNullKeys<E> = {
  [K in keyof E]-?: HasOmittedWhenNullMarker<E[K]> extends true ? K : never;
}[keyof E];
type EmittedRequiredKeys<E, D> =
  | RequiredKeys<E>
  | ([D] extends [never] ? never : Exclude<keyof E & RequiredKeys<D>, OmittedWhenNullKeys<E>>);
type OpenDiscriminant<E, D> = [D] extends [never]
  ? never
  : {
      [K in Extract<Discriminants, keyof E & keyof D>]-?: string extends E[K]
        ? string extends UnbrandKey<D[K]>
          ? never
          : K
        : never;
    }[Extract<Discriminants, keyof E & keyof D>];
// These encoders write canonical fields for legacy model selections, icons, and kind fallbacks.
type HasCanonicalEncoding<E, D> = [D] extends [never]
  ? false
  : IsExact<E, typeof ModelSelection.Encoded> extends true
    ? unknown extends D
      ? false
      : true
    : IsExact<NonNullable<D>, ProjectIconOverride> extends true
      ? true
      : "kind" extends OpenDiscriminant<E, D>
        ? IsExact<D, OrchestrationV2NotificationSource> extends true
          ? true
          : IsExact<D, OrchestrationV2PendingBackgroundTask>
        : false;
type CompatibilityDiscriminant<E, D> =
  HasCanonicalEncoding<E, D> extends true ? never : OpenDiscriminant<E, D>;

// Compare encoded fields. Decoded types refine open compatibility transforms and keys that
// the server always emits from decoding defaults, except keys marked by OmittedWhenNull.
type NormalizeWire<E, D = unknown> =
  IsExact<E, Schema.Json> extends true
    ? Schema.Json
    : HasOmittedWhenNullMarker<E> extends true
      ? NormalizeWire<unknown extends D ? Exclude<E, OmittedWhenNullEncoded> : D>
      : NormalizeWireValue<E, D>;

type NormalizeWireValue<E, D> = unknown extends E
  ? [D] extends [never]
    ? unknown
    : IsExact<unknown, D> extends true
      ? unknown
      : NormalizeWire<D>
  : E extends Brand.Brand<string>
    ? E extends string
      ? string
      : E extends number
        ? number
        : E
    : E extends Date | DateTime.Utc
      ? string
      : E extends Duration.Duration
        ? number
        : E extends string | number | boolean | null | undefined | void
          ? E
          : E extends ReadonlyArray<infer Item>
            ? number extends E["length"]
              ? E extends readonly [unknown, ...Array<unknown>]
                ? { [K in keyof E]: NormalizeWire<E[K], ValueAt<D, K>> }
                : E extends unknown[]
                  ? Array<NormalizeWire<Item, ArrayItem<D>>>
                  : ReadonlyArray<NormalizeWire<Item, ArrayItem<D>>>
              : { [K in keyof E]: NormalizeWire<E[K], ValueAt<D, K>> }
            : E extends object
              ? string extends UnbrandKey<keyof E>
                ? { readonly [K in keyof E as UnbrandKey<K>]: NormalizeWire<E[K], RecordValue<D>> }
                : CompatibilityDiscriminant<E, D> extends never
                  ? HasCanonicalEncoding<E, D> extends true
                    ? NormalizeWire<NonNullable<D>>
                    : NormalizeObject<E, MatchingVariant<E, D>>
                  : never
              : E;

type NormalizeObject<E, D> = {
  readonly [K in EmittedRequiredKeys<E, D> as UnbrandKey<K>]-?: NormalizeWire<
    K extends RequiredKeys<E> ? E[K] : Exclude<E[K], undefined>,
    ValueAt<D, K>
  >;
} & {
  readonly [K in Exclude<keyof E, EmittedRequiredKeys<E, D>> as UnbrandKey<K>]?: Exclude<
    NormalizeWire<Exclude<E[K], undefined>, ValueAt<D, K>>,
    undefined
  >;
};

type JsonEncoded<S extends Schema.Constraint> = NormalizeWire<S["Encoded"]>;
type JsonEmitted<S extends Schema.Constraint> = S extends {
  readonly to: { readonly schema: infer Inner extends Schema.Constraint };
}
  ? JsonEmitted<Inner>
  : NormalizeWire<S["Encoded"], S["Type"]>;

type CompatibilityExclusions<E, D, Path extends string> =
  IsExact<E, D> extends true
    ? never
    : IsExact<E, Schema.Json> extends true
      ? never
      : unknown extends D
        ? never
        : E extends ReadonlyArray<infer Item>
          ? CompatibilityExclusions<Item, ArrayItem<D>, `${Path}[]`>
          : E extends object
            ? string extends UnbrandKey<keyof E>
              ? CompatibilityExclusions<RecordValue<E>, RecordValue<D>, `${Path}.${string}`>
              : CompatibilityDiscriminant<E, D> extends never
                ? HasCanonicalEncoding<E, D> extends true
                  ? never
                  : {
                      [K in keyof E & string]-?: CompatibilityExclusions<
                        E[K],
                        ValueAt<MatchingVariant<E, D>, K>,
                        `${Path}.${K}`
                      >;
                    }[keyof E & string]
                : [Path, [CompatibilityDiscriminant<E, D>, E]]
            : never;

type EmittedCompatibilityExclusions<S extends Schema.Constraint, Path extends string> = S extends {
  readonly to: { readonly schema: infer Inner extends Schema.Constraint };
}
  ? EmittedCompatibilityExclusions<Inner, Path>
  : CompatibilityExclusions<S["Encoded"], S["Type"], Path>;

type SeenKeyPair<Seen, A, B> = Seen extends [infer PreviousA, infer PreviousB]
  ? IsIdentical<[A, B], [PreviousA, PreviousB]>
  : never;

type VariantsWithExactKeys<A, B, Seen> = B extends unknown
  ? [A] extends [B]
    ? A extends ReadonlyArray<infer AItem>
      ? B extends ReadonlyArray<infer BItem>
        ? HaveExactKeys<AItem, BItem, Seen>
        : false
      : A extends object
        ? B extends object
          ? string extends keyof A
            ? string extends keyof B
              ? HaveExactKeys<A[string], B[string], Seen>
              : false
            : IsExact<keyof A, keyof B> extends true
              ? false extends {
                  [K in keyof A & keyof B]-?: HaveExactKeys<A[K], B[K], Seen>;
                }[keyof A & keyof B]
                ? false
                : true
              : false
          : false
        : true
    : false
  : never;

type HaveExactKeys<A, B, Seen = never> =
  true extends SeenKeyPair<Seen, A, B>
    ? true
    : IsExact<A, Schema.Json> extends true
      ? IsExact<A, B>
      : false extends (
            A extends unknown
              ? true extends VariantsWithExactKeys<A, B, Seen | [A, B]>
                ? true
                : false
              : never
          )
        ? false
        : true;
type HaveSameKeys<A, B> = HaveExactKeys<A, B> extends true ? HaveExactKeys<B, A> : false;

type MountedRpc = RpcGroup.Rpcs<typeof WsRpcGroup>;
type EmittedResponseSchema<Rpc extends MountedRpc> = Rpc["successSchema"] extends {
  readonly success: infer Item extends Schema.Constraint;
}
  ? Item
  : Rpc["successSchema"];
type RpcResponse<Rpc extends MountedRpc> = Rpc["successSchema"] extends {
  readonly success: Schema.Constraint;
}
  ? JsonEmitted<EmittedResponseSchema<Rpc>>
  : JsonUnaryResponse<JsonEmitted<EmittedResponseSchema<Rpc>>>;
// Effect's JSON codec encodes undefined success values as null. Void RPCs keep their caller type.
type JsonUnaryResponse<T> = [T] extends [void]
  ? T
  : undefined extends T
    ? Exclude<T, undefined> | null
    : T;

type WireWsRpcMap = WireWsUnaryRpcMap & WireWsStreamRpcMap;
type WireWsRpcTag = keyof WireWsRpcMap;
type EncodedWsRpcMap = {
  [Rpc in MountedRpc as Rpc["_tag"]]: {
    readonly payload: JsonEncoded<Rpc["payloadSchema"]>;
    readonly response: RpcResponse<Rpc>;
    readonly stream: Rpc["successSchema"] extends { readonly success: Schema.Constraint }
      ? true
      : false;
  };
};
type _CheckCompatibilityExclusions = AssertTrue<
  IsIdentical<
    {
      [Rpc in MountedRpc as Rpc["_tag"]]: EmittedCompatibilityExclusions<
        EmittedResponseSchema<Rpc>,
        `${Rpc["_tag"]}.response`
      >;
    }[WireWsRpcTag],
    [
      "orchestration.subscribeThread.response.event",
      ["type", { readonly type: string; readonly payload?: unknown }],
    ]
  >
>;
type _CheckTurnItemTags = AssertTrue<
  IsExact<WireOrchestrationV2TurnItem["type"], OrchestrationV2TurnItem["type"]>
>;
type _CheckDomainEventTags = AssertTrue<
  IsExact<WireOrchestrationV2DomainEvent["type"], OrchestrationV2DomainEvent["type"]>
>;
type WireTagsByStream<Streaming extends boolean> = {
  [Tag in WireWsRpcTag]: WireWsRpcMap[Tag]["stream"] extends Streaming ? Tag : never;
}[WireWsRpcTag];
type _CheckWireUnaryTags = AssertTrue<IsExact<WireWsUnaryRpcTag, WireTagsByStream<false>>>;
type _CheckWireStreamTags = AssertTrue<IsExact<WireWsStreamRpcTag, WireTagsByStream<true>>>;
type _CheckMountedRpcTags = AssertTrue<IsExact<keyof EncodedWsRpcMap, WireWsRpcTag>>;
type _CheckMountedRpcFields = AssertExtends<
  {
    [Tag in WireWsRpcTag]: [
      IsExact<keyof WireWsRpcMap[Tag]["payload"], keyof EncodedWsRpcMap[Tag]["payload"]>,
      IsExact<keyof WireWsRpcMap[Tag]["response"], keyof EncodedWsRpcMap[Tag]["response"]>,
    ];
  },
  Record<WireWsRpcTag, [true, true]>
>;
type _CheckMountedRpcPayloads = AssertExtends<
  WireWsRpcMap,
  { [Tag in WireWsRpcTag]: Pick<EncodedWsRpcMap[Tag], "payload" | "stream"> }
>;
type _CheckMountedRpcResponses = AssertExtends<
  EncodedWsRpcMap,
  { [Tag in WireWsRpcTag]: Pick<WireWsRpcMap[Tag], "response"> }
>;

// These payloads use canonical cockpit shapes while the server decodes legacy inputs.
type CanonicalPayloadTag = Exclude<
  WireWsRpcTag,
  | "server.updateSettings"
  | "projects.mutate"
  | "orchestration.dispatchCommand"
  | "orchestration.launchThread"
>;
type _CheckCanonicalPayloads = AssertExtends<
  EncodedWsRpcMap,
  { [Tag in CanonicalPayloadTag]: Pick<WireWsRpcMap[Tag], "payload"> }
>;

// Settings are compatible with other server versions. Thread streams also
// accept unknown events and compacted snapshots beyond the underlying non-compacted schema.
type CanonicalResponseTag = Exclude<
  WireWsRpcTag,
  "server.updateSettings" | "subscribeServerConfig" | "orchestration.subscribeThread"
>;
type _CheckCanonicalResponses = AssertExtends<
  WireWsRpcMap,
  { [Tag in CanonicalResponseTag]: Pick<EncodedWsRpcMap[Tag], "response"> }
>;
type _CheckCanonicalPayloadKeys = AssertExtends<
  {
    [Tag in CanonicalPayloadTag]: HaveSameKeys<
      EncodedWsRpcMap[Tag]["payload"],
      WireWsRpcMap[Tag]["payload"]
    >;
  },
  Record<CanonicalPayloadTag, true>
>;
type _CheckCanonicalResponseKeys = AssertExtends<
  {
    [Tag in CanonicalResponseTag]: HaveExactKeys<
      EncodedWsRpcMap[Tag]["response"],
      WireWsRpcMap[Tag]["response"]
    >;
  },
  Record<CanonicalResponseTag, true>
>;
type _CheckProjectMutationPayload = AssertTrue<
  IsIdentical<WireWsRpcMap["projects.mutate"]["payload"], WireProjectMutation>
>;
type _CheckProjectMutationCanonicalModel = AssertTrue<
  IsExact<
    NonNullable<
      Extract<WireProjectMutation, { readonly type: "project.create" }>["defaultModelSelection"]
    >,
    WireModelSelection
  >
>;

// Settings patches write canonical values: no `unknown` leaves, decoded required keys stay
// required, and project override entries keep keys from other server versions.
type PatchProjectOverrides = NonNullable<
  NonNullable<WireClientServerSettingsPatch["projectSettingsOverrides"]>[string]
>;
type _CheckPatchWorktreeSubmodules = AssertTrue<
  IsExact<NonNullable<PatchProjectOverrides["worktreeSubmodules"]>, WireWorktreeSubmodules>
>;
type _CheckPatchProjectWorktreeCleanupRules = AssertTrue<
  IsExact<
    Extract<
      NonNullable<PatchProjectOverrides["worktreeCleanup"]>,
      { readonly mode: "custom" }
    >["rules"],
    WireWorktreeCleanupRules
  >
>;
type _CheckPatchProjectWritingStyle = AssertTrue<
  IsExact<
    NonNullable<PatchProjectOverrides["sourceControlWritingStyle"]>,
    WireSourceControlWritingStyleSettings
  >
>;
type _CheckPatchModelPreferences = AssertTrue<
  IsExact<
    NonNullable<WireClientServerSettingsPatch["providerModelPreferences"]>,
    WireProviderModelPreferences
  >
>;
type _CheckPatchTextGenerators = AssertTrue<
  IsExact<
    NonNullable<WireClientServerSettingsPatch["textGenerators"]>[string],
    WireTextGeneratorConfig | null
  >
>;
const projectOverridesPatch = {
  projectSettingsOverrides: {
    project: {
      worktreeSubmodules: "top-level",
      sourceControlWritingStyle: {
        mode: "custom",
        customInstructions: "Short titles.",
        followChangeRequestTemplates: true,
      },
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeKeepWhen: "any-local-files",
          worktreeAfterDays: null,
          worktreeSettledAfterDays: null,
          worktreeOnMerge: true,
          worktreeOnDelete: true,
          worktreeUnchanged: false,
        },
      },
      settingFromNewerServer: { enabled: true },
    },
    removed: null,
  },
  providerModelPreferences: { codex: { modelOrder: ["a"], hiddenModels: [] } },
} satisfies WireClientServerSettingsPatch;
const invalidPatches: ReadonlyArray<WireClientServerSettingsPatch> = [
  // @ts-expect-error A settings-patch leaf is never `unknown`.
  { projectSettingsOverrides: { project: { worktreeSubmodules: 123 } } },
  // @ts-expect-error Decoded writing style settings require every field.
  { projectSettingsOverrides: { project: { sourceControlWritingStyle: { mode: "custom" } } } },
  {
    projectSettingsOverrides: {
      project: {
        worktreeCleanup: {
          mode: "custom",
          // @ts-expect-error Project cleanup rules are whole rule sets.
          rules: { worktreeAfterDays: 7, worktreeOnMerge: true },
        },
      },
    },
  },
  // @ts-expect-error Model preferences carry both lists.
  { providerModelPreferences: { codex: { modelOrder: ["a"] } } },
  // @ts-expect-error Text generator configs carry their key and enabled state.
  { textGenerators: { local: { kind: "anthropic", baseUrl: "http://localhost" } } },
];

// Nonempty schema arrays stay nonempty on the wire.
const NonEmptyWireFixture = Schema.Struct({
  ids: Schema.NonEmptyArray(Schema.String),
  nested: Schema.optionalKey(Schema.Struct({ kinds: Schema.NonEmptyArray(Schema.String) })),
});
type NonEmptyWireFixture = JsonEmitted<typeof NonEmptyWireFixture>;
const nonEmptyWireFixture = {
  ids: ["a"],
  nested: { kinds: ["b"] },
} satisfies NonEmptyWireFixture;
const emptyWireFixtures: ReadonlyArray<NonEmptyWireFixture> = [
  // @ts-expect-error `ids` is a nonempty array.
  { ids: [] },
  // @ts-expect-error `kinds` is a nonempty array.
  { ids: ["a"], nested: { kinds: [] } },
];

type _CheckOmittedSettingsKey = AssertExtends<
  Pick<JsonEmitted<typeof ServerSettings>, "defaultThreadEnvMode">,
  Pick<WireServerSettings, "defaultThreadEnvMode">
>;

const decodeTelemetryFrame = Schema.decodeSync(
  Schema.toCodecJson(OrchestrationV2SubagentTelemetryFrame),
);
const decodeThreadSubagentsResult = Schema.decodeSync(
  Schema.toCodecJson(OrchestrationV2GetThreadSubagentsResult),
);
const decodeCommandOutputFrame = Schema.decodeSync(
  Schema.toCodecJson(OrchestrationV2CommandOutputFrame),
);
const decodeVoiceState = Schema.decodeSync(CockpitUiVoiceStateCommand);
const decodeVoiceStatusResult = Schema.decodeSync(Schema.toCodecJson(VoiceStatusResult));
const decodeVoiceCaptureSessionEvent = Schema.decodeSync(
  Schema.toCodecJson(VoiceCaptureSessionEvent),
);
const decodeCockpitUiCommand = Schema.decodeSync(Schema.toCodecJson(CockpitUiCommand));
const decodeClaudeVilleFocusResult = Schema.decodeSync(Schema.toCodecJson(ClaudeVilleFocusResult));
const decodeSecretRequestAnswerInput = Schema.decodeSync(
  Schema.toCodecJson(SecretRequestAnswerInput),
);
const decodeLocalAuthSessionState = Schema.decodeSync(Schema.toCodecJson(LocalAuthSessionState));
const decodeFilesystemBrowseInput = Schema.decodeSync(Schema.toCodecJson(FilesystemBrowseInput));
const decodeFilesystemBrowseResult = Schema.decodeSync(Schema.toCodecJson(FilesystemBrowseResult));
const decodeProjectCreateNewInput = Schema.decodeSync(Schema.toCodecJson(ProjectCreateNewInput));
const decodeProjectCreateNewResult = Schema.decodeSync(Schema.toCodecJson(ProjectCreateNewResult));
const decodeProjectCloneStartInput = Schema.decodeSync(Schema.toCodecJson(ProjectCloneStartInput));
const decodeProjectCloneStartResult = Schema.decodeSync(
  Schema.toCodecJson(ProjectCloneStartResult),
);
const decodeProjectCloneActionInput = Schema.decodeSync(
  Schema.toCodecJson(ProjectCloneActionInput),
);
const decodeProjectCloneActionResult = Schema.decodeSync(
  Schema.toCodecJson(ProjectCloneActionResult),
);
const decodeProjectCloneSubscribeInput = Schema.decodeSync(
  Schema.toCodecJson(ProjectCloneSubscribeInput),
);
const decodeProjectCloneListEvent = Schema.decodeSync(Schema.toCodecJson(ProjectCloneListEvent));
const decodeSourceControlRepositoryLookupInput = Schema.decodeSync(
  Schema.toCodecJson(SourceControlRepositoryLookupInput),
);
const decodeSourceControlRepositoryInfo = Schema.decodeSync(
  Schema.toCodecJson(SourceControlRepositoryInfo),
);
const decodeProviderAuthStartInput = Schema.decodeSync(Schema.toCodecJson(ProviderAuthStartInput));
const decodeProviderAuthRespondInput = Schema.decodeSync(
  Schema.toCodecJson(ProviderAuthRespondInput),
);
const decodeProviderAuthCancelInput = Schema.decodeSync(
  Schema.toCodecJson(ProviderAuthCancelInput),
);
const decodeProviderSetupInput = Schema.decodeSync(Schema.toCodecJson(ProviderSetupInput));
const decodeProviderAuthState = Schema.decodeSync(Schema.toCodecJson(ProviderAuthState));
const decodeClientServerSettingsPatch = Schema.decodeSync(Schema.toCodecJson(ServerSettingsPatch));

type ContractWsRpcTag =
  | (typeof WS_METHODS)[keyof typeof WS_METHODS]
  | (typeof ORCHESTRATION_V2_WS_METHODS)[keyof typeof ORCHESTRATION_V2_WS_METHODS];

type _CheckWsRpcTagsExact = AssertTrue<IsExact<WireWsRpcTag, ContractWsRpcTag>>;
type _CheckPublicCommandTypesExact = AssertTrue<
  IsExact<WirePublicOrchestrationV2CommandType, PublicOrchestrationV2Command["type"]>
>;

// HTTP responses and request bodies outside the mounted WebSocket group.
type _CheckShellHttpSnapshot = AssertExtends<
  JsonEmitted<typeof OrchestrationV2ShellHttpSnapshot>,
  WireOrchestrationV2ShellHttpSnapshot
>;
type _CheckShellResumable = AssertExtends<
  JsonEmitted<typeof OrchestrationV2ShellResumable>,
  WireOrchestrationV2ShellResumable
>;
type _CheckThreadShell = AssertExtends<
  JsonEmitted<typeof OrchestrationV2ThreadShell>,
  WireOrchestrationV2ThreadShell
>;
type _CheckThreadHistoryPage = AssertExtends<
  JsonEmitted<typeof OrchestrationV2ThreadHistoryPage>,
  WireOrchestrationV2ThreadHistoryPage | WireOrchestrationV2CompactedThreadHistoryPage
>;
type _CheckEnvironmentDescriptor = AssertExtends<
  JsonEmitted<typeof ExecutionEnvironmentDescriptor>,
  WireExecutionEnvironmentDescriptor
>;
type _CheckLocalAuthSessionState = AssertExtends<
  JsonEmitted<typeof LocalAuthSessionState>,
  WireLocalAuthSessionState
>;
type _CheckLocalAuthCreateSessionResult = AssertExtends<
  JsonEmitted<typeof LocalAuthCreateSessionResult>,
  WireLocalAuthCreateSessionResult
>;
type _CheckLocalAuthLaunchNonceResult = AssertExtends<
  JsonEmitted<typeof LocalAuthLaunchNonceResult>,
  WireLocalAuthLaunchNonceResult
>;
type _CheckLocalAuthDeleteSessionResult = AssertExtends<
  JsonEmitted<typeof LocalAuthDeleteSessionResult>,
  WireLocalAuthDeleteSessionResult
>;
type _CheckEnvironmentHttpError = AssertExtends<
  JsonEmitted<typeof EnvironmentHttpCommonError>,
  WireEnvironmentHttpError
>;
type _CheckCockpitFocusRequest = AssertExtends<
  JsonEncoded<typeof CockpitFocusRequest>,
  WireCockpitFocusRequest
>;
type _CheckReverseCockpitFocusRequest = AssertExtends<
  WireCockpitFocusRequest,
  JsonEncoded<typeof CockpitFocusRequest>
>;
type _CheckReverseLocalAuthCreateSessionRequest = AssertExtends<
  WireLocalAuthCreateSessionRequest,
  JsonEncoded<typeof LocalAuthCreateSessionRequest>
>;
type CanonicalHttpShapes = {
  shellSnapshot: _CheckShellHttpSnapshot;
  shellResumable: _CheckShellResumable;
  threadShell: _CheckThreadShell;
  threadHistory: [
    JsonEmitted<typeof OrchestrationV2ThreadHistoryPage>,
    WireOrchestrationV2ThreadHistoryPage,
  ];
  environment: _CheckEnvironmentDescriptor;
  sessionState: _CheckLocalAuthSessionState;
  createSession: _CheckLocalAuthCreateSessionResult;
  launchNonce: _CheckLocalAuthLaunchNonceResult;
  deleteSession: _CheckLocalAuthDeleteSessionResult;
  environmentError: _CheckEnvironmentHttpError;
  focus: _CheckCockpitFocusRequest;
  sessionRequest: _CheckReverseLocalAuthCreateSessionRequest;
};
type _CheckCanonicalHttpKeys = AssertExtends<
  {
    [Shape in keyof CanonicalHttpShapes]: HaveExactKeys<
      CanonicalHttpShapes[Shape][0],
      CanonicalHttpShapes[Shape][1]
    >;
  },
  Record<keyof CanonicalHttpShapes, true>
>;

// Keep compile-time checks referenced without emitting runtime overhead.
type _AllCompileTimeChecks = [
  _CheckMountedRpcTags,
  _CheckMountedRpcFields,
  _CheckCompatibilityExclusions,
  _CheckCanonicalPayloads,
  _CheckCanonicalResponses,
  _CheckCanonicalPayloadKeys,
  _CheckCanonicalResponseKeys,
  _CheckCanonicalHttpKeys,
  _CheckOmittedSettingsKey,
  _CheckProjectMutationPayload,
  _CheckProjectMutationCanonicalModel,
  _CheckPatchWorktreeSubmodules,
  _CheckPatchProjectWorktreeCleanupRules,
  _CheckPatchProjectWritingStyle,
  _CheckPatchModelPreferences,
  _CheckPatchTextGenerators,
  _CheckTurnItemTags,
  _CheckDomainEventTags,
  _CheckMountedRpcPayloads,
  _CheckMountedRpcResponses,
  _CheckWsRpcTagsExact,
  _CheckPublicCommandTypesExact,
  _CheckShellHttpSnapshot,
  _CheckShellResumable,
  _CheckThreadShell,
  _CheckThreadHistoryPage,
  _CheckEnvironmentDescriptor,
  _CheckLocalAuthSessionState,
  _CheckLocalAuthCreateSessionResult,
  _CheckLocalAuthLaunchNonceResult,
  _CheckLocalAuthDeleteSessionResult,
  _CheckEnvironmentHttpError,
  _CheckCockpitFocusRequest,
  _CheckReverseCockpitFocusRequest,
  _CheckReverseLocalAuthCreateSessionRequest,
  _CheckGoldenSections,
  _CheckGoldenSectionKeys,
];

interface GoldenFixtureWireView {
  readonly schemaVersion: number;
  readonly rpcFraming: {
    readonly clientToServer: {
      readonly requestUnary: RpcRequestFrame<WirePublicOrchestrationV2Command, WireWsRpcTag>;
      readonly requestStream: RpcRequestFrame<
        WireOrchestrationV2SubscribeThreadInput,
        WireWsRpcTag
      >;
      readonly ack: RpcAckFrame;
      readonly interrupt: RpcInterruptFrame;
      readonly ping: RpcPingFrame;
    };
    readonly serverToClient: {
      readonly chunkSingle: RpcChunkFrame<WireOrchestrationV2ThreadEventStreamItem>;
      readonly chunkBatch: readonly [
        RpcChunkFrame<WireOrchestrationV2ThreadEventStreamItem>,
        RpcChunkFrame<WireOrchestrationV2ShellStreamItem>,
      ];
      readonly exitSuccess: RpcExitFrame<WireOrchestrationV2DispatchCommandResult>;
      readonly exitStreamSuccess: RpcExitFrame<unknown>;
      readonly exitFailureFail: RpcExitFrame<unknown>;
      readonly exitFailureDie: RpcExitFrame<unknown>;
      readonly exitFailureInterrupt: RpcExitFrame<unknown>;
      readonly pong: RpcPongFrame;
      readonly defect: RpcDefectFrame;
    };
  };
  readonly shellStream: {
    readonly snapshot: WireOrchestrationV2ShellStreamItem;
    readonly projectUpdated: WireOrchestrationV2ShellStreamItem;
    readonly projectRemoved: WireOrchestrationV2ShellStreamItem;
    readonly threadUpdated: WireOrchestrationV2ShellStreamItem;
    readonly threadRemoved: WireOrchestrationV2ShellStreamItem;
    readonly synchronized: WireOrchestrationV2ShellStreamItem;
    readonly synchronizedThrough: WireOrchestrationV2ShellStreamItem;
    readonly snapshotRequired: WireOrchestrationV2ShellStreamItem;
  };
  readonly shellHttp: {
    readonly snapshot: WireOrchestrationV2ShellHttpSnapshot;
    readonly resumable: WireOrchestrationV2ShellResumable;
  };
  readonly threadStream: {
    readonly snapshotFull: WireOrchestrationV2ThreadSnapshotStreamItem;
    readonly snapshotBounded: WireOrchestrationV2ThreadSnapshotStreamItem;
    readonly snapshotBoundedWithIdTable: WireOrchestrationV2CompactedThreadSnapshotStreamItem;
    readonly synchronized: Extract<
      WireOrchestrationV2ThreadStreamItem,
      { readonly kind: "synchronized" }
    >;
    readonly runLedger: Extract<
      WireOrchestrationV2ThreadStreamItem,
      { readonly kind: "run-ledger" }
    >;
    readonly events: ReadonlyArray<WireOrchestrationV2ThreadEventStreamItem>;
    readonly forwardCompatibility: {
      readonly unknownEvent: WireOrchestrationV2RawUnknownEventStreamItem;
      readonly unknownTurnItemEvent: WireOrchestrationV2RawUnknownEventStreamItem;
      readonly snapshotWithUnknownTurnItem: WireOrchestrationV2RawThreadSnapshotStreamItem;
    };
  };
  readonly threadHistoryPages: {
    readonly standardPage: WireOrchestrationV2ThreadHistoryPage;
    readonly standardPageWithIdTable: WireOrchestrationV2CompactedThreadHistoryPage;
    readonly workAnchorPage: WireOrchestrationV2ThreadHistoryPage;
  };
  readonly serverConfigStream: {
    readonly snapshot: Extract<WireServerConfigStreamEvent, { readonly type: "snapshot" }>;
    readonly providerStatusDeltas: Extract<
      WireServerConfigStreamEvent,
      { readonly type: "providerStatusDeltas" }
    >;
    readonly settingsUpdated: Extract<
      WireServerConfigStreamEvent,
      { readonly type: "settingsUpdated" }
    >;
  };
  readonly auxiliary: {
    readonly subagentTelemetry: Extract<
      WireOrchestrationV2SubagentTelemetryFrame,
      { readonly type: "snapshot" }
    >;
    readonly subagentPage: WireOrchestrationV2GetThreadSubagentsResult;
    readonly voiceState: WireCockpitUiVoiceStateCommand;
    readonly voiceStatus: WireVoiceStatusResult;
    readonly voiceCaptureEvent: WireVoiceCaptureSessionEvent;
    readonly insertDictation: WireCockpitUiInsertDictationCommand;
    readonly insertDraft: WireCockpitUiInsertDraftCommand;
    readonly commandOutputFrames: ReadonlyArray<WireCommandOutputFrame>;
    readonly worktreeSetupEvents: ReadonlyArray<WireWorktreeSetupEvent>;
    readonly nativeChildWork: WireOrchestrationV2GetNativeChildWorkResult;
    readonly turnItemResult: WireOrchestrationV2GetTurnItemResult;
    readonly searchThreadsResult: WireOrchestrationV2SearchThreadsResult;
    readonly pullRequestSummary: WirePullRequestSummary;
    readonly pullRequestChecks: WirePullRequestChecks;
    readonly attachmentUploadUrl: WireAttachmentCreateUploadUrlResult;
    readonly assetCreateUrl: WireAssetCreateUrlResult;
  };
}

// TypeScript widens literals in an imported JSON module and gives array elements each other's
// missing keys as `undefined`. The decoding tests in cockpitWireFixtures.test.ts check literals.
type JsonModuleOf<T> = unknown extends T
  ? unknown
  : T extends string
    ? string
    : T extends number
      ? number
      : T extends boolean
        ? boolean
        : T extends ReadonlyArray<infer Element>
          ? ReadonlyArray<JsonModuleOf<Element>>
          : T extends object
            ? { readonly [K in keyof T]: JsonModuleOf<T[K]> }
            : T;

type _CheckGoldenSections = AssertTrue<
  IsExact<keyof GoldenFixtureWireView, keyof typeof goldenFixture>
>;
type _CheckGoldenSectionKeys = AssertExtends<
  {
    readonly [Section in keyof GoldenFixtureWireView]: IsExact<
      keyof GoldenFixtureWireView[Section],
      keyof (typeof goldenFixture)[Section]
    >;
  },
  Readonly<Record<keyof GoldenFixtureWireView, true>>
>;

const { voiceStatus: goldenVoiceStatus, ...auxiliaryWithoutVoiceStatus } = goldenFixture.auxiliary;
const mismatchedGoldenFixtures: ReadonlyArray<JsonModuleOf<GoldenFixtureWireView>> = [
  // @ts-expect-error -- A missing golden payload must not type-check.
  { ...goldenFixture, auxiliary: auxiliaryWithoutVoiceStatus },
  {
    ...goldenFixture,
    auxiliary: {
      ...goldenFixture.auxiliary,
      // @ts-expect-error -- A golden payload that drifted from its wire type must not type-check.
      voiceStatus: { ...goldenVoiceStatus, devices: "Microphone" },
    },
  },
];

describe("cockpitWireTypes zero-Effect and golden fixture parity", () => {
  it.each([
    ["cockpitWireTypes.ts", cockpitWireTypesSource],
    ["cockpitWireTypes.gen.ts", cockpitWireTypesGeneratedSource],
  ])(
    "%s has zero imports, zero runtime code, zero any, and zero references to effect",
    (_, source) => {
      expect(source.length).toBeGreaterThan(1_000);
      expect(source).not.toMatch(/^\s*import\b/m);
      expect(source).not.toMatch(/\bimport\s*\(|\brequire\s*\(/);
      expect(source).not.toMatch(/effect/i);
      expect(source).not.toMatch(
        /^\s*export\s+(?:declare\s+)?(?:const|let|var|function|class|enum|namespace|default)\b/m,
      );
      expect(source).not.toMatch(/^\s*(?:const|let|var|function|class|enum)\b/m);
      expect(source).not.toMatch(/[:<|&,(=]\s*any\b|\bas\s+any\b|\bany\[\]/);
    },
  );

  it("decodes canonical settings patches and keeps nonempty policy arrays nonempty", () => {
    const patch = decodeClientServerSettingsPatch(projectOverridesPatch);
    expect(patch.projectSettingsOverrides).toMatchObject({
      project: { worktreeSubmodules: "top-level", settingFromNewerServer: { enabled: true } },
      removed: null,
    });
    expect(invalidPatches).toHaveLength(5);
    expect(nonEmptyWireFixture.ids).toHaveLength(1);
    expect(emptyWireFixtures).toHaveLength(2);
  });

  it("re-exports only the generated types, and the generated file re-exports nothing", () => {
    expect(
      [...cockpitWireTypesSource.matchAll(/\bfrom\s+"([^"]+)"/g)].map((match) => match[0]),
    ).toEqual(['from "./cockpitWireTypes.gen.ts"']);
    expect(cockpitWireTypesSource).toMatch(
      /^export type \* from "\.\/cockpitWireTypes\.gen\.ts";$/m,
    );
    expect(cockpitWireTypesGeneratedSource).not.toMatch(/\bfrom\s+["']/);
    expect(cockpitWireTypesGeneratedSource).toMatch(
      /^\/\/ Generated by scripts\/generate-cockpit-wire-types\.ts/,
    );
  });

  it("decodes the voice status and capture fixtures", () => {
    const status = {
      ...goldenFixture.auxiliary.voiceStatus,
      issues: [],
    } satisfies WireVoiceStatusResult;
    const completed = {
      ...goldenFixture.auxiliary.voiceCaptureEvent,
      type: "completed",
    } satisfies WireVoiceCaptureSessionEvent;
    const state = {
      ...goldenFixture.auxiliary.voiceState,
      type: "voiceStateChanged",
      source: "voice_control",
      phase: "cleaning",
    } satisfies WireCockpitUiVoiceStateCommand;
    expect(decodeVoiceState(state)).toEqual(goldenFixture.auxiliary.voiceState);
    expect(decodeVoiceStatusResult(status)).toEqual(goldenFixture.auxiliary.voiceStatus);
    expect(decodeVoiceCaptureSessionEvent(completed)).toEqual(
      goldenFixture.auxiliary.voiceCaptureEvent,
    );
  });

  it("matches the mounted WS RPC tags and all 27 public orchestration commands", () => {
    const mountedTags = [...WsRpcGroup.requests.keys()].toSorted();
    const constantTags = [
      ...Object.values(WS_METHODS),
      ...Object.values(ORCHESTRATION_V2_WS_METHODS),
    ].toSorted();

    expect(mountedTags).toEqual(constantTags);

    expect(PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES).toHaveLength(27);
    expect(PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES).toContain("thread.delegatedTask.resume");
    expect(PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES).toContain("thread.active.reorder");
    expect(PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES).toContain("wave.stop");
    for (const forbidden of [
      "thread.archive",
      "thread.unarchive",
      "prepared-run.fail",
      "thread.guest-share.close",
      "thread.guest-message.dismiss",
    ]) {
      expect(PUBLIC_ORCHESTRATION_V2_COMMAND_TYPES).not.toContain(forbidden);
    }

    const _checks: _AllCompileTimeChecks | undefined = undefined;
    expect(_checks).toBeUndefined();
  });

  it("validates every orchestrationV2.golden.json section against cockpitWireTypes", () => {
    const imported: JsonModuleOf<GoldenFixtureWireView> = goldenFixture;
    const fixture = imported as GoldenFixtureWireView;
    expect(mismatchedGoldenFixtures).toHaveLength(2);

    // 1. RPC framing
    expect(fixture.rpcFraming.clientToServer.requestUnary._tag).toBe("Request");
    expect(fixture.rpcFraming.clientToServer.requestUnary.tag).toBe(
      "orchestration.dispatchCommand",
    );
    expect(fixture.rpcFraming.clientToServer.requestUnary.payload.type).toBe(
      "thread.active.reorder",
    );
    expect(fixture.rpcFraming.clientToServer.requestStream.tag).toBe(
      "orchestration.subscribeThread",
    );
    expect(fixture.rpcFraming.clientToServer.ack._tag).toBe("Ack");
    expect(fixture.rpcFraming.clientToServer.interrupt._tag).toBe("Interrupt");
    expect(fixture.rpcFraming.clientToServer.ping._tag).toBe("Ping");
    expect(fixture.rpcFraming.serverToClient.chunkSingle._tag).toBe("Chunk");
    expect(fixture.rpcFraming.serverToClient.chunkBatch).toHaveLength(2);
    expect(fixture.rpcFraming.serverToClient.exitSuccess.exit._tag).toBe("Success");
    expect(fixture.rpcFraming.serverToClient.exitFailureFail.exit._tag).toBe("Failure");
    expect(fixture.rpcFraming.serverToClient.exitFailureDie.exit._tag).toBe("Failure");
    expect(fixture.rpcFraming.serverToClient.exitFailureInterrupt.exit._tag).toBe("Failure");
    expect(fixture.rpcFraming.serverToClient.pong._tag).toBe("Pong");
    expect(fixture.rpcFraming.serverToClient.defect._tag).toBe("Defect");

    // 2. Shell stream + HTTP snapshot (including Stage 1d subagent/operator counters)
    expect(fixture.shellStream.snapshot.kind).toBe("snapshot");
    expect(fixture.shellStream.projectUpdated.kind).toBe("project.updated");
    expect(fixture.shellStream.projectRemoved.kind).toBe("project.removed");
    expect(fixture.shellStream.threadUpdated.kind).toBe("thread.updated");
    expect(fixture.shellStream.threadRemoved.kind).toBe("thread.removed");
    expect(fixture.shellStream.synchronized.kind).toBe("synchronized");
    expect(fixture.shellStream.synchronizedThrough).toEqual({
      kind: "synchronized",
      throughSequence: 55,
    });
    expect(fixture.shellStream.snapshotRequired.kind).toBe("snapshot-required");
    expect(fixture.shellHttp.snapshot.threads[0]?.activeSubagentCount).toBe(1);
    expect(fixture.shellHttp.snapshot.threads[0]?.pendingOperatorActionCount).toBe(2);
    expect(fixture.shellHttp.snapshot.threads[0]?.pendingOperatorActions?.[0]?.kind).toBe(
      "paused_task",
    );
    expect(fixture.shellHttp.snapshot.projects[0]?.fileDefaultInteractionMode).toBe("plan");
    expect(fixture.shellHttp.snapshot.projects[0]?.fileDefaultThreadEnvMode).toBe("worktree");
    expect(fixture.shellHttp.resumable.resumable).toBe(true);

    // 3. Thread stream (full, bounded, compacted ID table, events, forward compatibility)
    expect(fixture.threadStream.snapshotFull.kind).toBe("snapshot");
    expect(fixture.threadStream.snapshotBounded.hasMoreHistory).toBe(true);
    expect(fixture.threadStream.snapshotBoundedWithIdTable.ids.length).toBeGreaterThan(0);
    expect(fixture.threadStream.synchronized.kind).toBe("synchronized");
    expect(
      fixture.threadStream.runLedger.waveRunLedgers["wave:wire-schema-review"]?.pausedCount,
    ).toBe(1);
    expect(fixture.threadStream.events.length).toBeGreaterThanOrEqual(40);
    expect(fixture.threadStream.forwardCompatibility.unknownEvent.event.type).toBe(
      "run.from-a-future-server",
    );
    expect(fixture.threadStream.forwardCompatibility.unknownTurnItemEvent.event.type).toBe(
      "turn-item.updated",
    );
    expect(
      fixture.threadStream.forwardCompatibility.snapshotWithUnknownTurnItem.projection.turnItems
        .length,
    ).toBeGreaterThan(fixture.threadStream.snapshotFull.projection.turnItems.length);

    // 4. Thread history pages (standard, compacted ID table, view=work anchor page)
    expect(fixture.threadHistoryPages.standardPage.hasMoreHistory).toBe(true);
    expect(fixture.threadHistoryPages.standardPageWithIdTable.ids.length).toBeGreaterThan(0);
    expect(fixture.threadHistoryPages.workAnchorPage.items.map((row) => row.item.type)).toEqual([
      "reasoning",
      "command_execution",
      "file_change",
      "dynamic_tool",
    ]);

    // 5. Server config stream
    expect(fixture.serverConfigStream.snapshot.type).toBe("snapshot");
    expect(fixture.serverConfigStream.snapshot.config.providers.length).toBeGreaterThan(0);
    expect(fixture.serverConfigStream.providerStatusDeltas.type).toBe("providerStatusDeltas");
    expect(fixture.serverConfigStream.settingsUpdated.type).toBe("settingsUpdated");

    // 6. Auxiliary payloads
    expect(fixture.auxiliary.voiceState.type).toBe("voiceStateChanged");
    expect(fixture.auxiliary.voiceStatus.devices).toHaveLength(1);
    expect(fixture.auxiliary.voiceCaptureEvent.type).toBe("completed");
    expect(fixture.auxiliary.insertDictation.type).toBe("insertDictation");
    expect(fixture.auxiliary.insertDraft.type).toBe("insertDraft");
    expect(fixture.auxiliary.commandOutputFrames).toHaveLength(2);
    expect(fixture.auxiliary.subagentTelemetry.entries[0]?.lifecycle).toEqual(
      fixture.auxiliary.subagentPage.entries[0]?.lifecycle,
    );
    expect(fixture.auxiliary.worktreeSetupEvents).toHaveLength(2);
    expect(fixture.auxiliary.nativeChildWork.children).toHaveLength(1);
    expect(fixture.auxiliary.turnItemResult.item?.type).toBe("command_execution");
    expect(fixture.auxiliary.searchThreadsResult.matches).toHaveLength(1);
    expect(fixture.auxiliary.pullRequestSummary.number).toBe(108);
    expect(fixture.auxiliary.pullRequestChecks.checks).toHaveLength(2);
    expect(fixture.auxiliary.pullRequestChecks.checks[1]?.synthetic).toBe(true);
    expect(fixture.auxiliary.attachmentUploadUrl.attachmentId).toBe("att-upload-1");
    expect(fixture.auxiliary.assetCreateUrl.fileRevision).toBe("sha256:abc123");
  });

  it("matches Stage 1d subagent telemetry, paginated subagents, focus, auth, and secret answer wire shapes", () => {
    const telemetryFrame = {
      type: "snapshot",
      serverTimeMs: 1_780_000_000_000,
      entries: [
        {
          key: "thread-sub-1",
          subagentId: "node-sub-1",
          owningThreadId: "thread-root-1",
          parentThreadId: "thread-root-1",
          childThreadId: "thread-sub-1",
          origin: "app_owned",
          waveId: "run-1:wave-1",
          role: "auditor",
          title: "Verify wire types",
          providerDriver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          model: "claude-opus-5-5",
          effort: "high",
          nativeSessionId: null,
          cwd: "/workspace/hobotnica",
          projectName: "hobotnica",
          phase: "tool_running",
          activeToolName: "file_change",
          currentActivityLabel: "Editing cockpitWireTypes.ts",
          latestSnippet: "Synced 35 WS RPCs",
          workingSet: [
            {
              path: "/workspace/hobotnica/packages/contracts/src/cockpitWireTypes.ts",
              op: "edit",
              at: 1_780_000_000_000,
              source: "push",
            },
          ],
          toolCallCount: 24,
          planProgress: {
            completed: 1,
            total: 4,
            currentStep: "Write tests",
            steps: [
              { text: "Read contracts", status: "completed" },
              { text: "Write tests", status: "running" },
              { text: "Skip legacy check", status: "skipped" },
              { text: "Old lint gate", status: "failed" },
            ],
          },
          tokenUsage: { inputTokens: 1000, outputTokens: 250, totalTokens: 1250 },
          pendingActions: [
            {
              kind: "approval",
              targetThreadId: "thread-sub-1",
              requestId: "req-1",
              audience: "operator",
              summary: "Run verification suite",
              awaitingSinceMs: 1_780_000_000_000,
            },
          ],
          failureSummary: null,
          failureClass: null,
          startedAtMs: 1_780_000_000_000,
          updatedAtMs: 1_780_000_000_000,
          completedAtMs: null,
        },
      ],
    } satisfies WireOrchestrationV2SubagentTelemetryFrame;
    expect(decodeTelemetryFrame(telemetryFrame)).toEqual(telemetryFrame);

    const subagentsPage = {
      entries: [
        {
          key: "thread-sub-1",
          subagentId: "node-sub-1",
          threadId: "thread-root-1",
          runId: "run-1",
          origin: "app_owned",
          driver: "claudeAgent",
          providerInstanceId: "claudeAgent",
          childThreadId: "thread-sub-1",
          waveId: "run-1:wave-1",
          role: "auditor",
          title: "Verify wire types",
          model: "claude-opus-5-5",
          effort: "high",
          status: "running",
          phase: "tool_running",
          promptPreview: "Verify every wire type",
          resultPreview: null,
          activeToolName: "file_change",
          currentActivityLabel: "Editing cockpitWireTypes.ts",
          latestSnippet: "Synced 35 WS RPCs",
          toolCallCount: 24,
          failureSummary: null,
          failureClass: null,
          planProgress: {
            completed: 1,
            total: 4,
            currentStep: "Write tests",
            steps: [{ text: "Write tests", status: "running" }],
          },
          tokenUsage: { inputTokens: 1000, outputTokens: 250, totalTokens: 1250 },
          pendingActionCount: 1,
          startedAtMs: 1_780_000_000_000,
          updatedAtMs: 1_780_000_000_000,
          completedAtMs: null,
        },
      ],
      nextCursor: null,
    } satisfies WireOrchestrationV2GetThreadSubagentsResult;
    expect(decodeThreadSubagentsResult(subagentsPage)).toEqual(subagentsPage);

    const truncatedFrame = {
      kind: "replace",
      text: "tail output\n",
      truncated: true,
      droppedLines: 42,
      running: true,
    } satisfies WireCommandOutputFrame;
    expect(decodeCommandOutputFrame(truncatedFrame)).toEqual(truncatedFrame);

    const uiCommand = {
      type: "focus",
      threadId: "thread-root-1",
      subagentId: "node-sub-1",
      childThreadId: "thread-sub-1",
      issuedAtMs: 1_780_000_000_000,
    } satisfies WireCockpitUiFocusCommand;
    expect(decodeCockpitUiCommand(uiCommand)).toEqual(uiCommand);
    const insertDraft = {
      ...goldenFixture.auxiliary.insertDraft,
      type: "insertDraft",
      source: "githobotnica",
      kind: "pr_comment",
    } satisfies WireCockpitUiCommandEvent;
    expect(decodeCockpitUiCommand(insertDraft)).toEqual(insertDraft);
    const insertDictation = {
      ...goldenFixture.auxiliary.insertDictation,
      type: "insertDictation",
      source: "external_dictation",
      mode: "append",
    } satisfies WireCockpitUiCommandEvent;
    expect(decodeCockpitUiCommand(insertDictation)).toEqual(
      goldenFixture.auxiliary.insertDictation,
    );

    const focusResult = { ok: true, status: "focused" } satisfies WireClaudeVilleFocusResult;
    expect(decodeClaudeVilleFocusResult(focusResult)).toEqual(focusResult);

    const secretAnswers: ReadonlyArray<WireSecretRequestAnswerInput> = [
      { threadId: "t1", turnItemId: "i1", answer: { type: "save", secret: "sk-123" } },
      {
        threadId: "t1",
        turnItemId: "i1",
        answer: { type: "save", values: { email: "dev@example.com", token: "tok-1" } },
      },
      { threadId: "t1", turnItemId: "i1", answer: { type: "decline" } },
    ];
    for (const answer of secretAnswers) {
      expect(decodeSecretRequestAnswerInput(answer as unknown as Schema.Json)).toEqual(answer);
    }

    const authSession = {
      authenticated: true,
      mode: "local",
      environmentId: "env-local",
    } satisfies WireLocalAuthSessionState;
    expect(decodeLocalAuthSessionState(authSession)).toEqual(authSession);
  });

  it("decodes v1.1 filesystem browse, provider auth, project creation, clone, and repo lookup wire shapes", () => {
    const browseInput = {
      partialPath: "~/code",
      cwd: "/home/dev",
      showHidden: true,
    } satisfies WireFilesystemBrowseInput;
    expect(decodeFilesystemBrowseInput(browseInput)).toEqual(browseInput);

    const browseResult = {
      parentPath: "/home/dev/code",
      entries: [{ name: ".config", fullPath: "/home/dev/code/.config" }],
      truncated: true,
    } satisfies WireFilesystemBrowseResult;
    expect(decodeFilesystemBrowseResult(browseResult)).toEqual(browseResult);

    const createNewInput = {
      name: "My App",
      parentPath: "/home/dev/projects",
    } satisfies WireProjectCreateNewInput;
    expect(decodeProjectCreateNewInput(createNewInput)).toEqual(createNewInput);

    const createNewResult = {
      projectId: "proj-1",
      workspaceRoot: "/home/dev/projects/my-app",
      commitError: "Git has no name or email on this machine.",
    } satisfies WireProjectCreateNewResult;
    expect(decodeProjectCreateNewResult(createNewResult)).toEqual(createNewResult);

    const repoLookupInput = {
      provider: "github",
      repository: "pingdotgg/t3code",
      cwd: "/home/dev/code",
    } satisfies WireSourceControlRepositoryLookupInput;
    expect(decodeSourceControlRepositoryLookupInput(repoLookupInput)).toEqual(repoLookupInput);

    const repoInfo = {
      provider: "github",
      nameWithOwner: "pingdotgg/t3code",
      url: "https://github.com/pingdotgg/t3code",
      sshUrl: "git@github.com:pingdotgg/t3code.git",
    } satisfies WireSourceControlRepositoryInfo;
    expect(decodeSourceControlRepositoryInfo(repoInfo)).toEqual(repoInfo);

    const cloneStartInput = {
      projectId: "proj-clone-1",
      title: "t3code",
      createdAt: "2026-11-27T22:00:00.000Z",
      provider: "github",
      repository: "pingdotgg/t3code",
      destinationPath: "/home/dev/code/t3code",
      protocol: "https",
    } satisfies WireProjectCloneStartInput;
    expect(decodeProjectCloneStartInput(cloneStartInput)).toEqual(cloneStartInput);

    const cloneStartResult = {
      projectId: "proj-clone-1",
      cwd: "/home/dev/code/t3code",
      remoteUrl: "https://github.com/pingdotgg/t3code.git",
      repository: repoInfo,
    } satisfies WireProjectCloneStartResult;
    expect(decodeProjectCloneStartResult(cloneStartResult)).toEqual(cloneStartResult);

    const cloneCancelInput = {
      projectId: "proj-clone-1",
    } satisfies WireProjectCloneActionInput;
    expect(decodeProjectCloneActionInput(cloneCancelInput)).toEqual(cloneCancelInput);

    const cloneCancelResult = { applied: true } satisfies WireProjectCloneActionResult;
    expect(decodeProjectCloneActionResult(cloneCancelResult)).toEqual(cloneCancelResult);

    const cloneSubInput = {} satisfies WireProjectCloneSubscribeInput;
    expect(decodeProjectCloneSubscribeInput(cloneSubInput)).toEqual(cloneSubInput);

    const cloneListEvent = [
      {
        projectId: "proj-clone-1",
        remoteUrl: "https://github.com/pingdotgg/t3code.git",
        destinationPath: "/home/dev/code/t3code",
        repository: repoInfo,
        phase: "running",
        stage: "receiving",
        percent: 42,
        detail: "1.2 MiB/s",
        stalled: false,
        error: null,
        startedAt: "2026-11-27T22:00:00.000Z",
        endedAt: null,
        sequence: 3,
      },
    ] satisfies WireProjectCloneListEvent;
    expect(decodeProjectCloneListEvent(cloneListEvent)).toEqual(cloneListEvent);

    const authStartInput = {
      instanceId: "antigravity",
      methodId: "oauth-google",
      returnUrl: "http://127.0.0.1:3873/",
      callbackMode: "server",
    } satisfies WireProviderAuthStartInput;
    expect(decodeProviderAuthStartInput(authStartInput)).toEqual(authStartInput);

    const authRespondInputs: ReadonlyArray<WireProviderAuthRespondInput> = [
      {
        instanceId: "antigravity",
        flowId: "flow-1",
        interactionId: "int-1",
        response: { type: "browser", action: "accept" },
      },
      {
        instanceId: "glm-acp",
        flowId: "flow-2",
        interactionId: "int-2",
        response: { type: "credentials", values: { apiKey: "sk-test" } },
      },
      {
        instanceId: "claudeAgent",
        flowId: "flow-3",
        interactionId: "int-3",
        response: { type: "terminal", data: "\r", binary: false, size: { cols: 80, rows: 24 } },
      },
    ];
    for (const input of authRespondInputs) {
      expect(decodeProviderAuthRespondInput(input as unknown as Schema.Json)).toEqual(input);
    }

    const authCancelInput = {
      instanceId: "antigravity",
      flowId: "flow-1",
    } satisfies WireProviderAuthCancelInput;
    expect(decodeProviderAuthCancelInput(authCancelInput)).toEqual(authCancelInput);

    const authSetupInput = { instanceId: "antigravity" } satisfies WireProviderSetupInput;
    expect(decodeProviderSetupInput(authSetupInput)).toEqual(authSetupInput);

    const authState = {
      instanceId: "antigravity",
      phase: "waiting",
      flowId: "flow-1",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      expiresAt: "2026-11-27T22:10:00.000Z",
      message: "Complete sign-in in your browser.",
      methods: [
        {
          id: "oauth-google",
          accountEmail: "dev@example.com",
          canRemove: true,
          name: "Google Sign-In",
          description: "Authenticate with Google",
          type: "agent",
        },
      ],
      interaction: {
        type: "browser",
        id: "int-1",
        url: "https://accounts.google.com/o/oauth2/v2/auth",
        requiresConsent: true,
        acceptsCallback: true,
      },
      credentialOwner: "hobotnica",
    } satisfies WireProviderAuthState;
    expect(decodeProviderAuthState(authState)).toEqual(authState);
    expect(decodeProviderAuthState({ ...authState, credentialOwner: "t3" })).toEqual(authState);
  });
});
