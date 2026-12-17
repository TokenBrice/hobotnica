import { expect, it } from "@effect/vitest";
import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";
import { makeStubAdapter } from "../../testUtils/layers.ts";
import { OrchestratorV2 } from "../Orchestrator.ts";
import { commands } from "../testkit/OrchestrationBuilders.ts";
import { replayHarnessLayer } from "../testkit/ProviderReplayHarness.ts";

it.effect("keeps the first accepted output across identical and conflicting submissions", () =>
  Effect.gen(function* () {
    const orchestrator = yield* OrchestratorV2;
    const threadId = ThreadId.make("thread:output");
    yield* orchestrator.dispatch(
      commands.threadCreate({
        commandId: CommandId.make("create"),
        threadId,
        projectId: ProjectId.make("project:output"),
        title: "Output",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        initialMessage: {
          messageId: MessageId.make("message:output"),
          text: "Return data",
          attachments: [],
          outputSchema: { type: "object" },
        },
      }),
    );
    const run = (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0]!;
    const submit = (id: string, value: { a: number; b: number[] }) =>
      orchestrator.dispatch({
        type: "run.output.submit",
        commandId: CommandId.make(id),
        threadId,
        runId: run.id,
        value,
      });
    const original = { a: 1, b: [2, 3] };
    const first = yield* submit("first", original);
    const retry = yield* submit("first", { b: [2, 3], a: 1 });
    expect(retry).toMatchObject({ replayed: true, sequence: first.sequence });
    expect(yield* submit("replace", { a: 1, b: [3, 2] }).pipe(Effect.flip)).toMatchObject({
      _tag: "OrchestratorDispatchError",
      reason: "invalid",
    });
    expect(
      (yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs[0]?.output?.value,
    ).toEqual(original);
  }).pipe(Effect.provide(replayHarnessLayer("output", [makeStubAdapter("No provider needed")]))),
);
