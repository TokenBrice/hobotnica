import { afterAll, assert, it } from "@effect/vitest";
import {
  CommandId,
  isTerminalDelegatedTaskStatus,
  MessageId,
  NodeId,
  RunId,
  type OrchestratorMcpWaveStatusResult,
  ThreadId,
} from "@hobotnica/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import { callToolResultBytes, toolResultBytes } from "../mcp/orchestrator/resultFormat.ts";
import * as OrchestratorMcpService from "../mcp/OrchestratorMcpService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS } from "./DelegatedAdmission.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionMaintenance from "./ProjectionMaintenance.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as WaveCoordinator from "./WaveCoordinator.ts";
import { commands, events } from "./testkit/OrchestrationBuilders.ts";
import { truncateUtf8Head } from "./storageCaps.ts";

import {
  lifecycleOracle,
  instanceId,
  modelSelection,
  adapter,
  readOnlyInstanceId,
  readOnlyAdapter,
  admissionInstanceId,
  admissionAdapter,
  nestedInstanceId,
  nestedAdapter,
  swarmCodexInstanceId,
  swarmClaudeInstanceId,
  swarmAntigravityInstanceId,
  swarmCodexAdapter,
  swarmClaudeAdapter,
  swarmAntigravityAdapter,
  layerTest,
  seed,
  request,
  launch,
  finish,
  fullTask,
  COMPACT_SUMMARY_BYTES,
  compactTask,
  pageWave,
  statusReader,
  finishWithOutput,
  childId,
  mcpScope,
  makeMcpLayer,
} from "./WaveCoordinator.testkit.ts";

afterAll(lifecycleOracle.assertLegal);

it.layer(layerTest)("durable wave coordinator: paging and admission", (it) => {
  it.effect("admits 100 seats and refuses an oversized roster", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const parent = yield* seed("wave-capacity");
      const command = request(parent, "capacity", "all_settled", 100);
      const { wave } = yield* orchestrator.dispatch(command);
      assert.equal(wave?.memberCount, 100);
      assert.deepEqual(
        (yield* sink.waves!.members(wave!.waveId)).map(({ status }) => status),
        Array.from({ length: 100 }, () => "scheduled"),
      );
      assert.deepEqual((yield* orchestrator.dispatch(command)).wave, wave);
      const oversized = command.manifest.seats.map((seat) => ({
        ...seat,
        brief: "x".repeat(25_000),
      }));
      const rejected = yield* Effect.exit(
        orchestrator.dispatch({
          ...command,
          commandId: CommandId.make("command:wave-capacity:oversized"),
          clientRequestId: "oversized",
          fingerprint: "oversized",
          manifest: { ...command.manifest, seats: oversized },
        }),
      );
      assert.isTrue(Exit.isFailure(rejected));
    }),
  );

  it.effect("bounds delegate_wave members and counts the omitted rest", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-members-capacity");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const wave = yield* mcp.delegateWave(mcpScope(parent.threadId), {
        clientRequestId: "members",
        maxParallel: 1,
        tasks: Array.from({ length: 100 }, (_, index) => ({
          task: `Seat ${index + 1}`,
          title: "x".repeat(512),
        })),
      });
      assert.equal(wave.memberCount, 100);
      const members = wave.members!;
      assert.equal(members[0]?.status, "scheduled");
      assert.equal(members[0]?.label, "x".repeat(45) + "…");
      assert.deepEqual(
        members.slice(1).map(({ status }) => status),
        Array.from({ length: members.length - 1 }, () => "queued"),
      );
      for (const member of members) {
        assert.isUndefined(member.taskId);
        assert.isUndefined(member.childThreadId);
        assert.isAtMost(Buffer.byteLength(member.label ?? "", "utf8"), 48);
      }
      assert.isAtMost(toolResultBytes(members), 16_000);
      assert.isAbove(wave.membersOmitted ?? 0, 0);
      assert.equal(members.length + (wave.membersOmitted ?? 0), 100);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("omits the label key of an unlabelled delegate_wave member", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-member-unlabelled");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const wave = yield* mcp.delegateWave(mcpScope(parent.threadId), {
        clientRequestId: "unlabelled",
        tasks: [{ task: "Inspect" }],
      });
      assert.deepEqual(wave.members, [{ seatIndex: 0, status: "scheduled" }]);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("replays delegate_wave members with a launched seat's live handles", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-member-launched");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const input = {
        clientRequestId: "launched",
        maxParallel: 1,
        tasks: [{ task: "First", title: "first" }, { task: "Second" }],
      };
      const created = yield* mcp.delegateWave(scope, input);
      const first = childId(yield* launch(parent.threadId, created.waveId, 0));
      const taskId = (yield* orchestrator.getWave(parent.threadId, created.waveId))!.members[0]!
        .task_id!;
      const replayed = yield* mcp.delegateWave(scope, input);
      assert.deepEqual(replayed.members, [
        { seatIndex: 0, label: "first", status: "running", taskId, childThreadId: first },
        { seatIndex: 1, status: "queued" },
      ]);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect.each([
    { error: `Simulated ${"rejection ".repeat(12)}end`, recorded: true },
    { error: " \n\u200b ", recorded: false },
  ])("reports why a rejected final launch has no taskId (recorded: $recorded)", (scenario) =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const sink = yield* EventSink.EventSinkV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const sql = yield* SqlClient.SqlClient;
      const parent = yield* seed("wave-member-rejected");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const input = {
        clientRequestId: "rejected",
        tasks: [{ task: "Inspect", title: "A label past the 48 byte limit of ".repeat(4).trim() }],
      };
      const created = yield* mcp.delegateWave(scope, input);
      const launchId = `effect:${created.waveId}:seat:0`;
      yield* sql`
        UPDATE orchestration_v2_effect_outbox
        SET status = 'succeeded'
        WHERE thread_id = ${parent.threadId} AND effect_id != ${launchId}
      `;
      yield* sql`UPDATE orchestration_v2_effect_outbox SET attempt_count = 4 WHERE effect_id = ${launchId}`;
      yield* sink.commitRejectedCommand({
        commandId: WaveCoordinator.waveSeatCommandId(created.waveId, 0),
        threadId: parent.threadId,
        commandType: "wave.member.launch",
        rejectedAt: yield* DateTime.now,
        error: scenario.error,
      });
      assert.isTrue(yield* worker.runOnce());
      const reason = scenario.recorded ? { launchFailureReason: scenario.error } : {};
      const label = input.tasks[0]!.title;
      const recorded = yield* orchestrator.getWave(parent.threadId, created.waveId);
      assert.equal(recorded!.members[0]!.label, label);
      const replayed = yield* mcp.delegateWave(scope, input);
      assert.deepEqual(replayed.members, [
        { seatIndex: 0, label: truncateUtf8Head(label, 48, "…"), status: "failed", ...reason },
      ]);
      const read = yield* statusReader(orchestrator, parent.threadId);
      for (const detail of [false, true]) {
        const page = yield* read({ waveId: created.waveId, detail });
        if (!("members" in page)) throw new Error("Expected a wave page");
        assert.deepEqual(page.members, [
          {
            seatIndex: 0,
            label: truncateUtf8Head(label, 96, "…"),
            status: "failed",
            ...reason,
            task: null,
          },
        ]);
      }
      const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
      const notice = runs[0]!.delegatedCompletion!.delivery!.waveNotice!.text;
      assert.include(notice, scenario.recorded ? scenario.error : "Seat did not launch.");
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("drops a purged seat from delegate_wave members without counting it omitted", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const parent = yield* seed("wave-member-purged");
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const input = {
        clientRequestId: "purged",
        maxParallel: 1,
        tasks: [
          { task: "First", title: "first" },
          { task: "Second", title: "second" },
        ],
      };
      const created = yield* mcp.delegateWave(scope, input);
      const first = childId(yield* launch(parent.threadId, created.waveId, 0));
      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:wave-member-purged:delete"),
        threadId: first,
      });
      yield* maintenance.purgeDeletedThread(first);
      const replayed = yield* mcp.delegateWave(scope, input);
      assert.deepEqual(
        replayed.members?.map(({ seatIndex }) => seatIndex),
        [1],
      );
      assert.isUndefined(replayed.membersOmitted);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  // The seat cap with large outputs in both read modes, and outputs just over the detail excerpt.
  it.effect.each([
    { seats: 50, outputBytes: 2_000, detail: true },
    { seats: 100, outputBytes: 40_000, detail: true },
    { seats: 100, outputBytes: 40_000, detail: false },
  ])(
    "pages a $seats-seat wave with $outputBytes-byte outputs (detail: $detail), loading only each page",
    ({ seats, outputBytes, detail }) =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
        const parent = yield* seed(`wave-pages-${seats}-${outputBytes}-${detail}`);
        const command = request(parent, `pages-${detail}`, "all_settled", seats);
        // A compact row replaces an accepted value too large to inline with its handle.
        const acceptedValue = { findings: "f".repeat(2_000) };
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          ...(detail
            ? {}
            : {
                manifest: {
                  ...command.manifest,
                  seats: command.manifest.seats.map((seat, index) =>
                    index === 0 ? { ...seat, outputSchema: { type: "object" } } : seat,
                  ),
                },
              }),
        });
        const waveId = wave!.waveId;
        const children: Array<ThreadId> = [];
        const firstRunId: Array<RunId> = [];
        for (let seatIndex = 0; seatIndex < seats - 1; seatIndex++) {
          const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
          children.push(child);
          if (!detail && seatIndex === 0) {
            const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
            firstRunId.push(runs[0]!.id);
            yield* orchestrator.dispatch({
              type: "run.output.submit",
              commandId: CommandId.make(`command:wave-pages-${seats}-${outputBytes}:output`),
              threadId: child,
              runId: runs[0]!.id,
              value: acceptedValue,
            });
          }
          yield* finishWithOutput(child, `seat-${seatIndex}:${"r".repeat(outputBytes)}`);
        }
        const last = childId(yield* launch(parent.threadId, waveId, seats - 1));
        children.push(last);
        const taskIds = (yield* orchestrator.getWave(parent.threadId, waveId))!.members.map(
          ({ task_id }) => task_id!,
        );
        const reads = yield* Ref.make<
          Array<{
            threadId: ThreadId;
            fields: ReadonlyArray<string>;
            filter: ProjectionStore.ProjectionRecordFilter | undefined;
          }>
        >([]);
        const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
          Effect.provide(
            makeMcpLayer(orchestrator, adapter, (threadId, fields, filter) =>
              Ref.update(reads, (all) => [...all, { threadId, fields, filter }]).pipe(
                Effect.andThen(orchestrator.getThreadRecords(threadId, fields, filter)),
              ),
            ),
          ),
        );
        const pageAll = Effect.fn("WaveTest.pageAll")(function* (caller: ThreadId) {
          const pages: Array<OrchestratorMcpWaveStatusResult> = [];
          let cursor: string | undefined;
          do {
            yield* Ref.set(reads, []);
            const page = yield* mcp.taskStatus(mcpScope(caller), {
              waveId,
              detail,
              ...(cursor === undefined ? {} : { cursor }),
            });
            assert.isTrue("members" in page);
            if (!("members" in page)) throw new Error("Expected a wave page");
            assert.isAtMost(callToolResultBytes(page), 30_000);
            assert.isAtLeast(page.members.length, 1);
            assert.isAtMost(page.members.length, detail ? 8 : 100);
            if (!detail && page.nextCursor != null) assert.isAbove(page.members.length, 8);
            // A page reads its own members and, at most, the member that starts the next page.
            const read = [
              ...page.members.map(({ seatIndex }) => seatIndex),
              ...(page.nextCursor == null ? [] : [Number(page.nextCursor.split(".")[0])]),
            ];
            const pageTasks = new Set(read.map((seatIndex) => taskIds[seatIndex]));
            const pageChildren = new Set(read.map((seatIndex) => children[seatIndex]));
            for (const read of yield* Ref.get(reads)) {
              if (read.threadId === parent.threadId && read.fields.includes("subagents")) {
                const ids = read.filter?.subagentIds;
                assert.isDefined(ids);
                for (const id of ids ?? []) assert.isTrue(pageTasks.has(id));
              } else if (read.threadId !== caller && read.threadId !== parent.threadId) {
                assert.isTrue(pageChildren.has(read.threadId), `read ${read.threadId}`);
              }
            }
            pages.push(page);
            cursor = page.nextCursor ?? undefined;
          } while (cursor !== undefined);
          return pages;
        });

        const owned = yield* pageAll(parent.threadId);
        const ownedMembers = owned.flatMap(({ members }) => members);
        assert.deepEqual(
          ownedMembers.map(({ seatIndex }) => seatIndex),
          Array.from({ length: seats }, (_, index) => index),
        );
        assert.deepEqual(owned[0]?.counts, {
          total: seats,
          pending: 1,
          completed: seats - 1,
          failed: 0,
          cancelled: 0,
          interrupted: 0,
          skipped: 0,
        });
        for (const member of ownedMembers.slice(0, seats - 1)) {
          const summary = (detail ? fullTask(member) : compactTask(member))?.summary ?? "";
          assert.isTrue(summary.startsWith(`seat-${member.seatIndex}:`));
          const summaryBytes = Buffer.byteLength(summary, "utf8");
          // 600 and 1,500 are byte caps; a cut lands a few bytes under, before "...".
          assert.isAtMost(summaryBytes, detail ? 1_500 : COMPACT_SUMMARY_BYTES);
          assert.isAbove(summaryBytes, detail ? 1_400 : COMPACT_SUMMARY_BYTES - 8);
          assert.isTrue(member.task?.summaryTruncated);
        }
        if (!detail) {
          const first = compactTask(ownedMembers[0]);
          assert.deepEqual(first?.structuredResult, {
            status: "accepted",
            sourceRunId: firstRunId[0]!,
            valueOmitted: true,
          });
          for (const member of ownedMembers.slice(1, seats - 1)) {
            assert.notProperty(compactTask(member) ?? {}, "structuredResult");
            assert.notProperty(compactTask(member) ?? {}, "telemetry");
            assert.notProperty(compactTask(member) ?? {}, "childNodeId");
          }
          assert.include(owned[0]?.next ?? "", "task_status({ waveId, seatIndex })");
        }
        assert.include(owned[0]?.next, "task_status({ taskId })");
        // The next page keeps the mode of the read that issued the cursor.
        for (const page of owned) {
          if (page.nextCursor === null) continue;
          assert.include(
            page.next ?? "",
            detail
              ? "call task_status({ waveId, cursor: nextCursor, detail: true })."
              : "call task_status({ waveId, cursor: nextCursor }).",
          );
          assert.include(page.next ?? "", "detail: true");
          assert.include(page.next ?? "", "seatIndexes");
        }
        assert.notInclude(owned.at(-1)?.next ?? "", "cursor: nextCursor");
        assert.isNull(owned.at(-1)?.nextCursor);
        const full = yield* mcp.taskStatus(mcpScope(parent.threadId), {
          taskId: taskIds[0]!,
        });
        assert.isAbove(Buffer.byteLength(full.summary ?? "", "utf8"), 1_500);

        const otherCursor = `10.${owned[0]!.nextCursor!.split(".")[1] === "00000000" ? "11111111" : "00000000"}`;
        const lastCursor = `${seats - 1}.${owned[0]!.nextCursor!.split(".")[1]}`;
        const lastPage = yield* mcp.taskStatus(mcpScope(parent.threadId), {
          waveId,
          cursor: lastCursor,
        });
        assert.deepEqual(
          "members" in lastPage && lastPage.members.map(({ seatIndex }) => seatIndex),
          [seats - 1],
        );
        const ownSeat = yield* mcp
          .taskStatus(mcpScope(last), { waveId, cursor: lastCursor })
          .pipe(Effect.flip);
        assert.equal(ownSeat.code, "task_not_found");
        const { wave: other } = yield* orchestrator.dispatch(
          request(parent, "other-pages", "all_settled", 1),
        );
        for (const [selection, message] of [
          [{ waveId, cursor: "not-a-cursor" }, "does not belong"],
          [{ waveId, cursor: otherCursor }, "does not belong"],
          [{ waveId: other!.waveId, cursor: owned[0]!.nextCursor! }, "does not belong"],
          [{ taskId: taskIds[0]!, cursor: owned[0]!.nextCursor! }, "only with waveId"],
          [{ taskIds: [taskIds[0]!], cursor: owned[0]!.nextCursor! }, "does not belong"],
        ] as const) {
          const error = yield* mcp
            .taskStatus(mcpScope(parent.threadId), selection)
            .pipe(Effect.flip);
          assert.equal(error.code, "invalid_request");
          assert.include(error.message, message);
        }

        yield* orchestrator.dispatch({
          type: "thread.delete",
          commandId: CommandId.make(`command:wave-pages-${seats}-${outputBytes}-${detail}:delete`),
          threadId: children[0]!,
        });
        yield* maintenance.purgeDeletedThread(children[0]!);
        const afterDelete = yield* pageAll(parent.threadId);
        assert.deepEqual(
          afterDelete.flatMap(({ members }) => members.map(({ seatIndex }) => seatIndex)),
          Array.from({ length: seats - 1 }, (_, index) => index + 1),
        );
        assert.equal(afterDelete[0]?.counts?.total, seats - 1);
        assert.equal(afterDelete[0]?.counts?.completed, seats - 2);
        assert.isTrue(
          (detail
            ? fullTask(afterDelete[0]?.members[0])
            : compactTask(afterDelete[0]?.members[0])
          )?.summary?.startsWith("seat-1:"),
        );
        // A cursor issued before the deletion still resumes where it pointed.
        const resumed = yield* mcp.taskStatus(mcpScope(parent.threadId), {
          waveId,
          cursor: owned[1]!.nextCursor!,
        });
        assert.deepEqual(
          "members" in resumed && resumed.members[0]?.seatIndex,
          owned[2]?.members[0]?.seatIndex,
        );
        assert.equal("counts" in resumed && resumed.counts?.total, seats - 1);

        yield* finishWithOutput(last, `seat-${seats - 1}:${"r".repeat(outputBytes)}`);
        const { runs } = yield* orchestrator.getThreadRecords(parent.threadId, ["runs"]);
        const cohort = runs.find(({ id }) => id === parent.runId)?.delegatedCompletion;
        const notice = [cohort?.delivery?.waveNotice, ...(cohort?.pendingWaveNotices ?? [])].find(
          (candidate) => candidate?.id === `${waveId}:final`,
        );
        assert.isDefined(notice);
        assert.isTrue(notice?.summaryTruncated);
        assert.isAtMost(Buffer.byteLength(notice?.text ?? "", "utf8"), 16_000);
        const [heading, counts, ...seatLines] = (notice?.text ?? "").split("\n");
        assert.include(
          heading,
          "Page with task_status({ waveId }). Add seatIndexes for up to 8 seats or use task_status({ waveId, seatIndex }) for one full result.",
        );
        assert.deepEqual(JSON.parse(counts!), {
          waveId,
          counts: { total: seats, completed: seats },
        });
        assert.deepEqual(
          seatLines.map((line) => JSON.parse(line)),
          Array.from({ length: seats }, (_, seatIndex) => ({
            seatIndex,
            label: `Reviewer ${seatIndex + 1}`,
            status: "completed",
          })),
        );
      }),
  );

  it.effect("keeps a member with an oversized result or label inside its page budget", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-page-oversized");
      const command = request(parent, "oversized-member", "all_settled", 12);
      const { wave } = yield* orchestrator.dispatch({
        ...command,
        manifest: {
          ...command.manifest,
          seats: command.manifest.seats.map((seat, index) => ({
            ...seat,
            ...(index === 1 ? { label: "界".repeat(20_000) } : {}),
            outputSchema: { type: "object" },
          })),
        },
      });
      const waveId = wave!.waveId;
      const verdict = {
        verdict: "changes",
        blockersCount: 1,
        majorsCount: 2,
        minorsCount: 3,
      } as const;
      const structured = { ...verdict, findings: "f".repeat(12_000) };
      const escaped = '"'.repeat(2_400);
      const runIds: Array<RunId> = [];
      for (let seatIndex = 0; seatIndex < 12; seatIndex++) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        const { runs } = yield* orchestrator.getThreadRecords(child, ["runs"]);
        runIds.push(runs[0]!.id);
        yield* orchestrator.dispatch({
          type: "run.output.submit",
          commandId: CommandId.make(`command:wave-page-oversized:${seatIndex}`),
          threadId: child,
          runId: runs[0]!.id,
          value: seatIndex === 0 ? structured : { findings: "none" },
        });
        yield* finishWithOutput(
          child,
          seatIndex === 4
            ? escaped
            : seatIndex === 3
              ? "🙂".repeat(5_000)
              : `seat-${seatIndex}:${"s".repeat(29_000)}`,
        );
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const scope = mcpScope(parent.threadId);
      const members = yield* pageWave(mcp, scope, waveId);
      assert.deepEqual(
        members.map(({ seatIndex }) => seatIndex),
        Array.from({ length: 12 }, (_, index) => index),
      );
      const [first, second, third, emoji] = members;
      const handle = {
        status: "accepted",
        sourceRunId: runIds[0]!,
        valueOmitted: true,
        verdict,
      } as const;
      assert.deepEqual(fullTask(first)?.structuredResult, handle);
      const readStatus = yield* statusReader(orchestrator, parent.threadId);
      const detailed = yield* readStatus({ waveId, detail: true });
      if (!("members" in detailed)) throw new Error("Expected a wave page");
      assert.deepEqual(fullTask(detailed.members[0])?.structuredResult, handle);
      const selected = yield* readStatus({ waveId, seatIndexes: [11, 0, 4] });
      if (!("members" in selected)) throw new Error("Expected selected seats");
      assert.deepEqual(
        selected.members.map(({ seatIndex }) => seatIndex),
        [11, 0, 4],
      );
      assert.equal(selected.counts?.total, 12);
      assert.deepEqual(compactTask(selected.members[1])?.structuredResult, handle);

      const escapedId = members[4]!.task!.taskId;
      const taskIds = [escapedId, escapedId, first!.task!.taskId];
      const before = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
      const returned: NodeId[] = [];
      let cursor: string | undefined;
      do {
        const page = yield* readStatus({ taskIds, detail: true, ...(cursor ? { cursor } : {}) });
        if (!("tasks" in page)) throw new Error("Expected a batch page");
        assert.lengthOf(page.tasks, 1);
        if (returned.length === 0) {
          assert.isDefined(page.nextCursor);
          const mismatched = yield* mcp
            .taskStatus(scope, {
              taskIds: taskIds.toReversed(),
              detail: true,
              cursor: page.nextCursor!,
            })
            .pipe(Effect.flip);
          assert.equal(mismatched.code, "invalid_request");
        }
        const row = page.tasks[0]!;
        assert.property(row, "childRunId");
        if (row.taskId === escapedId) assert.equal(row.summary, escaped);
        else assert.deepEqual(row.structuredResult, handle);
        returned.push(row.taskId);
        assert.isAtMost(returned.length, taskIds.length);
        cursor = page.nextCursor ?? undefined;
        if (cursor !== undefined) assert.include(page.next, "cursor: nextCursor");
      } while (cursor !== undefined);
      assert.deepEqual(returned, taskIds);
      assert.deepEqual(
        yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]),
        before,
      );
      assert.isTrue(first?.task?.summaryTruncated);
      assert.isTrue(fullTask(first)?.summary?.startsWith("seat-0:"));
      assert.isAtMost(Buffer.byteLength(second?.label ?? "", "utf8"), 96);
      assert.isTrue(second?.task?.summaryTruncated);
      assert.deepInclude(fullTask(third)?.structuredResult, {
        status: "accepted",
        value: { findings: "none" },
      });
      const excerpt = fullTask(emoji)?.summary ?? "";
      assert.isTrue(excerpt.isWellFormed());
      assert.isTrue(excerpt.endsWith("🙂..."));
      assert.isAtMost(Buffer.byteLength(excerpt, "utf8"), 1_500);
      const full = yield* mcp.taskStatus(scope, { taskId: first!.task!.taskId });
      assert.deepInclude(full.structuredResult, { status: "accepted", value: structured });

      // Compact rows: a large accepted value becomes a handle and a small one stays inline.
      const compactMembers: Array<OrchestratorMcpWaveStatusResult["members"][number]> = [];
      for (let cursor: string | undefined; ;) {
        const page = yield* mcp.taskStatus(scope, {
          waveId,
          ...(cursor === undefined ? {} : { cursor }),
        });
        if (!("members" in page)) throw new Error("Expected a wave page");
        assert.isAtMost(callToolResultBytes(page), 30_000);
        compactMembers.push(...page.members);
        cursor = page.nextCursor ?? undefined;
        if (cursor === undefined) break;
      }
      const compactRows = compactMembers.map(compactTask);
      assert.deepEqual(
        compactRows.map((row) => row?.status),
        Array(12).fill("completed"),
      );
      assert.deepEqual(compactRows[0]?.structuredResult, handle);
      assert.isTrue(compactRows[0]?.summaryTruncated);
      assert.deepEqual(compactRows[2]?.structuredResult, {
        status: "accepted",
        sourceRunId: runIds[2]!,
        value: { findings: "none" },
      });
      assert.isAtMost(Buffer.byteLength(compactMembers[1]?.label ?? "", "utf8"), 96);
      assert.isTrue(compactRows[1]?.summaryTruncated);
      assert.isTrue(compactRows[3]?.summary?.endsWith("🙂..."));
      assert.isAtMost(
        Buffer.byteLength(compactRows[3]?.summary ?? "", "utf8"),
        COMPACT_SUMMARY_BYTES,
      );
      for (const row of compactRows) {
        assert.notProperty(row ?? {}, "telemetry");
        assert.notProperty(row ?? {}, "latestTerminalSummary");
      }
    }),
  );

  it.effect("keeps every member's task handle when a long request ID fills the page", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-page-long-ids");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "界".repeat(256), "all_settled", 3),
      );
      const waveId = wave!.waveId;
      for (let seatIndex = 0; seatIndex < 3; seatIndex++) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        yield* finishWithOutput(child, `seat-${seatIndex}:${"界".repeat(10_000)}`);
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const taskIds = (yield* orchestrator.getWave(parent.threadId, waveId))!.members.map(
        ({ task_id }) => task_id!,
      );
      assert.isAbove(Buffer.byteLength(taskIds[0]!, "utf8"), 2_000);
      const members = yield* pageWave(mcp, mcpScope(parent.threadId), waveId);
      assert.deepEqual(
        members.map(({ task }) => task?.taskId),
        taskIds,
      );
      assert.isTrue(members.every(({ task }) => task?.summaryTruncated === true));

      const readStatus = yield* statusReader(orchestrator, parent.threadId);
      for (const seatIndexes of [undefined, [2, 0]]) {
        let cursor: string | undefined;
        const seen: number[] = [];
        do {
          const page = yield* readStatus({
            waveId,
            ...(seatIndexes ? { seatIndexes } : {}),
            ...(cursor ? { cursor } : {}),
          });
          if (!("members" in page)) throw new Error("Expected a wave page");
          seen.push(...page.members.map((member) => member.seatIndex));
          assert.isAtMost(seen.length, 3);
          cursor = page.nextCursor ?? undefined;
          if (cursor && seatIndexes) assert.include(page.next, "seatIndexes");
        } while (cursor !== undefined);
        assert.deepEqual(seen, seatIndexes ?? [0, 1, 2]);
      }
    }),
  );

  it.effect("ends with an empty page when every seat left behind a cursor is purged", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const maintenance = yield* ProjectionMaintenance.ProjectionMaintenanceV2;
      const parent = yield* seed("wave-page-purged-tail");
      const { wave } = yield* orchestrator.dispatch(
        request(parent, "purged-tail", "all_settled", 9),
      );
      const waveId = wave!.waveId;
      const children: Array<ThreadId> = [];
      for (let seatIndex = 0; seatIndex < 9; seatIndex++) {
        children.push(childId(yield* launch(parent.threadId, waveId, seatIndex)));
        yield* finishWithOutput(children[seatIndex]!, `seat-${seatIndex}`);
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const first = yield* mcp.taskStatus(mcpScope(parent.threadId), { waveId, detail: true });
      assert.isTrue("members" in first && first.members.length === 8);
      const cursor = "nextCursor" in first ? first.nextCursor : null;
      assert.isString(cursor);

      yield* orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:wave-page-purged-tail:delete"),
        threadId: children[8]!,
      });
      yield* maintenance.purgeDeletedThread(children[8]!);
      const tail = yield* mcp.taskStatus(mcpScope(parent.threadId), {
        waveId,
        cursor: cursor!,
      });
      assert.deepInclude(tail, { members: [], nextCursor: null });
      assert.isFalse("next" in tail);
      assert.deepEqual("counts" in tail ? tail.counts : undefined, {
        total: 8,
        pending: 0,
        completed: 8,
        failed: 0,
        cancelled: 0,
        interrupted: 0,
        skipped: 0,
      });
    }),
  );

  it.effect("stays within the page cap when nested request IDs outgrow a task handle", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parent = yield* seed("wave-page-nested-ids");
      let nested = "界".repeat(256);
      for (let depth = 0; depth < 4; depth++) nested = encodeURIComponent(nested);
      const { wave } = yield* orchestrator.dispatch(request(parent, nested, "all_settled", 2));
      const waveId = wave!.waveId;
      for (let seatIndex = 0; seatIndex < 2; seatIndex++) {
        const child = childId(yield* launch(parent.threadId, waveId, seatIndex));
        yield* finishWithOutput(child, `seat-${seatIndex}`);
      }
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService.pipe(
        Effect.provide(makeMcpLayer(orchestrator)),
      );
      const [taskId] = (yield* orchestrator.getWave(parent.threadId, waveId))!.members.map(
        ({ task_id }) => task_id!,
      );
      const handle = { taskId, status: "completed", summaryTruncated: true };
      assert.isAbove(callToolResultBytes({ waveId, members: [{ task: handle }] }), 30_000);
      const members = yield* pageWave(mcp, mcpScope(parent.threadId), waveId);
      assert.deepEqual(
        members.map(({ seatIndex, status, task }) => [seatIndex, status, task]),
        [
          [0, "completed", null],
          [1, "completed", null],
        ],
      );
      const first = yield* mcp.taskStatus(mcpScope(parent.threadId), { waveId });
      assert.include("next" in first ? first.next : "", "seatIndex 0 has a task ID too long");

      const oversized = yield* orchestrator.dispatch(
        request(parent, nested.repeat(3), "all_settled", 1),
      );
      const invalid = yield* mcp
        .taskStatus(mcpScope(parent.threadId), {
          waveId: oversized.wave!.waveId,
          seatIndexes: [0],
        })
        .pipe(Effect.flip);
      assert.equal(invalid.code, "invalid_request");
    }),
  );

  it.effect(
    "returns at once when a delegate waits on a same-instance child queued behind its own slot",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [nestedInstanceId]: { driver: nestedAdapter.driver, enabled: true },
          },
        });
        const parent = yield* seed("nested-wait");
        const command = request(parent, "nested-wait", "all_settled", 5);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: command.manifest.seats.map((seat) => ({
              ...seat,
              modelSelection: { instanceId: nestedInstanceId, model: "gpt-5.4" },
            })),
          },
        });
        const children: Array<ThreadId> = [];
        for (let seatIndex = 0; seatIndex < 5; seatIndex++) {
          children.push(childId(yield* launch(parent.threadId, wave!.waveId, seatIndex)));
        }
        while (Option.isSome(yield* outbox.claimNext({ workerId: "nested-wait" }))) {
          // Admit what the instance allows, as the effect worker would.
        }
        const scope = {
          ...mcpScope(children[0]!),
          thread: { ...mcpScope(children[0]!).thread, providerInstanceId: nestedInstanceId },
        };
        // Waiting here would hold the delegate's slot while its child waits for one.
        const result = yield* Effect.gen(function* () {
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* mcp.delegateTask(scope, {
            task: "Check the nested edge case",
            mode: "wait",
            target: { providerInstanceId: nestedInstanceId },
          });
        }).pipe(Effect.provide(makeMcpLayer(orchestrator, nestedAdapter)));
        assert.isFalse(isTerminalDelegatedTaskStatus(result.status));
        const nested = yield* orchestrator.getThreadRecords(result.childThreadId!, ["runs"]);
        assert.isTrue(yield* outbox.awaitsDelegatedAdmission(nested.runs[0]!.id));
      }),
  );

  it.effect(
    "binds read-only access only where the target opts in and clears it when a person replies",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [readOnlyInstanceId]: { driver: readOnlyAdapter.driver, enabled: true },
          },
        });
        const parent = yield* seed("read-only");
        const command = request(parent, "read-only", "all_settled", 2);
        const [writable, readable] = command.manifest.seats;
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: [
              { ...writable!, workspaceAccess: "read_only" as const },
              {
                ...readable!,
                workspaceAccess: "read_only" as const,
                modelSelection: { instanceId: readOnlyInstanceId, model: "gpt-5.4" },
              },
            ],
          },
        });
        const codexChild = childId(yield* launch(parent.threadId, wave!.waveId, 0));
        const pooledChild = childId(yield* launch(parent.threadId, wave!.waveId, 1));
        const codex = (yield* orchestrator.getThreadRecords(codexChild, [])).thread;
        const pooled = (yield* orchestrator.getThreadRecords(pooledChild, [])).thread;
        // A driver that has not opted in, such as Codex review seats, stays writable.
        assert.isUndefined(codex.workspaceAccess);
        assert.equal(codex.delegatedAdmissionLimit, DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS);
        assert.equal(pooled.workspaceAccess, "read_only");
        assert.equal(pooled.delegatedAdmissionLimit, 128);
        const { subagents } = yield* orchestrator.getThreadRecords(parent.threadId, ["subagents"]);
        assert.deepEqual(
          subagents.map(({ childThreadId, workspaceAccess }) => [childThreadId, workspaceAccess]),
          [
            [codexChild, undefined],
            [pooledChild, "read_only"],
          ],
        );

        const pooledRun = (yield* orchestrator.getThreadRecords(pooledChild, ["runs"])).runs[0]!;
        assert.equal(pooledRun.workspaceAccess, "read_only");
        assert.equal(pooledRun.delegatedAdmissionLimit, 128);
        const codexRun = (yield* orchestrator.getThreadRecords(codexChild, ["runs"])).runs[0]!;
        assert.isUndefined(codexRun.workspaceAccess);

        // A read-only delegate's own Codex child is decided afresh, so it stays writable.
        const grandchild = yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("command:read-only:grandchild"),
          parentThreadId: pooledChild,
          parentRunId: pooledRun.id,
          parentNodeId: pooledRun.rootNodeId!,
          task: "Fix what the review found",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceAccess: "read_only",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const grandchildId = grandchild.storedEvents.find(
          ({ event }) => event.type === "thread.created",
        )!.event.threadId;
        const grandchildRecords = yield* orchestrator.getThreadRecords(grandchildId, ["runs"]);
        assert.isUndefined(grandchildRecords.thread.workspaceAccess);
        assert.isUndefined(grandchildRecords.runs[0]!.workspaceAccess);
        assert.equal(
          grandchildRecords.thread.delegatedAdmissionLimit,
          DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS,
        );

        // An agent follow-up queued on the read-only delegate, then moved to Codex:
        // the follow-up starts on Codex, so it is writable and takes Codex's admission limit.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:read-only:follow-up"),
            messageId: MessageId.make("message:read-only:follow-up"),
            threadId: pooledChild,
            createdBy: "agent",
            creationSource: "mcp",
            text: "Also review the migration",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const queued = (yield* orchestrator.getThreadRecords(pooledChild, ["runs"])).runs[1]!;
        assert.deepInclude(queued, { status: "queued", workspaceAccess: "read_only" });
        yield* orchestrator.dispatch({
          type: "queued-run.edit",
          commandId: CommandId.make("command:read-only:switch"),
          threadId: pooledChild,
          runId: queued.id,
          text: "Also review the migration",
          modelSelection,
        });
        const sink = yield* EventSink.EventSinkV2;
        const finishedAt = yield* DateTime.now;
        yield* sink.write({
          events: [
            events.runUpdated({
              id: "event:read-only:first-finished",
              threadId: pooledChild,
              runId: pooledRun.id,
              occurredAt: finishedAt,
              payload: { ...pooledRun, status: "completed", completedAt: finishedAt },
            }),
          ],
        });
        yield* orchestrator.resumeQueuedRun(pooledChild);
        const switched = (yield* orchestrator.getThreadRecords(pooledChild, ["runs"])).runs[1]!;
        assert.equal(switched.status, "starting");
        assert.equal(switched.providerInstanceId, instanceId);
        assert.isUndefined(switched.workspaceAccess);
        assert.equal(switched.delegatedAdmissionLimit, DEFAULT_MAX_CONCURRENT_DELEGATED_SESSIONS);

        yield* finish(pooledChild);
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:read-only:takeover"),
            messageId: MessageId.make("message:read-only:takeover"),
            threadId: pooledChild,
            text: "Now fix it yourself",
          }),
        );
        const released = yield* orchestrator.getThreadRecords(pooledChild, ["runs"]);
        assert.isUndefined(released.thread.workspaceAccess);
        assert.isUndefined(released.thread.delegatedAdmissionLimit);
        // The person's turn is writable and ungated; the delegated run keeps what it ran with.
        const delegatedRun = released.runs[0];
        const personRun = released.runs.at(-1);
        assert.equal(delegatedRun!.workspaceAccess, "read_only");
        assert.isUndefined(personRun!.workspaceAccess);
        assert.isUndefined(personRun!.delegatedAdmissionLimit);
      }),
  );

  it.effect(
    "holds launched seat starts beyond the instance limit without arming their timeouts",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const sql = yield* SqlClient.SqlClient;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [admissionInstanceId]: { driver: admissionAdapter.driver, enabled: true },
          },
        });
        const limit = admissionAdapter.maxConcurrentDelegatedSessions!;
        const parent = yield* seed("admission");
        const command = request(parent, "admission", "all_settled", 60);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: command.manifest.seats.map((seat) => ({
              ...seat,
              modelSelection: { instanceId: admissionInstanceId, model: "gpt-5.4" },
              executionTimeoutMs: 600_000,
            })),
          },
        });
        assert.equal(wave?.memberCount, 60);
        const children: Array<ThreadId> = [];
        for (let seatIndex = 0; seatIndex < 60; seatIndex++) {
          children.push(childId(yield* launch(parent.threadId, wave!.waveId, seatIndex)));
        }
        const { thread } = yield* orchestrator.getThreadRecords(children[0]!, []);
        assert.equal(thread.delegatedAdmissionLimit, limit);
        // Claiming everything claimable stands in for the effect worker; nothing waits in a slot.
        const claimStarts = Effect.gen(function* () {
          const started: Array<ThreadId> = [];
          while (true) {
            const next = yield* outbox.claimNext({ workerId: "admission-test" });
            if (Option.isNone(next)) return started;
            if (
              next.value.request.type === "provider-turn.start" &&
              children.includes(next.value.threadId)
            )
              started.push(next.value.threadId);
          }
        });
        assert.deepEqual(yield* claimStarts, children.slice(0, limit));

        yield* TestClock.adjust("2 hours");
        const timeouts = yield* sql<{ readonly remaining_ms: number; readonly timeout_at: null }>`
          SELECT remaining_ms, timeout_at FROM orchestration_v2_projection_task_timeouts
          WHERE child_thread_id IN ${sql.in(children.slice(limit))}
        `;
        assert.lengthOf(timeouts, 60 - limit);
        for (const row of timeouts)
          assert.deepEqual(row, { remaining_ms: 600_000, timeout_at: null });

        // A person replying to the next queued seat does not let its delegated start skip ahead.
        yield* orchestrator.dispatch(
          commands.messageDispatch({
            commandId: CommandId.make("command:admission:takeover"),
            messageId: MessageId.make("message:admission:takeover"),
            threadId: children[limit]!,
            text: "Also check the edge cases",
            dispatchMode: { type: "queue_after_active" },
          }),
        );
        const takenOver = yield* orchestrator.getThreadRecords(children[limit]!, ["runs"]);
        assert.isUndefined(takenOver.thread.delegatedAdmissionLimit);
        assert.equal(takenOver.runs[0]!.delegatedAdmissionLimit, limit);
        assert.deepEqual(yield* claimStarts, []);

        yield* finish(children[3]!);
        assert.deepEqual(yield* claimStarts, [children[limit]]);
        yield* finish(children[0]!, "failed");
        yield* finish(children[1]!, "cancelled");
        assert.deepEqual(yield* claimStarts, [children[limit + 1], children[limit + 2]]);
      }),
  );

  it.effect(
    "admits a 45-seat cross-family wave without queuing and queues only seats above a family's 32 cap",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        yield* (yield* ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [swarmCodexInstanceId]: { driver: swarmCodexAdapter.driver, enabled: true },
            [swarmClaudeInstanceId]: { driver: swarmClaudeAdapter.driver, enabled: true },
            [swarmAntigravityInstanceId]: {
              driver: swarmAntigravityAdapter.driver,
              enabled: true,
            },
          },
        });
        const parent = yield* seed("cross-family-swarm");
        const families = [
          { instanceId: swarmCodexInstanceId, model: "gpt-5.4" },
          { instanceId: swarmClaudeInstanceId, model: "claude-opus-4-6" },
          { instanceId: swarmAntigravityInstanceId, model: "gemini-neon" },
        ] as const;
        const command = request(parent, "cross-family-45", "all_settled", 45);
        const { wave } = yield* orchestrator.dispatch({
          ...command,
          manifest: {
            ...command.manifest,
            seats: command.manifest.seats.map((seat, index) => ({
              ...seat,
              modelSelection: families[Math.floor(index / 15)]!,
            })),
          },
        });
        const children: Array<ThreadId> = [];
        for (let seatIndex = 0; seatIndex < 45; seatIndex++) {
          children.push(childId(yield* launch(parent.threadId, wave!.waveId, seatIndex)));
        }
        const awaitingIn = (targets: ReadonlySet<ThreadId>) =>
          outbox.listThreadsAwaitingDelegatedAdmission.pipe(
            Effect.map((queued) => [...queued].filter((id) => targets.has(id))),
          );
        const firstSet = new Set(children);
        assert.deepEqual(yield* awaitingIn(firstSet), []);

        const claimStarts = (targets: ReadonlySet<ThreadId>) =>
          Effect.gen(function* () {
            const started: Array<ThreadId> = [];
            while (true) {
              const next = yield* outbox.claimNext({ workerId: "cross-family-test" });
              if (Option.isNone(next)) return started;
              if (
                next.value.request.type === "provider-turn.start" &&
                targets.has(next.value.threadId)
              )
                started.push(next.value.threadId);
            }
          });
        assert.deepEqual([...(yield* claimStarts(firstSet))].sort(), [...children].sort());

        // Overflowing one family past 32 queues only its excess seats; other families stay open.
        const secondCommand = request(parent, "cross-family-overflow", "all_settled", 20);
        const { wave: secondWave } = yield* orchestrator.dispatch({
          ...secondCommand,
          manifest: {
            ...secondCommand.manifest,
            seats: secondCommand.manifest.seats.map((seat, index) => ({
              ...seat,
              modelSelection: index < 19 ? families[1] : families[2],
            })),
          },
        });
        const secondChildren: Array<ThreadId> = [];
        for (let seatIndex = 0; seatIndex < 20; seatIndex++) {
          secondChildren.push(
            childId(yield* launch(parent.threadId, secondWave!.waveId, seatIndex)),
          );
        }
        const secondSet = new Set(secondChildren);
        const secondClaude = secondChildren.slice(0, 19);
        const secondAntigravity = secondChildren.slice(19);
        // 15 Claude seats are already in flight, so 17 more admit (reaching 32) and 2 wait.
        assert.deepEqual(yield* awaitingIn(secondSet), secondClaude.slice(17));
        assert.deepEqual(
          [...(yield* claimStarts(secondSet))].sort(),
          [...secondClaude.slice(0, 17), ...secondAntigravity].sort(),
        );
        assert.deepEqual(yield* awaitingIn(secondSet), secondClaude.slice(17));
      }),
  );
});
