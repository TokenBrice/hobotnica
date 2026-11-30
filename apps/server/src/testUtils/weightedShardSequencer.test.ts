import { expect, it, vi } from "vite-plus/test";
import type { TestSpecification } from "vite-plus/test/node";
import { WeightedShardSequencer } from "./weightedShardSequencer.ts";

vi.mock("./shardWeights.json", () => ({
  default: { "heavy.test.ts": 4, "below.test.ts": 0.5, "above.test.ts": 0.7 },
}));

function shard(files: string[], index: number, count: number) {
  const root = import.meta.dirname;
  const context = { config: { root, shard: { index, count } } };
  const specs = files.map((file) => ({ moduleId: `${root}/${file}` }) as TestSpecification);
  return new WeightedShardSequencer(
    context as ConstructorParameters<typeof WeightedShardSequencer>[0],
  )
    .shard(specs)
    .then((picked) => picked.map((spec) => spec.moduleId.slice(root.length + 1)));
}

it("assigns every file exactly once across four shards regardless of discovery order", async () => {
  const files = [
    "heavy.test.ts",
    "above.test.ts",
    "below.test.ts",
    "a.test.ts",
    "b.test.ts",
    "c.test.ts",
    "d.test.ts",
  ];
  const indices = [1, 2, 3, 4];
  const forward = await Promise.all(indices.map((index) => shard(files, index, 4)));
  const reversed = await Promise.all(
    indices.toReversed().map((index) => shard(files.toReversed(), index, 4)),
  );

  expect(forward.flat().sort()).toEqual(files.toSorted());
  expect(forward).toEqual(reversed.toReversed());
});

it("balances startup time when several small files would otherwise land together", async () => {
  const files = ["heavy.test.ts", "a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "e.test.ts"];
  expect(await shard(files, 1, 2)).toEqual(["heavy.test.ts", "d.test.ts"]);
  expect(await shard(files, 2, 2)).toEqual(["a.test.ts", "b.test.ts", "c.test.ts", "e.test.ts"]);
});

it("uses the default weight for files missing from the timing table", async () => {
  expect(await shard(["below.test.ts", "unknown.test.ts", "above.test.ts"], 1, 1)).toEqual([
    "above.test.ts",
    "unknown.test.ts",
    "below.test.ts",
  ]);
});
