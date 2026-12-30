import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
  antigravityExecutedModel,
  antigravityRequestedSubagentModel,
  antigravitySubagentLaunches,
  decodeTranscriptSteps,
  describeAntigravitySubagentLaunches,
  readAntigravityChildrenAtWork,
  readAntigravityChildWork,
  readAntigravityPendingReply,
  readAntigravitySubagentTranscript,
  stepsExecutedModel,
  stepsToSubagentEntries,
} from "./AntigravityChildWork.ts";

const transcriptExecutedModel = (
  contents: string,
  catalog?: Parameters<typeof stepsExecutedModel>[1],
  prior?: Parameters<typeof stepsExecutedModel>[2],
) => stepsExecutedModel(decodeTranscriptSteps(contents), catalog, prior);

const transcriptToSubagentEntries = (
  contents: string,
  options: Parameters<typeof stepsToSubagentEntries>[1],
) => stepsToSubagentEntries(decodeTranscriptSteps(contents), options);
import { antigravitySubagentModelCatalog } from "./AntigravityAcpSupport.ts";
import {
  antigravitySwarmAddModel,
  normalizeAntigravityToolCall,
  sanitizeAntigravityToolPayload,
} from "./AntigravityProtocol.ts";
import {
  autoApproved,
  CHILD,
  invokeStep,
  LAUNCH,
  makeProfile,
  plannerStep,
  ROOT,
  transcriptLines,
} from "./AntigravityChildWork.testkit.ts";

const read = (
  profileDirectory: string,
  nativeTaskId: string,
  launch: { readonly title: string | null; readonly prompt: string } = {
    title: null,
    prompt: "Readme check",
  },
  siblings: ReadonlyArray<{
    readonly nativeTaskId: string;
    readonly title: string | null;
    readonly prompt: string;
  }> = [],
) =>
  readAntigravityChildWork({
    profileDirectory,
    rootSessionId: ROOT,
    nativeTaskId,
    launch,
    siblings,
  });

// Shapes as agy 1.5.25 writes them when a server restart or the user's Stop ends a detached child.
const STOPPED_AT = "2026-12-06T23:14:17.452478Z";
const BEFORE_STOP = "2026-12-06T23:14:10Z";
const stopNotice = (reason: string) => ({
  id: "stop-notice",
  recipient: ROOT,
  sender: "system",
  priority: "MESSAGE_PRIORITY_LOW",
  timestamp: STOPPED_AT,
  content: `[Notice] All your subagents and background tasks have been stopped due to ${reason}. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.`,
});
const launchStep = {
  step_index: 0,
  source: "SYSTEM",
  type: "SYSTEM_MESSAGE",
  status: "DONE",
  created_at: "2026-12-06T23:13:53Z",
  content: "Run the task in the background and wait for it.",
};
const taskWake = {
  id: "task-wake",
  sender: `${CHILD}/task-2`,
  recipient: CHILD,
  priority: "MESSAGE_PRIORITY_HIGH",
  timestamp: "2026-12-06T23:14:10.120Z",
  content: "Background task task-2 finished.",
};
type StoppedCase = {
  readonly name: string;
  readonly reason: string;
  readonly lastStep: Readonly<Record<string, unknown>>;
  readonly childMessages?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly unread?: ReadonlyArray<string>;
};
// One row per stopped child seen live; per-shape checks missed each of them.
const STOPPED_CASES: ReadonlyArray<StoppedCase> = [
  {
    name: "a response waiting on the background task the stop killed",
    reason: "user force cancellation",
    lastStep: { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: BEFORE_STOP },
    // agy reports the killed task after the notice, at low priority, without waking the child.
    childMessages: [
      {
        id: "task-killed",
        sender: `${CHILD}/task-2`,
        recipient: CHILD,
        priority: "MESSAGE_PRIORITY_LOW",
        timestamp: "2026-12-06T23:14:17.467040Z",
        content: "Background task task-2 was stopped.",
      },
    ],
    unread: ["task-killed"],
  },
  {
    name: "a tool call the stop cut off",
    reason: "user force cancellation",
    lastStep: { step_index: 1, type: "GENERIC", status: "CANCELED", created_at: BEFORE_STOP },
  },
  {
    name: "a response the stop cut off",
    reason: "user force cancellation",
    lastStep: {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      status: "CANCELED",
      created_at: BEFORE_STOP,
    },
  },
  {
    name: "a dequeued wake it never answered",
    reason: "server restart",
    lastStep: {
      step_index: 1,
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      status: "DONE",
      created_at: BEFORE_STOP,
      content: `<SYSTEM_MESSAGE>[Message] sender=${CHILD}/task-2 priority=MESSAGE_PRIORITY_HIGH content=Background task task-2 finished.</SYSTEM_MESSAGE>`,
    },
    childMessages: [taskWake],
  },
];

/** A detached child launched by ROOT as `call_child`, with the given transcript tail and inboxes. */
const detachedChildProfile = (input: {
  readonly swarm?: boolean;
  readonly lastStep: Readonly<Record<string, unknown>>;
  readonly childMessages?: ReadonlyArray<Readonly<Record<string, unknown>>>;
  readonly unread?: ReadonlyArray<string>;
  readonly parentMessages?: ReadonlyArray<Readonly<Record<string, unknown>>>;
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-stopped-" });
    const write = (segments: ReadonlyArray<string>, body: string) => {
      const file = path.join(profile, "antigravity-acp", "brain", ...segments);
      return fs
        .makeDirectory(path.dirname(file), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(file, body)));
    };
    yield* write(
      [ROOT, ".system_generated", "subagents", `${CHILD}.json`],
      JSON.stringify({
        conversationId: CHILD,
        subagentDescriptor: { typeName: "self", role: "self" },
        state: "SUBAGENT_STATE_ALIVE",
      }),
    );
    if (input.swarm) {
      yield* write(
        [ROOT, ".system_generated", "swarm", "members.json"],
        JSON.stringify({
          members: { monitor: { conversation_id: CHILD, phase: "RUNNING", wake_mode: "working" } },
        }),
      );
    }
    const childMessages = [
      {
        id: "launch",
        sender: ROOT,
        recipient: CHILD,
        priority: "MESSAGE_PRIORITY_HIGH",
        timestamp: "2026-12-06T23:13:53.264Z",
        content: launchStep.content,
        sourceMetadata: {
          tool: {
            conversationId: ROOT,
            toolCall: {
              id: "call_child",
              name: input.swarm ? "swarm" : "invoke_subagent",
              argumentsJson: JSON.stringify({ Role: "self", Prompt: launchStep.content }),
            },
          },
        },
      },
      ...(input.childMessages ?? []),
    ];
    for (const message of childMessages) {
      yield* write(
        [CHILD, ".system_generated", "messages", `${String(message.id)}.json`],
        JSON.stringify(message),
      );
    }
    const unread = new Set(input.unread ?? []);
    yield* write(
      [CHILD, ".system_generated", "messages", "read.json"],
      JSON.stringify(
        Object.fromEntries(
          childMessages.map((message) => [String(message.id), !unread.has(String(message.id))]),
        ),
      ),
    );
    yield* write(
      [CHILD, ".system_generated", "logs", "transcript.jsonl"],
      [launchStep, input.lastStep].map((step) => `${JSON.stringify(step)}\n`).join(""),
    );
    for (const message of input.parentMessages ?? []) {
      yield* write(
        [ROOT, ".system_generated", "messages", `${String(message.id)}.json`],
        JSON.stringify(message),
      );
    }
    return profile;
  });

const childAtWork = (profileDirectory: string) =>
  readAntigravityChildrenAtWork({
    profileDirectory,
    rootSessionId: ROOT,
    toolCallIds: ["call_child"],
  });
const AT_WORK = ["call_child"];
const STOPPED: string[] = [];

it.layer(NodeServices.layer)("readAntigravityChildWork", (it) => {
  it.effect("follows an auto-approved call id through its planner step to the record", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({ steps: autoApproved });
      const [child, ...rest] = yield* read(profile, `${ROOT}:1`);
      expect(rest).toEqual([]);
      expect(child).toMatchObject({
        conversationId: CHILD,
        role: LAUNCH.role,
        prompt: LAUNCH.prompt,
        truncated: false,
      });
      // The launch envelope repeats the prompt shown above, so the steps start with the child's work.
      expect(child?.steps?.map((step) => step.text ?? step.toolCalls[0]?.name)).toEqual([
        "view_file",
        "2: child read marker 4242",
        "marker 4242 found",
      ]);
      expect(child?.steps?.[0]?.toolCalls[0]?.input).toBe('{"AbsolutePath":"/project/README.md"}');
    }),
  );

  it.effect("needs proof that the call id belongs to the parent's record", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          ...autoApproved(logUri),
          [5, 15, plannerStep(["call-b", "call-c"])],
          [
            6,
            127,
            invokeStep({ callId: "call-b", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
          [
            7,
            127,
            invokeStep({ callId: "call-c", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      // Another session's id, a step that is not the planner call, and parallel calls that share one id.
      expect(yield* read(profile, `00000000-0000-4000-8000-000000000000:1`)).toEqual([]);
      expect(yield* read(profile, `${ROOT}:2`)).toEqual([]);
      expect(yield* read(profile, `${ROOT}:5`)).toEqual([]);
    }),
  );

  it.effect("matches a permission-prompt call by its launch text, only when unique", () =>
    Effect.gen(function* () {
      const other = { role: "Test Runner", prompt: "Run the tests" };
      const long = { role: "Long Reader", prompt: `Read this:\n🚀${"x".repeat(7_999)}` };
      // A role's leading byte order mark is part of its text.
      const marked = { role: "\uFEFFMarked", prompt: "Check the mark" };
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          [
            2,
            127,
            invokeStep({ callId: "x", launches: [LAUNCH], children: [{ id: CHILD, logUri }] }),
          ],
          [
            8,
            127,
            invokeStep({ callId: "w", launches: [long], children: [{ id: CHILD, logUri }] }),
          ],
          [
            10,
            127,
            invokeStep({ callId: "v", launches: [marked], children: [{ id: CHILD, logUri }] }),
          ],
          [
            4,
            127,
            invokeStep({ callId: "y", launches: [other], children: [{ id: CHILD, logUri }] }),
          ],
          [
            6,
            127,
            invokeStep({ callId: "z", launches: [other], children: [{ id: CHILD, logUri }] }),
          ],
        ],
      });
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      const matched = yield* read(profile, opaque, describeAntigravitySubagentLaunches([LAUNCH]));
      expect(matched.map((child) => child.role)).toEqual([LAUNCH.role]);
      // T3 knows a second batch with this text that the agent has not recorded yet.
      const twin = { nativeTaskId: "f00d", ...describeAntigravitySubagentLaunches([LAUNCH]) };
      expect(
        yield* read(profile, opaque, describeAntigravitySubagentLaunches([LAUNCH]), [twin]),
      ).toEqual([]);
      // T3 stores the launch from the bounded tool payload, which keeps only a long prompt's tail.
      const stored = antigravitySubagentLaunches(
        sanitizeAntigravityToolPayload({ Subagents: [{ Role: long.role, Prompt: long.prompt }] }),
      );
      const longMatch = yield* read(profile, opaque, describeAntigravitySubagentLaunches(stored!));
      expect(longMatch.map((child) => child.prompt)).toEqual([long.prompt]);
      const savedLaunch = {
        title: long.role,
        prompt: `[Earlier output truncated]\n\n\uDE80${"x".repeat(7_999)}`,
      };
      expect((yield* read(profile, opaque, savedLaunch)).map((child) => child.prompt)).toEqual([
        long.prompt,
      ]);
      expect(
        yield* read(profile, opaque, describeAntigravitySubagentLaunches([marked])),
      ).toHaveLength(1);
      expect(yield* read(profile, opaque, { title: "Marked", prompt: marked.prompt })).toEqual([]);
      expect(yield* read(profile, opaque, describeAntigravitySubagentLaunches([other]))).toEqual(
        [],
      );
      expect(yield* read(profile, opaque, { title: null, prompt: "Readme check" })).toEqual([]);
    }),
  );

  it.effect("leaves an auto-approved batch's record out of a launch-text match", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({ steps: autoApproved });
      const launch = describeAntigravitySubagentLaunches([LAUNCH]);
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      expect(yield* read(profile, opaque, launch)).toHaveLength(1);
      // An earlier auto-approved batch stored no launch text, but its planner step claims the record.
      const auto = {
        nativeTaskId: `${ROOT}:1`,
        title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE,
        prompt: "",
      };
      expect(yield* read(profile, opaque, launch, [auto])).toEqual([]);
      // A sibling that cannot be ruled out refuses the match: its planner step is unreadable,
      // or it is a permission batch whose launch text is missing or cut.
      for (const sibling of [
        { ...auto, nativeTaskId: `${ROOT}:99` },
        { nativeTaskId: "0ld", title: ANTIGRAVITY_SUBAGENT_BATCH_TITLE, prompt: "Running" },
        // Its stored launch was cut, so it may be this same launch.
        { nativeTaskId: "cut", title: LAUNCH.role, prompt: "[Earlier output truncated]\n\nmarker" },
        { nativeTaskId: "cut", title: "[Earlier output truncated]\n\nReader", prompt: "x" },
        { nativeTaskId: "cut", title: null, prompt: "[Earlier output truncated]\n\nx" },
      ]) {
        expect(yield* read(profile, opaque, launch, [sibling])).toEqual([]);
      }
      // A cut prompt under different roles is another launch.
      const other = {
        nativeTaskId: "cut",
        title: "Test Runner",
        prompt: "[Earlier output truncated]\n\nx",
      };
      expect(yield* read(profile, opaque, launch, [other])).toHaveLength(1);
    }),
  );

  it.effect("reads no transcript outside the child's own profile path", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-outside-" });
      const secret = path.join(outside, "transcript.jsonl");
      yield* fs.writeFileString(secret, JSON.stringify(transcriptLines[3]) + "\n");
      const named = yield* makeProfile({
        steps: () => autoApproved(NodeURL.pathToFileURL(secret).href),
      });
      const [namedChild] = yield* read(named.profile, `${ROOT}:1`);
      expect(namedChild?.role).toBe(LAUNCH.role);
      expect(namedChild?.steps).toBeNull();

      const linked = yield* makeProfile({ steps: autoApproved });
      yield* fs.remove(linked.transcriptPath);
      yield* fs.symlink(secret, linked.transcriptPath);
      const [linkedChild] = yield* read(linked.profile, `${ROOT}:1`);
      expect(linkedChild?.steps).toBeNull();
    }),
  );

  it.effect("reads only the tail of a large transcript", () =>
    Effect.gen(function* () {
      const filler = JSON.stringify({
        step_index: 0,
        type: "VIEW_FILE",
        status: "DONE",
        content: "x".repeat(10_000),
      });
      const { profile } = yield* makeProfile({
        steps: autoApproved,
        transcript: `${Array.from({ length: 40 }, () => filler).join("\n")}\n${JSON.stringify(transcriptLines[3])}\n`,
      });
      const [child] = yield* read(profile, `${ROOT}:1`);
      expect(child?.truncated).toBe(true);
      expect(child?.steps?.length).toBeLessThan(40);
      expect(child?.steps?.at(-1)?.text).toBe("marker 4242 found");
      expect(child?.steps?.[0]?.text?.length).toBeLessThanOrEqual(4_001);

      const lastLine = JSON.stringify(transcriptLines[3]) + "\n";
      const step = { step_index: 2, type: "VIEW_FILE", content: "" };
      const remaining = 256 * 1024 - Buffer.byteLength(JSON.stringify(step) + "\n" + lastLine);
      const firstLine = JSON.stringify({
        ...step,
        content: "é".repeat(Math.floor(remaining / 2)) + "x".repeat(remaining % 2),
      });
      const aligned = yield* makeProfile({
        steps: autoApproved,
        transcript: `${filler}\n${firstLine}\n${lastLine}`,
      });
      const [alignedChild] = yield* read(aligned.profile, `${ROOT}:1`);
      expect(alignedChild).toMatchObject({
        truncated: true,
        steps: [{ index: 2 }, { index: 3 }],
      });

      const paddedLine = firstLine.padEnd(firstLine.length + Buffer.byteLength(lastLine) + 1);
      const undelimited = yield* makeProfile({
        steps: autoApproved,
        transcript: filler + paddedLine,
      });
      const [undelimitedChild] = yield* read(undelimited.profile, `${ROOT}:1`);
      expect(undelimitedChild).toMatchObject({ truncated: true, steps: [] });
    }),
  );

  it.effect("refuses links between children and sessions inside the same profile", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sibling = "b468c0e1d2f34a5b6c7d8e9f0a1b2c3d";
      // The record names this child's literal path, but the child directory links to a sibling.
      const linked = yield* makeProfile({ steps: autoApproved });
      const brain = path.join(linked.profile, "antigravity-acp", "brain");
      yield* fs.rename(path.join(brain, CHILD), path.join(brain, sibling));
      yield* fs.symlink(path.join(brain, sibling), path.join(brain, CHILD));
      const [child] = yield* read(linked.profile, `${ROOT}:1`);
      expect(child?.role).toBe(LAUNCH.role);
      expect(child?.steps).toBeNull();

      // This session's database links to another session's records.
      const other = yield* makeProfile({ steps: autoApproved });
      const conversations = path.join(other.profile, "antigravity-acp", "conversations");
      const peer = path.join(conversations, "00000000-0000-4000-8000-000000000000.db");
      yield* fs.rename(path.join(conversations, `${ROOT}.db`), peer);
      yield* fs.symlink(peer, path.join(conversations, `${ROOT}.db`));
      expect(yield* read(other.profile, `${ROOT}:1`)).toEqual([]);
    }),
  );

  it.effect("declines a launch-text match it cannot prove unique within its scan bounds", () =>
    Effect.gen(function* () {
      const record = (callId: string, logUri: string) =>
        invokeStep({ callId, launches: [LAUNCH], children: [{ id: CHILD, logUri }] });
      const other = { role: "Test Runner", prompt: "Run the tests" };
      const filler = (idx: number, logUri: string) =>
        [
          idx,
          127,
          invokeStep({ callId: `f${idx}`, launches: [other], children: [{ id: CHILD, logUri }] }),
        ] as const;
      const opaque = "35bea692fa95447fbdae6333fec5515f";
      const launch = describeAntigravitySubagentLaunches([LAUNCH]);
      const cases = [
        // More records than one open may scan.
        (logUri: string) => [
          [1, 127, record("x", logUri)] as const,
          ...Array.from({ length: 200 }, (_, index) => filler(index + 2, logUri)),
        ],
        // An oversized record could hold an identical launch.
        (logUri: string) => [
          [1, 127, record("x", logUri)] as const,
          [2, 127, new Uint8Array(1024 * 1024 + 1)] as const,
        ],
        // So could one this reader cannot decode.
        (logUri: string) => [
          [1, 127, record("x", logUri)] as const,
          [2, 127, Uint8Array.from([0xff, 0xff])] as const,
        ],
      ];
      for (const steps of cases) {
        const { profile } = yield* makeProfile({ steps });
        expect(yield* read(profile, opaque, launch)).toEqual([]);
      }
    }),
  );

  it.effect("keeps the batch view for a batch over the child limit", () =>
    Effect.gen(function* () {
      const { profile } = yield* makeProfile({
        steps: (logUri) => [
          [1, 15, plannerStep(["call-a"])],
          [
            2,
            127,
            invokeStep({
              callId: "call-a",
              launches: Array.from({ length: 17 }, () => LAUNCH),
              children: Array.from({ length: 17 }, () => ({ id: CHILD, logUri })),
            }),
          ],
        ],
      });
      expect(yield* read(profile, `${ROOT}:1`)).toEqual([]);
    }),
  );

  it.effect("follows a detached 1.5 launch id through the child's inbox to its transcript", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-detached-" });
      const sibling = "b468c0e1-d2f3-4a5b-6c7d-8e9f0a1b2c3d";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const writeTranscript = (
        conversationId: string,
        lines: ReadonlyArray<Record<string, unknown>>,
      ) => {
        const file = path.join(
          profile,
          "antigravity-acp",
          "brain",
          conversationId,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(
            Effect.andThen(
              fs.writeFileString(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n"),
            ),
          );
      };

      // Matches real agy 1.5.12 records (no legacy step_type=127 database row).
      yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
        conversationId: CHILD,
        subagentDescriptor: { typeName: "research", role: LAUNCH.role },
        state: "SUBAGENT_STATE_ALIVE",
      });
      yield* writeJson([CHILD, ".system_generated", "messages", "launch.json"], {
        sender: ROOT,
        content: LAUNCH.prompt,
        sourceMetadata: {
          tool: {
            conversationId: ROOT,
            stepIndex: 2,
            toolCall: {
              id: "call_11340266277043349041",
              name: "invoke_subagent",
              argumentsJson: JSON.stringify({
                TypeName: "research",
                Role: LAUNCH.role,
                Prompt: LAUNCH.prompt,
              }),
            },
          },
        },
      });
      yield* writeJson([CHILD, ".system_generated", "messages", "read.json"], { launch: true });
      yield* writeTranscript(CHILD, [
        {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: `<SYSTEM_MESSAGE>\n[Message] sender=${ROOT} content=${LAUNCH.prompt}\n</SYSTEM_MESSAGE>`,
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [{ name: "read_file", args: { Path: '"/project/README.md"' } }],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content: "2: MAGIC_TOKEN=probe-38478-ok",
        },
      ]);

      // A second detached child without argumentsJson falls back to descriptor role + message content.
      yield* writeJson([ROOT, ".system_generated", "subagents", `${sibling}.json`], {
        conversationId: sibling,
        subagentDescriptor: { typeName: "research", role: "Line Counter" },
      });
      yield* writeJson([sibling, ".system_generated", "messages", "launch.json"], {
        sender: ROOT,
        content: "Count lines in README.md",
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_22340266277043349042", name: "invoke_subagent" },
          },
        },
      });
      // A follow-up send_message must not be treated as a launch.
      yield* writeJson([sibling, ".system_generated", "messages", "followup.json"], {
        sender: ROOT,
        content: "Also check LICENSE",
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_followup", name: "send_message" },
          },
        },
      });

      const [first, ...firstRest] = yield* read(profile, "call_11340266277043349041", {
        title: LAUNCH.role,
        prompt: LAUNCH.prompt,
      });
      expect(firstRest).toEqual([]);
      expect(first).toMatchObject({
        conversationId: CHILD,
        role: LAUNCH.role,
        prompt: LAUNCH.prompt,
        truncated: false,
      });
      expect(first?.steps?.map((step) => step.text ?? step.toolCalls[0]?.name)).toEqual([
        "read_file",
        "2: MAGIC_TOKEN=probe-38478-ok",
      ]);
      expect(first?.steps?.[0]?.toolCalls[0]?.input).toBe('{"Path":"/project/README.md"}');

      // Missing transcript still returns the proven child with steps: null.
      const [second] = yield* read(profile, "call_22340266277043349042", {
        title: "Line Counter",
        prompt: "Count lines in README.md",
      });
      expect(second).toEqual({
        conversationId: sibling,
        role: "Line Counter",
        prompt: "Count lines in README.md",
        steps: null,
        truncated: false,
      });

      // Unknown id and send_message id return nothing.
      expect(yield* read(profile, "call_unknown")).toEqual([]);
      expect(yield* read(profile, "call_followup")).toEqual([]);

      // Another child claiming the same toolCall id makes ownership ambiguous.
      yield* writeJson([sibling, ".system_generated", "messages", "dup.json"], {
        sender: ROOT,
        content: LAUNCH.prompt,
        sourceMetadata: {
          tool: {
            toolCall: { id: "call_11340266277043349041", name: "invoke_subagent" },
          },
        },
      });
      expect(yield* read(profile, "call_11340266277043349041")).toEqual([]);
    }),
  );

  it.effect("returns empty for absent or unsafe detached records directories", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-records-" });
      const directory = path.join(profile, "antigravity-acp", "brain", ROOT, ".system_generated");
      yield* fs.makeDirectory(directory, { recursive: true });
      const active = readAntigravityChildrenAtWork({
        profileDirectory: profile,
        rootSessionId: ROOT,
        toolCallIds: ["launch"],
      });
      expect(yield* active).toEqual([]);
      yield* fs.symlink(directory, path.join(directory, "subagents"));
      expect(yield* active).toEqual([]);
    }),
  );

  it.effect("counts a detached child killed before it reported as no longer at work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-killed-" });
      const killed = "0a591388-d9d9-439d-a2a0-90932fd25b39";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const child = (conversationId: string, state: string, callId: string) =>
        Effect.all([
          writeJson([ROOT, ".system_generated", "subagents", `${conversationId}.json`], {
            conversationId,
            subagentDescriptor: { typeName: "research", role: LAUNCH.role },
            state,
          }),
          writeJson([conversationId, ".system_generated", "messages", "launch.json"], {
            sender: ROOT,
            content: LAUNCH.prompt,
            sourceMetadata: {
              tool: { conversationId: ROOT, toolCall: { id: callId, name: "invoke_subagent" } },
            },
          }),
        ]);

      // agy 1.5.13 `manage_subagents(kill)` only rewrites the record's state; nothing reaches the parent's inbox.
      yield* child(CHILD, "SUBAGENT_STATE_ALIVE", "call_alive");
      yield* child(killed, "SUBAGENT_STATE_KILLED", "call_killed");

      expect(
        yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_alive", "call_killed"],
        }),
      ).toEqual(["call_alive"]);
    }),
  );

  it.effect(
    "counts a detached child a stop notice ended as no longer at work, whatever its last step",
    () =>
      Effect.gen(function* () {
        for (const stopped of STOPPED_CASES) {
          const profile = yield* detachedChildProfile({
            lastStep: stopped.lastStep,
            childMessages: stopped.childMessages ?? [],
            unread: stopped.unread ?? [],
            parentMessages: [stopNotice(stopped.reason)],
          });
          expect(yield* childAtWork(profile), stopped.name).toEqual(STOPPED);
        }
      }),
  );

  it.effect("only settles on a later stop notice with no unread wake", () =>
    Effect.gen(function* () {
      const lastStep = {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: BEFORE_STOP,
      };
      const parentMessages = [stopNotice("server restart")];
      const concurrent = yield* detachedChildProfile({
        parentMessages,
        lastStep: { ...lastStep, created_at: "2026-12-06T23:14:17Z" },
      });
      expect(yield* childAtWork(concurrent)).toEqual(AT_WORK);
      const unread = yield* detachedChildProfile({
        parentMessages,
        lastStep,
        childMessages: [taskWake],
        unread: [taskWake.id],
      });
      expect(yield* childAtWork(unread)).toEqual(AT_WORK);
      const quoted = yield* detachedChildProfile({
        lastStep,
        parentMessages: [
          { ...stopNotice("server restart"), sourceMetadata: { conversationId: "another-child" } },
        ],
      });
      expect(yield* childAtWork(quoted)).toEqual(AT_WORK);
    }),
  );

  it.effect("keeps a detached child the parent revived after the stop notice at work", () =>
    Effect.gen(function* () {
      const revived = yield* detachedChildProfile({
        lastStep: {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          created_at: BEFORE_STOP,
        },
        childMessages: [
          {
            id: "revive",
            sender: ROOT,
            recipient: CHILD,
            priority: "MESSAGE_PRIORITY_HIGH",
            timestamp: "2026-12-06T23:15:02.004Z",
            content: "Pick the task up again.",
          },
        ],
        parentMessages: [stopNotice("user force cancellation")],
      });
      expect(yield* childAtWork(revived)).toEqual(AT_WORK);
    }),
  );
  it.effect("does not wait on a canceled swarm worker still marked working after restart", () =>
    Effect.gen(function* () {
      const canceled = {
        swarm: true,
        lastStep: {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "CANCELED",
          created_at: BEFORE_STOP,
        },
      };
      const unconfirmed = yield* detachedChildProfile(canceled);
      expect(yield* childAtWork(unconfirmed)).toEqual(AT_WORK);

      const stopped = { ...canceled, parentMessages: [stopNotice("server restart")] };
      const stale = yield* detachedChildProfile(stopped);
      expect(yield* childAtWork(stale)).toEqual(STOPPED);

      const woken = yield* detachedChildProfile({
        ...stopped,
        childMessages: [{ ...taskWake, timestamp: "2026-12-06T23:15:02Z" }],
      });
      expect(yield* childAtWork(woken)).toEqual(AT_WORK);
    }),
  );

  it.effect("checks a reported child's own queued and dequeued task wakes", () =>
    Effect.gen(function* () {
      const report = { id: "report", sender: CHILD, timestamp: "2026-12-06T23:14:05Z" };
      const reply = {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: report.timestamp,
      };
      const queued = (priority: string) =>
        detachedChildProfile({
          parentMessages: [report],
          childMessages: [{ ...taskWake, priority }],
          unread: [taskWake.id],
          lastStep: reply,
        });
      expect(yield* childAtWork(yield* queued("MESSAGE_PRIORITY_LOW"))).toEqual(STOPPED);
      expect(yield* childAtWork(yield* queued("MESSAGE_PRIORITY_HIGH"))).toEqual(AT_WORK);
      const dequeued = (priority: string, created_at: string) =>
        detachedChildProfile({
          parentMessages: [report],
          childMessages: [{ ...taskWake, priority }],
          lastStep: {
            ...launchStep,
            step_index: 2,
            created_at,
            content: `priority=${priority} task-2 finished`,
          },
        });
      expect(yield* childAtWork(yield* dequeued("MESSAGE_PRIORITY_LOW", BEFORE_STOP))).toEqual(
        STOPPED,
      );
      expect(
        yield* childAtWork(yield* dequeued("MESSAGE_PRIORITY_HIGH", launchStep.created_at)),
      ).toEqual(STOPPED);
      expect(yield* childAtWork(yield* dequeued("MESSAGE_PRIORITY_HIGH", BEFORE_STOP))).toEqual(
        AT_WORK,
      );
    }),
  );

  it.effect("counts a reported child the parent messaged again as at work under its launch", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-revived-" });
      const done = "0a591388-d9d9-439d-a2a0-90932fd25b39";
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };
      const fromParent = (child: string, name: string, toolName: string, timestamp: string) =>
        writeJson([child, ".system_generated", "messages", `${name}.json`], {
          sender: ROOT,
          timestamp,
          content: LAUNCH.prompt,
          sourceMetadata: {
            tool: {
              conversationId: ROOT,
              toolCall: {
                id: `call_${name}_${child.slice(0, 4)}`,
                name: toolName,
                argumentsJson: JSON.stringify({
                  TypeName: "self",
                  Role: LAUNCH.role,
                  Prompt: LAUNCH.prompt,
                }),
              },
            },
          },
        });
      // Shapes as agy 1.5.24 writes them: both children reported, then `send_message` woke one.
      for (const child of [CHILD, done]) {
        yield* writeJson([ROOT, ".system_generated", "subagents", `${child}.json`], {
          conversationId: child,
          subagentDescriptor: { typeName: "self", role: LAUNCH.role },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* fromParent(child, "launch", "invoke_subagent", "2026-12-04T16:17:25.315055262Z");
        yield* writeJson([ROOT, ".system_generated", "messages", `report-${child}.json`], {
          sender: child,
          timestamp: "2026-12-04T16:20:41.556634806Z",
          content: "37",
        });
      }
      yield* fromParent(CHILD, "wake", "send_message", "2026-12-04T16:21:22.949806116Z");

      const callId = `call_launch_${CHILD.slice(0, 4)}`;
      expect(
        yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: [callId, `call_launch_${done.slice(0, 4)}`],
        }),
      ).toEqual([callId]);
    }),
  );
  it.effect(
    "keeps tracking detached children and unread wakes past 1024 inbox messages and 256 killed records",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-long-session-" });
        const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
        };

        yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
          conversationId: CHILD,
          subagentDescriptor: { typeName: "research", role: LAUNCH.role },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson([CHILD, ".system_generated", "messages", "launch.json"], {
          sender: ROOT,
          timestamp: "2026-12-08T16:35:29.000Z",
          content: LAUNCH.prompt,
          sourceMetadata: {
            tool: {
              conversationId: ROOT,
              toolCall: {
                id: "call_alive",
                name: "invoke_subagent",
                argumentsJson: JSON.stringify({ Role: LAUNCH.role, Prompt: LAUNCH.prompt }),
              },
            },
          },
        });
        const transcriptFile = path.join(
          profile,
          "antigravity-acp",
          "brain",
          CHILD,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        yield* fs.makeDirectory(path.dirname(transcriptFile), { recursive: true });
        yield* fs.writeFileString(
          transcriptFile,
          `${JSON.stringify({
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Audit complete.",
          })}\n`,
        );

        // Historical killed records still occupy the subagents directory.
        yield* Effect.forEach(
          Array.from({ length: 257 }, (_, index) => index),
          (index) => {
            const killedId = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
            return writeJson([ROOT, ".system_generated", "subagents", `${killedId}.json`], {
              conversationId: killedId,
              subagentDescriptor: { typeName: "research", role: `Old ${index}` },
              state: "SUBAGENT_STATE_KILLED",
            });
          },
          { concurrency: 16 },
        );

        // Read messages still occupy the parent inbox.
        const readReceipts: Record<string, boolean> = {};
        yield* Effect.forEach(
          Array.from({ length: 1025 }, (_, index) => index),
          (index) => {
            const id = `msg-${index}`;
            readReceipts[id] = true;
            return writeJson([ROOT, ".system_generated", "messages", `${id}.json`], {
              id,
              sender: `${ROOT}/task-${index}`,
              priority: "MESSAGE_PRIORITY_LOW",
              timestamp: "2026-12-08T16:00:00.000Z",
            });
          },
          { concurrency: 16 },
        );
        yield* writeJson([ROOT, ".system_generated", "messages", "read.json"], readReceipts);

        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_alive"],
          }),
        ).toEqual(["call_alive"]);
        const transcript = yield* readAntigravitySubagentTranscript({
          profileDirectory: profile,
          rootSessionId: ROOT,
          nativeTaskId: "call_alive",
          launch: { title: LAUNCH.role, prompt: LAUNCH.prompt },
          siblings: [],
        });
        expect(transcript.entries.map((entry) => entry.kind)).toEqual(["assistant_message"]);

        // An unread high-priority wake after the read messages still holds the turn open.
        yield* writeJson([ROOT, ".system_generated", "messages", "wake-high.json"], {
          id: "wake-high",
          sender: `${ROOT}/task-wake`,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-08T16:36:00.000Z",
        });
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT }),
        ).toBe(true);

        // Once the child reports and the wake is marked read, neither remains active.
        yield* writeJson([ROOT, ".system_generated", "messages", "child-report.json"], {
          id: "child-report",
          sender: CHILD,
          priority: "MESSAGE_PRIORITY_HIGH",
          timestamp: "2026-12-08T16:39:44.000Z",
          content: "Final report",
        });
        readReceipts["wake-high"] = true;
        readReceipts["child-report"] = true;
        yield* writeJson([ROOT, ".system_generated", "messages", "read.json"], readReceipts);

        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_alive"],
          }),
        ).toEqual([]);
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT }),
        ).toBe(false);
      }),
  );

  it.effect.each([false, true])(
    "keeps a coordinator at work after a direct grandchild wake (root stopped first: %s)",
    (stopped) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const grandchild = "7c1e93de-c853-4e8c-8c0f-239a29e5bb04";
        // /teamwork interview: the Interviewer asks the root directly and goes idle (agy reports
        // that to the coordinator), then the root answers the Interviewer with send_message.
        const profile = yield* detachedChildProfile({
          lastStep: {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            created_at: "2026-12-06T23:14:00Z",
            content: "Waiting for the Interviewer.",
          },
          parentMessages: [
            {
              id: "status",
              recipient: ROOT,
              sender: CHILD,
              priority: "MESSAGE_PRIORITY_HIGH",
              timestamp: "2026-12-06T23:13:59.665Z",
              content: "STATUS: interview started",
              sourceMetadata: {
                tool: {
                  conversationId: CHILD,
                  toolCall: { id: "call_status", name: "send_message" },
                },
              },
            },
          ],
        });
        const write = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const idleNotice = (id: string, timestamp: string) =>
          write(
            [CHILD, ".system_generated", "messages", `${id}.json`],
            JSON.stringify({
              id,
              sender: "system",
              recipient: CHILD,
              timestamp,
              content: "Subagent Interviewer has gone idle.",
              sourceMetadata: { conversationId: grandchild, rootConversationId: ROOT },
            }),
          );
        yield* write(
          [CHILD, ".system_generated", "subagents", `${grandchild}.json`],
          JSON.stringify({
            conversationId: grandchild,
            subagentDescriptor: { typeName: "self", role: "Interviewer" },
            state: "SUBAGENT_STATE_ALIVE",
          }),
        );
        yield* write(
          [grandchild, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            id: "launch",
            sender: CHILD,
            recipient: grandchild,
            timestamp: "2026-12-06T23:13:58Z",
            content: "Interview the user through the root agent.",
            sourceMetadata: {
              tool: {
                conversationId: CHILD,
                toolCall: { id: "call_interviewer", name: "invoke_subagent" },
              },
            },
          }),
        );
        // The coordinator's report is interim while its child is at work.
        expect(yield* childAtWork(profile)).toEqual(AT_WORK);
        if (stopped) {
          // The root stop applies to both branches, even without a local notice from the coordinator.
          yield* write(
            [grandchild, ".system_generated", "logs", "transcript.jsonl"],
            JSON.stringify({ ...launchStep, created_at: BEFORE_STOP }),
          );
          yield* write(
            [ROOT, ".system_generated", "messages", "stop.json"],
            JSON.stringify(stopNotice("server restart")),
          );
          expect(yield* childAtWork(profile)).toEqual(STOPPED);
        }
        yield* idleNotice("interviewer-idle", "2026-12-06T23:14:03Z");
        expect(yield* childAtWork(profile)).toEqual(STOPPED);
        yield* write(
          [grandchild, ".system_generated", "messages", "answers.json"],
          JSON.stringify({
            id: "answers",
            sender: ROOT,
            recipient: grandchild,
            priority: "MESSAGE_PRIORITY_HIGH",
            timestamp: "2026-12-06T23:16:00Z",
            content: "Answers: 1) yes 2) no",
            sourceMetadata: {
              tool: {
                conversationId: ROOT,
                toolCall: { id: "call_answers", name: "send_message" },
              },
              rootConversationId: ROOT,
            },
          }),
        );
        expect(yield* childAtWork(profile)).toEqual(AT_WORK);
        // The Interviewer's next idle notice settles the tree again.
        yield* idleNotice("interviewer-idle-2", "2026-12-06T23:17:00Z");
        expect(yield* childAtWork(profile)).toEqual(STOPPED);
      }),
  );

  it.effect("counts a detached child the runtime reported idle as no longer at work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-idle-" });
      const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
        const file = path.join(profile, "antigravity-acp", "brain", ...segments);
        return fs
          .makeDirectory(path.dirname(file), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
      };

      // Shapes as agy 1.5.19 writes them when a `self` child ends its turn without send_message:
      // the record stays ALIVE and the parent's inbox gets a `system` notice naming the child.
      yield* writeJson([ROOT, ".system_generated", "subagents", `${CHILD}.json`], {
        conversationId: CHILD,
        subagentDescriptor: { typeName: "self", role: "self" },
        state: "SUBAGENT_STATE_ALIVE",
      });
      yield* writeJson([CHILD, ".system_generated", "messages", "launch.json"], {
        sender: ROOT,
        content: "Reply directly with PONG. Do not call send_message.",
        sourceMetadata: {
          tool: { conversationId: ROOT, toolCall: { id: "call_idle", name: "invoke_subagent" } },
        },
      });
      yield* writeJson([ROOT, ".system_generated", "messages", "idle.json"], {
        id: "idle",
        recipient: ROOT,
        sender: "system",
        priority: "MESSAGE_PRIORITY_HIGH",
        content: `Subagent ${CHILD} has gone idle. This was the subagent's most recent response: PONG`,
        sourceMetadata: {
          conversationId: CHILD,
          stepIndex: 1,
          rootConversationId: ROOT,
          contentKind: "CONTENT_KIND_CONVERSATION",
        },
      });

      expect(
        yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_idle"],
        }),
      ).toEqual([]);
    }),
  );

  it.effect(
    "reads legacy disk-backed swarm worker transcripts and tracks working vs parked or killed members",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-swarm-disk-" });
        const workerOne = "11111111-1111-4000-8000-111111111111";
        const workerTwo = "22222222-2222-4000-8000-222222222222";
        const workerKilled = "33333333-3333-4000-8000-333333333333";
        const writeFile = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const writeWorker = (
          convId: string,
          name: string,
          callId: string,
          args: Record<string, unknown>,
          reply: string,
        ) =>
          Effect.all([
            writeFile(
              [ROOT, ".system_generated", "subagents", `${convId}.json`],
              JSON.stringify({
                conversationId: convId,
                subagentDescriptor: { typeName: "self", role: `Swarm Worker (${name})` },
                state: "SUBAGENT_STATE_ALIVE",
              }),
            ),
            writeFile(
              [convId, ".system_generated", "messages", "launch.json"],
              JSON.stringify({
                sender: ROOT,
                content: `Task for ${name}`,
                sourceMetadata: {
                  tool: {
                    conversationId: ROOT,
                    toolCall: { id: callId, name: "swarm", argumentsJson: JSON.stringify(args) },
                  },
                },
              }),
            ),
            writeFile(
              [convId, ".system_generated", "logs", "transcript.jsonl"],
              `${JSON.stringify({ step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: reply })}\n`,
            ),
          ]);

        const batchArgs = {
          action: "add",
          name: "shard",
          brief: "Inspect shard",
          tasks: ["First shard", "Second shard"],
        };
        yield* writeWorker(workerOne, "shard-1", "call_batch", batchArgs, "shard-1 finished");
        yield* writeWorker(workerTwo, "shard-2", "call_batch", batchArgs, "shard-2 working");
        yield* writeWorker(
          workerKilled,
          "retired",
          "call_retired",
          { action: "add", name: "retired", brief: "Old task" },
          "stopped",
        );
        yield* writeFile(
          [ROOT, ".system_generated", "swarm", "members.json"],
          JSON.stringify({
            title: "Shard audit",
            members: {
              coordinator: { conversation_id: ROOT, role: "coordinator", wake_mode: "mentions" },
              "shard-1": { conversation_id: workerOne, role: "worker", wake_mode: "mentions" },
              "shard-2": { conversation_id: workerTwo, role: "worker", wake_mode: "working" },
              retired: {
                conversation_id: workerKilled,
                role: "worker",
                desired_state: "KILLED",
                phase: "KILLED",
                wake_mode: "working",
              },
            },
          }),
        );

        // shard-1 is parked on mentions and retired is killed; only shard-2 keeps call_batch active.
        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_batch", "call_retired"],
          }),
        ).toEqual(["call_batch"]);

        const batchChildren = yield* read(profile, "call_batch");
        expect(batchChildren.map((child) => [child.role, child.prompt])).toEqual([
          ["@shard-1", "Inspect shard\n\nFirst shard"],
          ["@shard-2", "Inspect shard\n\nSecond shard"],
        ]);
        expect(batchChildren[0]?.steps?.[0]?.text).toBe("shard-1 finished");

        expect(antigravitySubagentLaunches({ action: "add", name: "w", n: 1e9 })).toHaveLength(64);
      }),
  );

  it.effect("shares one transcript budget across the batch", () =>
    Effect.gen(function* () {
      const filler = JSON.stringify({
        step_index: 0,
        type: "VIEW_FILE",
        status: "DONE",
        content: "x".repeat(1_000),
      });
      const transcript = `${Array.from({ length: 300 }, () => filler).join("\n")}\n`;
      const { profile } = yield* makeProfile({
        transcript,
        steps: (logUri) => [
          [1, 15, plannerStep(["call-a"])],
          [
            2,
            127,
            invokeStep({
              callId: "call-a",
              launches: Array.from({ length: 16 }, () => LAUNCH),
              children: Array.from({ length: 16 }, () => ({ id: CHILD, logUri })),
            }),
          ],
        ],
      });
      const children = yield* read(profile, `${ROOT}:1`);
      expect(children).toHaveLength(16);
      expect(children.every((child) => child.truncated)).toBe(true);
      expect(JSON.stringify(children).length).toBeLessThan(600 * 1024);
    }),
  );

  it.effect(
    "detects unread high-priority inbox wakes and trailing waking SYSTEM_MESSAGE steps",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-pending-reply-" });
        const write = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(
            profile,
            "antigravity-acp",
            "brain",
            ROOT,
            ".system_generated",
            ...segments,
          );
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };
        const pending = () =>
          readAntigravityPendingReply({ profileDirectory: profile, sessionId: ROOT });

        // Empty profile or invalid session id fails closed.
        expect(yield* pending()).toBe(false);
        expect(
          yield* readAntigravityPendingReply({ profileDirectory: profile, sessionId: "../escape" }),
        ).toBe(false);

        // Low-priority unread notices (e.g. cancelled task / server restart) do not wake the agent.
        yield* write(
          ["messages", "low-1.json"],
          JSON.stringify({ id: "low-1", priority: "MESSAGE_PRIORITY_LOW", sender: "system" }),
        );
        expect(yield* pending()).toBe(false);

        // An unread high-priority message indicates a queued wake.
        yield* write(
          ["messages", "high-1.json"],
          JSON.stringify({
            id: "high-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: `${ROOT}/task-1`,
          }),
        );
        expect(yield* pending()).toBe(true);

        // Once marked read in read.json and followed by a completed PLANNER_RESPONSE, nothing is pending.
        yield* write(["messages", "read.json"], JSON.stringify({ "high-1": true }));
        yield* write(
          ["logs", "transcript.jsonl"],
          `${JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Done." })}\n`,
        );
        expect(yield* pending()).toBe(false);

        // A trailing waking SYSTEM_MESSAGE (even past a >64 KiB prefix) means the reply is in flight.
        const filler = JSON.stringify({
          step_index: 0,
          type: "GENERIC",
          status: "DONE",
          content: "x".repeat(8_000),
        });
        yield* write(
          ["logs", "transcript.jsonl"],
          `${Array.from({ length: 12 }, () => filler).join("\n")}\n${JSON.stringify({
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "priority=MESSAGE_PRIORITY_HIGH task-2 finished",
          })}\n`,
        );
        expect(yield* pending()).toBe(true);

        // A low-priority-only trailing SYSTEM_MESSAGE does not hold the turn open.
        yield* write(
          ["logs", "transcript.jsonl"],
          `${JSON.stringify({
            step_index: 3,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "priority=MESSAGE_PRIORITY_LOW server restart notice",
          })}\n`,
        );
        expect(yield* pending()).toBe(false);

        // Compaction writes a CHECKPOINT over the step the agent is about to answer.
        const result = { step_index: 4, source: "MODEL", type: "GENERIC", status: "DONE" };
        const wake = { ...result, source: "SYSTEM", type: "SYSTEM_MESSAGE" };
        const checkpoint = { step_index: 5, source: "SYSTEM", type: "CHECKPOINT", status: "DONE" };
        for (const [steps, expected] of [
          [[{ ...wake, content: "x".repeat(70_000) }, checkpoint], true],
          [[result, checkpoint], true],
          [[{ ...result, status: "RUNNING" }, checkpoint], true],
          [[result], false],
          [[{ ...result, status: "CANCELED" }, checkpoint], false],
          [[{ ...result, type: "PLANNER_RESPONSE", content: "Done." }, checkpoint], false],
        ] as const) {
          yield* write(
            ["logs", "transcript.jsonl"],
            steps.map((step) => JSON.stringify(step)).join("\n"),
          );
          expect(yield* pending()).toBe(expected);
        }

        // Corrupt read.json fails closed rather than treating messages as unread.
        yield* write(["messages", "read.json"], "{not json");
        expect(yield* pending()).toBe(false);

        // Symlinked transcript fails closed.
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-pending-outside-" });
        const external = path.join(outside, "transcript.jsonl");
        yield* fs.writeFileString(
          external,
          `${JSON.stringify({ step_index: 4, type: "SYSTEM_MESSAGE", status: "DONE", content: "priority=MESSAGE_PRIORITY_HIGH" })}\n`,
        );
        const transcriptPath = path.join(
          profile,
          "antigravity-acp",
          "brain",
          ROOT,
          ".system_generated",
          "logs",
          "transcript.jsonl",
        );
        yield* fs.remove(transcriptPath);
        yield* fs.symlink(external, transcriptPath);
        expect(yield* pending()).toBe(false);
      }),
  );

  // A backtracking parser takes tens of seconds here and trips the test timeout.
  it("parses an unterminated inter-agent message with a long whitespace run in linear time", () => {
    const line = JSON.stringify({
      step_index: 1,
      type: "SYSTEM_MESSAGE",
      content: `<SYSTEM_MESSAGE>\n[Message] sender=root content=hi${" ".repeat(200_000)}x`,
    });
    const entries = transcriptToSubagentEntries(line, { prompt: "launch" });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.kind === "user_message" && entries[0].text.startsWith("hi")).toBe(true);
  });

  it("maps Antigravity child transcript steps into standard thinking, tool, user, assistant, and error entries", () => {
    const transcript = [
      // Step 0 launch envelope is skipped (already projected as the child thread prompt).
      {
        step_index: 0,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-26T01:33:44Z",
        content:
          "The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T01:33:44Z sender=root priority=MESSAGE_PRIORITY_HIGH content=Read README.md and fix the typo\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-26T01:33:45Z",
        thinking: "Inspect README.md first and check lines.",
        tool_calls: [
          { name: "read_file", args: { Path: '"/project/README.md"' } },
          {
            name: "edit_file",
            args: {
              Path: '"/project/README.md"',
              Target: '"teh"',
              Replacement: '"the"',
            },
          },
          {
            name: "run_command",
            args: {
              CommandLine: '"npm test"',
              Cwd: '"/project"',
              toolSummary: '"Run tests"',
            },
          },
          {
            name: "grep_search",
            args: { Query: '"marker"', SearchPath: '"/project/src"' },
          },
          {
            name: "search_web",
            args: { query: '"antigravity acp"' },
          },
          {
            name: "read_url_content",
            args: { Url: '"https://example.com/docs"' },
          },
        ],
      },
      {
        step_index: 2,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T01:33:46Z",
        content:
          "Created At: 2026-11-26T02:33:46+01:00\nCompleted At: 2026-11-26T02:33:47+01:00\n1: teh readme",
      },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T01:33:47Z",
        content: "Edited README.md",
      },
      {
        step_index: 4,
        source: "MODEL",
        type: "GENERIC",
        status: "ERROR",
        created_at: "2026-11-26T01:33:48Z",
        error: "Command exited with code 1",
        content:
          "Created At: 2026-11-26T02:33:48+01:00\nEncountered error in step execution: Command exited with code 1",
      },
      {
        step_index: 5,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T01:33:49Z",
        content: "src/index.ts:10:marker",
      },
      {
        step_index: 6,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        created_at: "2026-11-26T01:33:50Z",
        content: "See https://example.com/acp",
      },
      // Step 7 intentionally omitted for read_url_content to verify live in_progress vs finalized interrupted.
      // Internal harness reminders are skipped; inter-agent [Message] updates become user_message.
      {
        step_index: 8,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>",
      },
      {
        step_index: 9,
        source: "SYSTEM",
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        created_at: "2026-11-26T01:33:52Z",
        content:
          "The following is a <SYSTEM_MESSAGE>...\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T01:33:52Z sender=root priority=MESSAGE_PRIORITY_HIGH content=Also check CHANGELOG.md\n</SYSTEM_MESSAGE>",
      },
      { step_index: 10, source: "SYSTEM", type: "CHECKPOINT", status: "DONE" },
      {
        step_index: 11,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: "2026-11-26T01:33:55Z",
        content: "Fixed the typo in README.md and checked CHANGELOG.md.",
      },
      {
        step_index: 12,
        source: "SYSTEM",
        type: "ERROR_MESSAGE",
        status: "ERROR",
        error: "Transient warning",
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");

    const live = transcriptToSubagentEntries(transcript, {
      prompt: "Read README.md and fix the typo",
      finalize: false,
    });
    expect(live.map((entry) => entry.kind)).toEqual([
      "reasoning",
      "tool",
      "tool",
      "tool",
      "tool",
      "tool",
      "tool",
      "user_message",
      "assistant_message",
      "error",
    ]);

    const reasoning = live[0];
    expect(reasoning?.kind === "reasoning" && reasoning.text).toBe(
      "Inspect README.md first and check lines.",
    );
    const readTool = live[1];
    expect(readTool?.kind === "tool" && readTool.toolCall).toMatchObject({
      kind: "read",
      status: "completed",
      data: {
        locations: [{ path: "/project/README.md" }],
        rawOutput: "1: teh readme",
      },
    });
    const editTool = live[2];
    expect(editTool?.kind === "tool" && editTool.toolCall).toMatchObject({
      kind: "edit",
      status: "completed",
      data: {
        locations: [{ path: "/project/README.md" }],
        content: [{ type: "diff", path: "/project/README.md", oldText: "teh", newText: "the" }],
      },
    });
    const execTool = live[3];
    expect(execTool?.kind === "tool" && execTool.toolCall).toMatchObject({
      kind: "execute",
      status: "failed",
      command: "npm test",
      title: "Run tests",
      data: { rawOutput: "Command exited with code 1" },
    });
    const grepTool = live[4];
    expect(grepTool?.kind === "tool" && grepTool.toolCall).toMatchObject({
      kind: "search",
      status: "completed",
      data: {
        rawInput: { query: "marker", pattern: "marker", path: "/project/src" },
        locations: [{ path: "/project/src" }],
      },
    });
    const webSearchTool = live[5];
    expect(webSearchTool?.kind === "tool" && webSearchTool.toolCall).toMatchObject({
      kind: "search",
      title: "Web search",
      status: "completed",
    });
    const pendingFetchLive = live[6];
    expect(pendingFetchLive?.kind === "tool" && pendingFetchLive.toolCall.status).toBe(
      "inProgress",
    );
    const followUpUser = live[7];
    expect(followUpUser?.kind === "user_message" && followUpUser.text).toBe(
      "Also check CHANGELOG.md",
    );
    const assistant = live[8];
    expect(assistant?.kind === "assistant_message" && assistant.text).toBe(
      "Fixed the typo in README.md and checked CHANGELOG.md.",
    );

    const finalized = transcriptToSubagentEntries(transcript, {
      prompt: "Read README.md and fix the typo",
      finalize: true,
    });
    const pendingFetchFinal = finalized[6];
    expect(pendingFetchFinal?.kind === "tool" && pendingFetchFinal.projectedStatus).toBe(
      "interrupted",
    );

    const checkpointMidToolTranscript = [
      {
        step_index: 1,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "read_file", args: { Path: JSON.stringify("/project/a.ts") } }],
      },
      { step_index: 2, source: "SYSTEM", type: "CHECKPOINT", status: "DONE" },
      {
        step_index: 3,
        source: "MODEL",
        type: "GENERIC",
        status: "DONE",
        content: "export const a = 1;",
      },
    ]
      .map((line) => JSON.stringify(line))
      .join("\n");
    const checkpointEntries = transcriptToSubagentEntries(checkpointMidToolTranscript, {
      prompt: "Read a.ts",
    });
    expect(checkpointEntries).toHaveLength(1);
    expect(checkpointEntries[0]?.kind === "tool" && checkpointEntries[0].toolCall).toMatchObject({
      kind: "read",
      status: "completed",
      data: { rawOutput: "export const a = 1;" },
    });
  });

  it.effect(
    "reads detached agy 1.5 and direct childSessionId transcripts via readAntigravitySubagentTranscript",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-transcript-" });
        const write = (segments: ReadonlyArray<string>, body: string) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, body)));
        };

        yield* write(
          [ROOT, ".system_generated", "subagents", `${CHILD}.json`],
          JSON.stringify({ conversationId: CHILD, subagentDescriptor: { role: "Researcher" } }),
        );
        yield* write(
          [CHILD, ".system_generated", "messages", "launch.json"],
          JSON.stringify({
            sender: ROOT,
            content: "Check package.json",
            sourceMetadata: {
              tool: {
                toolCall: {
                  id: "call_sub_1",
                  name: "invoke_subagent",
                  argumentsJson: JSON.stringify({
                    Role: "Researcher",
                    Prompt: "Check package.json",
                  }),
                },
              },
            },
          }),
        );
        yield* write(
          [CHILD, ".system_generated", "logs", "transcript.jsonl"],
          [
            {
              step_index: 0,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "Check package.json",
            },
            {
              step_index: 1,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              thinking: "Reading package.json now.",
              tool_calls: [{ name: "read_file", args: { Path: '"/project/package.json"' } }],
            },
            { step_index: 2, type: "GENERIC", status: "DONE", content: '{"name":"demo"}' },
            {
              step_index: 3,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "Package name is demo.",
            },
          ]
            .map((line) => JSON.stringify(line))
            .join("\n") + "\n",
        );

        const detached = yield* readAntigravitySubagentTranscript({
          profileDirectory: profile,
          rootSessionId: ROOT,
          nativeTaskId: "call_sub_1",
          launch: { title: "Researcher", prompt: "Check package.json" },
          siblings: [],
          finalize: false,
        });
        expect(detached.entries.map((entry) => entry.kind)).toEqual([
          "reasoning",
          "tool",
          "assistant_message",
        ]);
        // A lone child's ids and key already name it, so a sibling appearing later renames nothing.
        expect(detached.entries.every((entry) => entry.childKey === CHILD)).toBe(true);
        expect(detached.entries.every((entry) => entry.itemId.startsWith(`${CHILD}:`))).toBe(true);

        // Direct childSessionId fallback works even when no subagents/ inbox record exists (e.g. swarm worker).
        const direct = yield* readAntigravitySubagentTranscript({
          profileDirectory: profile,
          rootSessionId: ROOT,
          nativeTaskId: "call_swarm_unknown",
          childSessionId: CHILD,
          launch: { title: "@worker", prompt: "Check package.json" },
          siblings: [],
          finalize: true,
        });
        expect(direct.entries.map((entry) => entry.kind)).toEqual([
          "reasoning",
          "tool",
          "assistant_message",
        ]);
      }),
  );
});

describe("Antigravity subagent model attribution", () => {
  const catalog = {
    modelIds: ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"],
    thinkingOption: () => ({ id: "thought_level" }),
  };
  const lines = (steps: ReadonlyArray<Record<string, unknown>>) =>
    steps.map((step) => JSON.stringify(step)).join("\n");
  const level = (value: string) => [{ id: "thought_level", value }];

  it.each([
    ["gemini-4-hydrogen-tiered-high", { model: "gemini-4-hydrogen", options: level("high") }],
    ["gemini-4-neon-xhigh", { model: "gemini-4-neon", options: level("xhigh") }],
    ["gemini-4-neon-HIGH", { model: "gemini-4-neon", options: level("high") }],
    ["gemini-4-carbon", { model: "gemini-4-carbon" }],
    ["gemini-4-neon-next", { model: "gemini-4-neon-next" }],
    ["gemini-4-neon-next-low", { model: "gemini-4-neon-next", options: level("low") }],
    ["gemini-3.8-flash-low", { model: "gemini-3.8-flash", options: level("low") }],
    ["", undefined],
    [null, undefined],
    [42, undefined],
    ["gemini 4 neon (high)", undefined],
    ["x".repeat(129), undefined],
  ])("reads the planner step model %j", (reported, expected) => {
    expect(antigravityExecutedModel(reported, catalog)).toEqual(expected);
  });

  it("labels the level with the child model's own option and drops a level it does not offer", () => {
    const configOptions = [
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-4-neon",
        options: [
          { value: "gemini-4-neon", name: "Gemini 4 Neon" },
          { value: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        ],
      },
      {
        id: "thought_level",
        name: "Thinking",
        category: "thought_level",
        type: "select",
        currentValue: "xhigh",
        options: [
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ],
      },
    ] as const;
    const hydrogen = {
      slug: "gemini-4-hydrogen",
      capabilities: {
        optionDescriptors: [
          {
            id: "hydrogen_thinking",
            label: "Thinking",
            type: "select" as const,
            role: "reasoning" as const,
            options: [
              { id: "low", label: "Low" },
              { id: "high", label: "High" },
            ],
          },
        ],
      },
    };
    const offered = antigravitySubagentModelCatalog(configOptions, [hydrogen]);
    expect(antigravityExecutedModel("gemini-4-hydrogen-tiered-high", offered)).toEqual({
      model: "gemini-4-hydrogen",
      options: [{ id: "hydrogen_thinking", value: "high" }],
    });
    expect(antigravityExecutedModel("gemini-4-hydrogen-xhigh", offered)).toEqual({
      model: "gemini-4-hydrogen",
    });
    // The parent's current model takes its levels from the live session.
    expect(antigravityExecutedModel("gemini-4-neon-xhigh", offered)).toEqual({
      model: "gemini-4-neon",
      options: level("xhigh"),
    });
    expect(antigravityExecutedModel("gemini-4-neon-max", offered)).toEqual({
      model: "gemini-4-neon",
    });
    // A model neither the session nor the provider describes keeps the agent's option ID.
    expect(antigravityExecutedModel("gemini-4-carbon-low", offered)).toEqual({
      model: "gemini-4-carbon",
      options: level("low"),
    });
  });

  it.each([
    [{ TypeName: "image-generator", Role: "Meme Illustrator", Prompt: "Draw" }, null],
    [{ Role: "Researcher", Prompt: "Read", Model: "inherit" }, null],
    [{ Role: "Researcher", Prompt: "Read", Model: " Inherit " }, null],
    [{ Role: "Researcher", Prompt: "Read", Model: "a b" }, null],
    [{ Role: "Researcher", Prompt: "Read", Model: 7 }, null],
    [{ Role: "Researcher", Prompt: "Read", Model: "flash_lite" }, "flash_lite"],
    [
      {
        Subagents: [
          { Role: "A", Prompt: "a", Model: "pro" },
          { Role: "B", Prompt: "b", Model: "pro" },
        ],
      },
      "pro",
    ],
    [
      {
        Subagents: [
          { Role: "A", Prompt: "a", Model: "pro" },
          { Role: "B", Prompt: "b" },
        ],
      },
      null,
    ],
    [{ action: "add", model: "flash" }, null],
  ])("reads the requested model of %j", (input, expected) => {
    expect(antigravityRequestedSubagentModel(input)).toBe(expected);
  });

  it("reads a swarm launch's lowercase model only from swarm calls, validated", () => {
    const call = (title: string, rawInput: unknown, rawOutput?: unknown) =>
      normalizeAntigravityToolCall({
        toolCallId: "call-1",
        kind: "other",
        title,
        status: "completed",
        data: { toolCallId: "call-1", rawInput, ...(rawOutput === undefined ? {} : { rawOutput }) },
      });
    expect(antigravitySwarmAddModel(call("Run swarm", { action: "add", model: "flash" }))).toBe(
      "flash",
    );
    expect(
      antigravitySwarmAddModel(
        call("Run swarm", { action: "add", model: "flash" }, { model: "gemini-4-carbon" }),
      ),
    ).toBe("gemini-4-carbon");
    expect(antigravitySwarmAddModel(call("Run swarm", { action: "add", model: "INHERIT" }))).toBe(
      null,
    );
    expect(antigravitySwarmAddModel(call("Run swarm", { action: "add", model: "a b" }))).toBe(null);
    expect(
      antigravitySwarmAddModel(
        call("Run invoke_subagent", { Role: "R", Prompt: "p", model: "flash" }),
      ),
    ).toBe(null);
  });

  it("keeps steps whose model is not a string and reads a model-only planner step", () => {
    const transcript = lines([
      { step_index: 1, type: "PLANNER_RESPONSE", model: null, content: "Kept." },
      { step_index: 2, type: "PLANNER_RESPONSE", model: { id: "x" }, thinking: "Also kept." },
      { step_index: 3, type: "PLANNER_RESPONSE", model: "gemini-4-hydrogen-tiered-high" },
    ]);
    expect(
      transcriptToSubagentEntries(transcript, { prompt: "launch" }).map((entry) => entry.kind),
    ).toEqual(["assistant_message", "reasoning"]);
    expect(transcriptExecutedModel(transcript, catalog)).toEqual({
      model: "gemini-4-hydrogen",
      options: level("high"),
    });
  });

  it("keeps an orchestrator's planner model through executor steps, even past the tail", () => {
    const planner = {
      step_index: 1,
      type: "PLANNER_RESPONSE",
      model: "gemini-pro-orchestrator-neon-high",
    };
    const executor = { step_index: 2, type: "PLANNER_RESPONSE", model: "gemini-flash-worker-agy" };
    const orchestrator = { model: "gemini-pro-orchestrator-neon", options: level("high") };
    expect(transcriptExecutedModel(lines([planner, executor]), catalog)).toEqual(orchestrator);
    // The planner line scrolled out of the tail; the earlier read's attribution still holds.
    expect(transcriptExecutedModel(lines([executor]), catalog, orchestrator)).toEqual(orchestrator);
    expect(transcriptExecutedModel(lines([executor]), catalog)).toEqual({
      model: "gemini-flash-worker-agy",
    });
  });
});

it.layer(NodeServices.layer)("Antigravity batch model attribution", (it) => {
  const workerOne = "11111111-1111-4000-8000-111111111111";
  const workerTwo = "22222222-2222-4000-8000-222222222222";
  const writeWorker = Effect.fn("writeWorker")(function* (
    profile: string,
    index: 0 | 1,
    model: string | undefined,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const writeFile = (segments: ReadonlyArray<string>, body: string) => {
      const file = path.join(profile, "antigravity-acp", "brain", ...segments);
      return fs
        .makeDirectory(path.dirname(file), { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(file, body)));
    };
    const args = { action: "add", name: "shard", brief: "Inspect", tasks: ["One", "Two"] };
    const convId = index === 0 ? workerOne : workerTwo;
    const name = `shard-${index + 1}`;
    yield* writeFile(
      [ROOT, ".system_generated", "subagents", `${convId}.json`],
      JSON.stringify({
        conversationId: convId,
        subagentDescriptor: { typeName: "self", role: `Swarm Worker (${name})` },
      }),
    );
    yield* writeFile(
      [convId, ".system_generated", "messages", "launch.json"],
      JSON.stringify({
        sender: ROOT,
        content: `Task for ${name}`,
        sourceMetadata: {
          tool: {
            conversationId: ROOT,
            toolCall: { id: "call_batch", name: "swarm", argumentsJson: JSON.stringify(args) },
          },
        },
      }),
    );
    yield* writeFile(
      [convId, ".system_generated", "logs", "transcript.jsonl"],
      `${JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        content: `${name} done`,
        ...(model === undefined ? {} : { model }),
      })}\n`,
    );
  });
  const writeBatch = Effect.fn("writeBatch")(function* (
    models: readonly [string | undefined, string | undefined],
  ) {
    const fs = yield* FileSystem.FileSystem;
    const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-batch-model-" });
    yield* writeWorker(profile, 0, models[0]);
    yield* writeWorker(profile, 1, models[1]);
    return profile;
  });
  const workerThree = "33333333-3333-4000-8000-333333333333";
  const copyWorker = Effect.fn("copyWorker")(function* (profile: string, from: string, to: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const brain = path.join(profile, "antigravity-acp", "brain");
    yield* fs.copy(path.join(brain, from), path.join(brain, to));
    yield* fs.writeFileString(
      path.join(brain, ROOT, ".system_generated", "subagents", `${to}.json`),
      JSON.stringify({ conversationId: to, state: "SUBAGENT_STATE_ALIVE" }),
    );
  });
  const readBatch = (
    profile: string,
    executedModels?: ReadonlyMap<string, { readonly model: string }>,
  ) =>
    readAntigravitySubagentTranscript({
      profileDirectory: profile,
      rootSessionId: ROOT,
      nativeTaskId: "call_batch",
      launch: { title: null, prompt: "Inspect" },
      siblings: [],
      executedModels,
    });

  it.effect("keeps resolved launches and rejects a call that a new sibling also claims", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* writeBatch([undefined, undefined]);
      const launch = (child: string, id: string) =>
        fs.writeFileString(
          path.join(
            profile,
            "antigravity-acp",
            "brain",
            child,
            ".system_generated",
            "messages",
            "launch.json",
          ),
          JSON.stringify({
            sender: ROOT,
            sourceMetadata: { tool: { toolCall: { id, name: "invoke_subagent" } } },
          }),
        );
      const follow = (nativeTaskId: string) =>
        readAntigravitySubagentTranscript({
          profileDirectory: profile,
          rootSessionId: ROOT,
          nativeTaskId,
          launch: { title: null, prompt: "Inspect" },
          siblings: [],
        });
      yield* launch(workerOne, "first");
      yield* launch(workerTwo, "second");
      expect((yield* follow("first")).entries[0]?.childKey).toBe(workerOne);
      expect((yield* follow("second")).entries[0]?.childKey).toBe(workerTwo);
      yield* copyWorker(profile, workerOne, workerThree);
      expect((yield* follow("first")).entries).toEqual([]);
      expect((yield* follow("second")).entries[0]?.childKey).toBe(workerTwo);
    }),
  );

  const inboxOf = (profile: string, child: string) =>
    Effect.map(Path.Path, (path) =>
      path.join(profile, "antigravity-acp", "brain", child, ".system_generated", "messages"),
    );
  const oversizeInbox = Effect.fn("oversizeInbox")(function* (profile: string, child: string) {
    const fs = yield* FileSystem.FileSystem;
    const inbox = yield* inboxOf(profile, child);
    const message = JSON.stringify({ sender: ROOT, content: "x".repeat(950_000) });
    for (let i = 0; i < 9; i++) yield* fs.writeFileString(`${inbox}/extra-${i}.json`, message);
  });

  it.effect("reads no launch inbox again once its child is resolved", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const profile = yield* writeBatch([undefined, undefined]);
      const childrenOf = Effect.map(readBatch(profile), ({ entries }) =>
        [...new Set(entries.map((entry) => entry.childKey))].toSorted(),
      );
      expect(yield* childrenOf).toEqual([workerOne, workerTwo]);

      // Any further read of either inbox would now fail or exceed the budget.
      yield* oversizeInbox(profile, workerOne);
      yield* fs.remove(yield* inboxOf(profile, workerTwo), { recursive: true });
      yield* TestClock.adjust("1 second");
      expect(yield* childrenOf).toEqual([workerOne, workerTwo]);

      // A sibling that cannot be read withdraws nothing already proven, but proves nothing new.
      yield* copyWorker(profile, workerOne, workerThree);
      expect(yield* childrenOf).toEqual([workerOne, workerTwo]);
    }),
  );

  it.effect("retries a failed launch scan at once instead of caching the failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const profile = yield* writeBatch([undefined, undefined]);
      const broken = `${yield* inboxOf(profile, workerTwo)}/partial.json`;
      yield* fs.writeFileString(broken, "{");
      expect((yield* readBatch(profile)).entries).toEqual([]);
      yield* fs.remove(broken);
      expect((yield* readBatch(profile)).entries).not.toEqual([]);
    }),
  );

  it.effect("shares no poll state with another runtime at the same clock time", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const profile = yield* writeBatch([undefined, undefined]);
      expect((yield* readBatch(profile)).entries).not.toEqual([]);
      yield* fs.writeFileString(`${yield* inboxOf(profile, workerOne)}/partial.json`, "{");
      expect((yield* readBatch(profile)).entries).not.toEqual([]);
      const elsewhere = yield* readBatch(profile).pipe(Effect.provide(TestClock.layer()));
      expect(elsewhere.entries).toEqual([]);
    }),
  );

  it.effect("waits a bounded time for a batch worker that has not appeared", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-batch-missing-" });
      const report = Effect.fn(function* (child: string) {
        const inbox = yield* inboxOf(profile, ROOT);
        yield* fs.makeDirectory(inbox, { recursive: true });
        yield* fs.writeFileString(`${inbox}/${child}.json`, JSON.stringify({ sender: child }));
      });
      // Followers and turn settlement must give the same answer.
      const batchActive = Effect.gen(function* () {
        const atWork = yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_batch"],
        });
        const settled = (yield* readBatch(profile)).settled === true;
        expect(settled).toBe(atWork.length === 0);
        return !settled;
      });
      yield* writeWorker(profile, 0, undefined);
      yield* report(workerOne);
      expect(yield* batchActive).toBe(true);
      yield* TestClock.adjust("29 seconds");
      expect(yield* batchActive).toBe(true);
      yield* TestClock.adjust("1 second");
      expect(yield* batchActive).toBe(false);

      // A worker that starts late is still followed, then settles with the batch.
      yield* writeWorker(profile, 1, undefined);
      expect(yield* batchActive).toBe(true);
      yield* report(workerTwo);
      yield* TestClock.adjust("1 second");
      expect(yield* batchActive).toBe(false);
    }),
  );

  it.effect("rejects an incomplete scan when sibling inboxes together exceed the byte budget", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* writeBatch([undefined, undefined]);
      const message = JSON.stringify({ sender: ROOT, content: "x".repeat(900_000) });
      for (const child of [workerOne, workerTwo]) {
        for (let i = 0; i < 5; i++) {
          yield* fs.writeFileString(
            path.join(
              profile,
              "antigravity-acp",
              "brain",
              child,
              ".system_generated",
              "messages",
              `extra-${i}.json`,
            ),
            message,
          );
        }
      }
      expect((yield* readBatch(profile)).entries).toEqual([]);
      expect(
        yield* readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: ["call_batch"],
        }),
      ).toEqual([]);
      const final = yield* readAntigravitySubagentTranscript({
        profileDirectory: profile,
        rootSessionId: ROOT,
        nativeTaskId: "call_batch",
        launch: { title: null, prompt: "Inspect" },
        siblings: [],
        finalize: true,
      });
      expect(final.entries.map((entry) => entry.childKey).sort()).toEqual([workerOne, workerTwo]);
    }),
  );

  it.effect(
    "skips bad reports without holding turns open when the root inbox exceeds its budget",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* writeBatch([undefined, undefined]);
        const inbox = path.join(
          profile,
          "antigravity-acp",
          "brain",
          ROOT,
          ".system_generated",
          "messages",
        );
        yield* fs.makeDirectory(inbox, { recursive: true });
        const active = readAntigravityChildrenAtWork({
          profileDirectory: profile,
          rootSessionId: ROOT,
          toolCallIds: [`swarm:${workerOne}`, `swarm:${workerTwo}`],
        });
        yield* fs.writeFileString(
          path.join(inbox, "report.json"),
          JSON.stringify({ sender: workerOne }),
        );
        yield* fs.symlink(path.join(inbox, "missing"), path.join(inbox, "broken.json"));
        yield* fs.writeFileString(path.join(inbox, "large.json"), "x".repeat(1024 * 1024 + 1));
        expect(yield* active).toEqual([`swarm:${workerTwo}`]);
        const message = JSON.stringify({ sender: workerTwo, content: "x".repeat(950_000) });
        for (let i = 0; i < 9; i++)
          yield* fs.writeFileString(path.join(inbox, `extra-${i}.json`), message);
        expect(yield* active).toEqual([]);
      }),
  );

  it.effect("names one model for a batch only once every child ran on it", () =>
    Effect.gen(function* () {
      const agreed = yield* readBatch(
        yield* writeBatch(["gemini-4-neon-high", "gemini-4-neon-high"]),
      );
      expect(agreed.executedModel).toEqual({
        model: "gemini-4-neon",
        options: [{ id: "thought_level", value: "high" }],
      });

      const mixed = yield* readBatch(
        yield* writeBatch(["gemini-4-neon-high", "gemini-4-hydrogen-tiered-high"]),
      );
      expect(mixed.executedModel).toBeNull();
      expect([...(mixed.executedModels?.keys() ?? [])].toSorted()).toEqual([workerOne, workerTwo]);

      const partial = yield* readBatch(yield* writeBatch(["gemini-4-neon-high", undefined]));
      expect(partial.executedModel).toBeUndefined();
      // A child whose steps carry no model keeps what an earlier read saw.
      const remembered = yield* readBatch(
        yield* writeBatch(["gemini-4-neon", undefined]),
        new Map([[workerTwo, { model: "gemini-4-neon" }]]),
      );
      expect(remembered.executedModel).toEqual({ model: "gemini-4-neon" });
    }),
  );

  it.effect("waits for every launched worker, then takes the label back when one disagrees", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-batch-model-" });
      yield* writeWorker(profile, 0, "gemini-4-neon-high");
      const alone = yield* readBatch(profile);
      expect([...(alone.executedModels?.keys() ?? [])]).toEqual([workerOne]);
      expect(alone.executedModel).toBeUndefined();

      yield* writeWorker(profile, 1, "gemini-4-hydrogen-tiered-high");
      const disagreed = yield* readBatch(profile, alone.executedModels);
      expect(disagreed.executedModel).toBeNull();
    }),
  );

  it.effect(
    "reports settled on readAntigravitySubagentTranscript once every detached child finishes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-settled-" });
        const writeJson = (segments: ReadonlyArray<string>, value: unknown) => {
          const file = path.join(profile, "antigravity-acp", "brain", ...segments);
          return fs
            .makeDirectory(path.dirname(file), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(file, JSON.stringify(value))));
        };

        yield* writeWorker(profile, 0, "gemini-4-hydrogen-tiered-high");
        // An unrelated message without a sender must not break inbox sender inspection.
        yield* writeJson([ROOT, ".system_generated", "messages", "system.json"], {
          content: "system notice",
        });

        // Only 1 of 2 expected workers exists so far -> not settled even after it reports.
        yield* writeJson([ROOT, ".system_generated", "messages", "report-1.json"], {
          sender: workerOne,
        });
        expect((yield* readBatch(profile)).settled).toBeUndefined();

        // Once the second worker exists, it is still working until killed or reported.
        yield* writeWorker(profile, 1, "gemini-4-hydrogen-tiered-high");
        expect((yield* readBatch(profile)).settled).toBeUndefined();
        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_batch"],
          }),
        ).toEqual(["call_batch"]);

        // Killing the remaining worker settles the batch.
        yield* writeJson([ROOT, ".system_generated", "subagents", `${workerTwo}.json`], {
          conversationId: workerTwo,
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (shard-2)" },
          state: "SUBAGENT_STATE_KILLED",
        });
        expect((yield* readBatch(profile)).settled).toBe(true);
        expect(
          yield* readAntigravityChildrenAtWork({
            profileDirectory: profile,
            rootSessionId: ROOT,
            toolCallIds: ["call_batch"],
          }),
        ).toEqual([]);

        // finalize: true skips the live settled probe.
        const finalized = yield* readAntigravitySubagentTranscript({
          profileDirectory: profile,
          rootSessionId: ROOT,
          nativeTaskId: "call_batch",
          launch: { title: null, prompt: "Inspect" },
          siblings: [],
          finalize: true,
        });
        expect(finalized.settled).toBeUndefined();
      }),
  );
});
