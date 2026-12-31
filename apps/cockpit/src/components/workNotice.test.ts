import type { WireOrchestrationV2Notification } from "@hobotnica/contracts/cockpitWireTypes";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { getT, resetI18nForTest, setLanguage } from "../i18n/index.ts";
import {
  displayWorkNotice,
  noticeThreadId,
  noticeThreadIds,
  threadWatchKind,
  threadWatchWakeGroup,
} from "./workNotice.ts";

type WatchSource = Extract<
  WireOrchestrationV2Notification["source"],
  { readonly kind: "thread_watch" }
>;

const settled: WatchSource = {
  kind: "thread_watch",
  watchId: "watch-1",
  targetThreadId: "target-1",
  eventKind: "settled",
};
const blocked: WatchSource = { ...settled, eventKind: "blocked", requestId: "request-1" };
const notice = (source: WatchSource, summary: string) =>
  displayWorkNotice({ source, summary, outcome: "unknown" }, getT("timeline"));

describe("thread_watch notices", () => {
  afterEach(() => resetI18nForTest());

  it("links the watched thread, and the first one of a wake group", () => {
    expect(noticeThreadId({ source: settled })).toBe("target-1");
    expect(noticeThreadId({ source: blocked })).toBe("target-1");
    expect(
      noticeThreadId({ source: { ...settled, targetThreadIds: ["target-1", "target-2"] } }),
    ).toBe("target-1");
    expect(noticeThreadId({ source: { kind: "system" } })).toBeNull();
  });

  it("lists every thread a notice names once", () => {
    const ids = (source: WireOrchestrationV2Notification["source"]) => noticeThreadIds({ source });
    expect(ids(settled)).toEqual(["target-1"]);
    expect(
      ids({ ...settled, targetThreadIds: ["target-1", "target-2", "", "target-3", "target-2"] }),
    ).toEqual(["target-1", "target-2", "target-3"]);
    expect(ids({ kind: "subagent", childThreadId: "child-1" })).toEqual(["child-1"]);
    expect(ids({ kind: "subagent" })).toEqual([]);
    expect(ids({ kind: "system" })).toEqual([]);
  });

  it("reads the wake group only from a thread watch that names one", () => {
    expect(threadWatchWakeGroup({ source: { ...settled, wakeGroup: "phase-1" } })).toBe("phase-1");
    expect(threadWatchWakeGroup({ source: settled })).toBeNull();
    expect(threadWatchWakeGroup({ source: { kind: "system" } })).toBeNull();
  });

  it("names what each wake reports", () => {
    const kind = (
      source: WireOrchestrationV2Notification["source"],
      summary: string,
      outcome: WireOrchestrationV2Notification["outcome"] = "completed",
    ) => threadWatchKind({ source, summary, outcome });
    expect(
      kind({ ...blocked, requestKind: "user_input" }, 'Thread "A" has a question', "updated"),
    ).toBe("question");
    expect(kind({ ...blocked, requestKind: "command" }, 'Thread "A" needs approval')).toBe(
      "approval",
    );
    expect(kind({ ...blocked, requestKind: "auth_refresh" }, 'Thread "A" needs sign-in')).toBe(
      "sign_in",
    );
    // A wake stored without its request kind still says it in the summary.
    expect(kind(blocked, 'Thread "A" has a question')).toBe("question");
    expect(kind(blocked, 'Thread "A" needs sign-in')).toBe("sign_in");

    expect(kind(settled, 'Thread "It failed" completed')).toBe("completed");
    expect(kind(settled, 'Thread "A" failed', "failed")).toBe("failed");
    expect(kind(settled, 'Thread "A" interrupted', "cancelled")).toBe("interrupted");
    expect(kind(settled, 'Thread "A" cancelled', "cancelled")).toBe("cancelled");
    // Several runs of one thread share "settled", so only the outcome shows a failure.
    expect(kind(settled, 'Thread "A" settled')).toBe("settled");
    expect(kind(settled, 'Thread "A" settled', "failed")).toBe("failed");
    expect(kind(settled, 'Thread "A" settled', "cancelled")).toBe("cancelled");

    expect(
      kind(
        { ...settled, targetThreadIds: ["target-1", "target-2"] },
        "2 watched threads settled",
        "failed",
      ),
    ).toBe("group");
    expect(kind(settled, "3 watched threads settled")).toBe("group");
    expect(kind(settled, "1 watched threads settled")).toBe("settled");
    expect(kind({ kind: "subagent" }, 'Subagent "A" failed', "failed")).toBeNull();
  });

  it("shows the server's summary in English", () => {
    expect(notice(settled, 'Thread "Audit" completed')).toBe('Thread "Audit" completed');
    expect(notice({ ...blocked, requestKind: "user_input" }, 'Thread "Audit" has a question')).toBe(
      'Thread "Audit" has a question',
    );
  });

  it("translates each settled outcome and keeps the thread title", async () => {
    await setLanguage("sr-Cyrl");
    expect(notice(settled, 'Thread "Fix "A" failed" completed')).toBe(
      'Нит „Fix "A" failed“ је завршена',
    );
    expect(notice(settled, 'Thread "Audit" failed')).toBe("Нит „Audit“ није успела");
    expect(notice(settled, 'Thread "Audit" interrupted')).toBe("Нит „Audit“ је прекинута");
    expect(notice(settled, 'Thread "Audit" cancelled')).toBe("Нит „Audit“ је отказана");
    expect(notice(settled, 'Thread "Audit" settled')).toBe("Нит „Audit“ је окончала рад");
  });

  it("tells a blocked question from an approval and a sign-in", async () => {
    await setLanguage("sr-Cyrl");
    expect(notice({ ...blocked, requestKind: "user_input" }, 'Thread "Audit" has a question')).toBe(
      "Нит „Audit“ има питање",
    );
    expect(notice({ ...blocked, requestKind: "command" }, 'Thread "Audit" needs approval')).toBe(
      "Нит „Audit“ чека одобрење",
    );
    expect(
      notice({ ...blocked, requestKind: "auth_refresh" }, 'Thread "Audit" needs sign-in'),
    ).toBe("Нит „Audit“ чека пријаву");
  });

  it("counts the threads of a wake group with Serbian plural forms", async () => {
    await setLanguage("sr-Cyrl");
    const group = (count: number) =>
      notice(
        {
          ...settled,
          targetThreadIds: Array.from({ length: count }, (_, index) => `target-${index + 1}`),
        },
        `${count} watched threads settled`,
      );
    expect(group(2)).toBe("2 праћене нити су окончале рад");
    expect(group(5)).toBe("5 праћених нити је окончало рад");
    expect(group(21)).toBe("21 праћена нит је окончала рад");
  });

  it("reads a group of one in either number the server may have written", async () => {
    expect(notice(settled, "1 watched thread settled")).toBe("1 watched thread settled");
    await setLanguage("sr-Cyrl");
    for (const summary of ["1 watched thread settled", "1 watched threads settled"]) {
      expect(notice(settled, summary)).toBe("1 праћена нит је окончала рад");
    }
  });

  it("leaves a summary that does not fit the event as the server wrote it", async () => {
    await setLanguage("sr-Cyrl");
    expect(notice(blocked, 'Thread "Audit" completed')).toBe('Thread "Audit" completed');
    expect(notice(settled, "Something else")).toBe("Something else");
  });
});
