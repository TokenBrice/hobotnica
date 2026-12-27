import { expect, it } from "vite-plus/test";

import { testWorkerLimit } from "./workerLimit.ts";

it("caps workers at 8 from 16 cores and keeps Vitest's default below that", () => {
  expect(testWorkerLimit(8)).toEqual({});
  expect(testWorkerLimit(15)).toEqual({});
  expect(testWorkerLimit(16)).toEqual({ maxWorkers: 8 });
  expect(testWorkerLimit(32)).toEqual({ maxWorkers: 8 });
});
