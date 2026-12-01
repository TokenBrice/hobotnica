// @effect-diagnostics nodeBuiltinImport:off - Directory names use a synchronous digest of the authenticated identifier.
import * as NodeCrypto from "node:crypto";

export const browserArtifactThreadDirectoryName = (threadId: string) =>
  `t-${NodeCrypto.createHash("sha256").update(threadId).digest("hex")}`;

export const isBrowserArtifactThreadDirectoryName = (name: string) => /^t-[a-f0-9]{64}$/.test(name);
