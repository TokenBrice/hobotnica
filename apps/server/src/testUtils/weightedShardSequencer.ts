// @effect-diagnostics nodeBuiltinImport:off -- Vitest loads this sequencer from the config,
// outside any Effect runtime, and only needs path.relative.
import * as NodePath from "node:path";

import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

import shardWeights from "./shardWeights.json" with { type: "json" };

// Use the recorded median for new files.
const UNRECORDED_FILE_SECONDS = 0.6;
const FILE_STARTUP_SECONDS = 2;

const recordedSeconds: Readonly<Record<string, number>> = shardWeights;

const compareStrings = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// Include import time (~1/3 of CI shards) in weights; derive identical splits so each file runs once.
export class WeightedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const weighted = files
      .map((spec) => {
        const root = spec.project?.config?.root ?? this.ctx.config.root;
        const key = NodePath.relative(root, spec.moduleId).replaceAll("\\", "/");
        const seconds =
          (FILE_STARTUP_SECONDS + (recordedSeconds[key] ?? UNRECORDED_FILE_SECONDS)) /
          Math.max(1, spec.project?.config?.maxWorkers ?? 1);
        return { spec, key, seconds };
      })
      .toSorted((a, b) => b.seconds - a.seconds || compareStrings(a.key, b.key));

    const loads = Array.from({ length: count }, () => 0);
    const picked: TestSpecification[] = [];
    for (const file of weighted) {
      const least = Math.min(...loads);
      const lightest = loads.indexOf(least);
      loads[lightest] = least + file.seconds;
      if (lightest === index - 1) picked.push(file.spec);
    }
    return picked;
  }

  override async sort(files: TestSpecification[]) {
    const { sequence, cliOptions } = this.ctx.config;
    const cliShuffle = cliOptions?.sequence?.shuffle;
    const shuffleFiles = typeof cliShuffle === "object" ? cliShuffle.files : sequence.shuffle;
    if (!shuffleFiles) return super.sort(files);

    const groups = Map.groupBy(files, (spec) => spec.project.config.sequence.groupOrder);
    return [...groups]
      .sort(([a], [b]) => a - b)
      .flatMap(([, specs]) => {
        specs.sort(
          (a, b) =>
            compareStrings(a.project.name, b.project.name) ||
            compareStrings(a.moduleId, b.moduleId),
        );
        // Use Vitest's seeded Fisher-Yates shuffle within each scheduling group.
        let seed = sequence.seed;
        for (let index = specs.length - 1; index > 0; index--) {
          const sample = Math.sin(seed++) * 10_000;
          const swap = Math.floor((sample - Math.floor(sample)) * (index + 1));
          [specs[index], specs[swap]] = [specs[swap]!, specs[index]!];
        }
        return specs;
      });
  }
}
