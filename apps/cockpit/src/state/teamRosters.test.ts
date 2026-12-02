import { expect, it } from "vite-plus/test";

import { type RosterDraft, validateRosterDraft } from "./teamRosters.ts";

const draft = (count: number, wakePolicy?: RosterDraft["wakePolicy"]): RosterDraft => ({
  id: "review",
  idTouched: true,
  name: "Review",
  keywordsText: "review",
  maxParallelText: "",
  seats: [{ id: "seat", count }],
  ...(wakePolicy === undefined ? {} : { wakePolicy }),
});

it("allows waking after each seat only up to twenty seats, as the server does", () => {
  expect(validateRosterDraft(draft(20, "each"), [])).toBeNull();
  expect(validateRosterDraft(draft(21, "each"), [])).toBe(
    "Waking after each seat allows at most 20 seats.",
  );
  expect(validateRosterDraft(draft(100, "all_settled"), [])).toBeNull();
});
