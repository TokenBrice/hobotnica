/** Projection helpers, split by concern; import them from here outside these modules. */
export * from "./types.ts";
export * from "./codecs.ts";
export * from "./sqlUpsert.ts";
export * from "./handoffCompaction.ts";
export * from "./shellProjection.ts";
export * from "./timelineVisibility.ts";
export { normalizeLegacyRollback } from "@hobotnica/shared/orchestrationV2RunMerge";
