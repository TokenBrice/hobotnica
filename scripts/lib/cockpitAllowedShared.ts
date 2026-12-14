/** Effect-free `packages/shared/src` modules the cockpit may import at runtime; lint and smoke:artifact both enforce it. */
export const COCKPIT_ALLOWED_SHARED_SOURCES = [
  "composerTrigger.ts",
  "delegatedTaskLifecycle.ts",
  "hobotnicaMcpToolPresentation.ts",
  "mcpIdentity.ts",
  "orchestrationV2DedupedBodies.ts",
  "orchestrationV2RunMerge.ts",
  "orchestrationV2Timeline.ts",
  "orchestrationV2Transfer.ts",
  "pinOrderKey.ts",
  "rosterMatch.ts",
  "usageWindows.ts",
  "wireConstants.ts",
] as const;

export const cockpitAllowedSharedSpecifiers = COCKPIT_ALLOWED_SHARED_SOURCES.map(
  (source) => `@hobotnica/shared/${source.replace(/\.ts$/u, "")}`,
);
