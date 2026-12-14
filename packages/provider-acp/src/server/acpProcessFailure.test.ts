import * as EffectAcpErrors from "effect-acp/errors";
import { describe, expect, it } from "vite-plus/test";

import { acpProcessFailure, acpTransportFailure } from "./acpProcessFailure.ts";

describe("acpProcessFailure", () => {
  it("reports a lost process, pipe, or spawn as one transport failure", () => {
    for (const cause of [
      new EffectAcpErrors.AcpProcessExitedError({ code: 1 }),
      new EffectAcpErrors.AcpInputStreamEndedError(),
      new EffectAcpErrors.AcpTransportError({ operation: "call-rpc", cause: "EPIPE" }),
      new EffectAcpErrors.AcpSpawnError({ command: "agent", cause: "ENOENT" }),
    ]) {
      expect(acpProcessFailure(cause), cause._tag).toEqual(acpTransportFailure(cause));
      expect(acpProcessFailure(cause)?.class, cause._tag).toBe("transport_error");
    }
  });

  it("leaves an agent's own error to the flavor", () => {
    const answered = new EffectAcpErrors.AcpRequestError({ code: -32603, errorMessage: "boom" });
    expect(acpProcessFailure(answered)).toBeUndefined();
    expect(acpProcessFailure(new Error("other"))).toBeUndefined();
  });
});
