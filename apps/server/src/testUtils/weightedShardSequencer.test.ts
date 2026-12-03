import { expect, it, vi } from "vite-plus/test";
import type { TestSpecification } from "vite-plus/test/node";
import { WeightedShardSequencer } from "./weightedShardSequencer.ts";

vi.mock("./shardWeights.json", () => ({
  default: {
    "heavy.test.ts": 4,
    "medium.test.ts": 1.5,
    "below.test.ts": 0.5,
    "above.test.ts": 0.7,
  },
}));

const root = import.meta.dirname;
const spec = (file: string, maxWorkers = 1, groupOrder = 1, name = "parallel") =>
  ({
    moduleId: `${root}/${file}`,
    project: { name, config: { root, maxWorkers, sequence: { groupOrder } } },
  }) as TestSpecification;

function sequencer(config: object) {
  return new WeightedShardSequencer({
    config: { root, ...config },
  } as ConstructorParameters<typeof WeightedShardSequencer>[0]);
}

function shard(files: TestSpecification[], index: number, count: number) {
  return sequencer({ shard: { index, count } })
    .shard(files)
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
  const specs = files.map((file, index) => spec(file, (index % 2) + 1));
  const forward = await Promise.all(indices.map((index) => shard(specs, index, 4)));
  const reversed = await Promise.all(
    indices.toReversed().map((index) => shard(specs.toReversed(), index, 4)),
  );

  expect(forward.flat().sort()).toEqual(files.toSorted());
  expect(forward).toEqual(reversed.toReversed());
});

it("balances startup time when several small files would otherwise land together", async () => {
  const files = [
    "heavy.test.ts",
    "a.test.ts",
    "b.test.ts",
    "c.test.ts",
    "d.test.ts",
    "e.test.ts",
  ].map((file) => spec(file));
  expect(await shard(files, 1, 2)).toEqual(["heavy.test.ts", "d.test.ts"]);
  expect(await shard(files, 2, 2)).toEqual(["a.test.ts", "b.test.ts", "c.test.ts", "e.test.ts"]);
});

it("uses the default weight for files missing from the timing table", async () => {
  const files = ["below.test.ts", "unknown.test.ts", "above.test.ts"].map((file) => spec(file));
  expect(await shard(files, 1, 1)).toEqual(["above.test.ts", "unknown.test.ts", "below.test.ts"]);
});

it("scales startup and duration by the resolved project worker count", async () => {
  const serial = spec("medium.test.ts", 1, 2, "serial");
  const files = (workers: number) => [spec("heavy.test.ts", workers), serial];

  expect(await shard(files(1), 1, 2)).toEqual(["heavy.test.ts"]);
  expect(await shard(files(2), 1, 2)).toEqual(["medium.test.ts"]);
});

it("shuffles reproducibly by seed while preserving group order", async () => {
  const files = [
    spec("a.test.ts", 1, 2, "serial"),
    spec("a.test.ts"),
    spec("b.test.ts"),
    spec("c.test.ts"),
    spec("d.test.ts"),
    spec("b.test.ts", 1, 2, "transfer"),
  ];
  const shuffled = (seed: number, specs = files) =>
    sequencer({ sequence: { shuffle: true, seed } }).sort(specs);
  const first = await shuffled(1);
  const second = await shuffled(2);

  expect(first).toEqual(await shuffled(1, files.toReversed()));
  expect(first).toEqual(
    await sequencer({
      sequence: { shuffle: false, seed: 1 },
      cliOptions: { sequence: { shuffle: { files: true } } },
    }).sort(files),
  );
  expect(first).not.toEqual(second);
  for (const order of [first, second]) {
    expect(new Set(order)).toEqual(new Set(files));
    expect(order.map((entry) => entry.project.config.sequence.groupOrder)).toEqual([
      1, 1, 1, 1, 2, 2,
    ]);
  }
});
