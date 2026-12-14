import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";
import { makeProviderFailure } from "@hobotnica/provider-core/server/failure";

const isAcpProcessError = Schema.is(
  Schema.Union([
    EffectAcpErrors.AcpSpawnError,
    EffectAcpErrors.AcpProcessExitedError,
    EffectAcpErrors.AcpTransportError,
    EffectAcpErrors.AcpInputStreamEndedError,
  ]),
);

/** A turn the agent's lost process or pipe ended. */
export const acpTransportFailure = (cause?: unknown, retryable?: boolean) =>
  makeProviderFailure({
    ...(cause === undefined ? {} : { cause }),
    class: "transport_error",
    ...(retryable === undefined ? {} : { retryable }),
  });

/**
 * Every ACP driver reports a process, EOF, or transport failure the same way, whether a prompt,
 * the runtime's termination, or a flavor's own classifier saw it. Anything else is undefined.
 */
export const acpProcessFailure = (cause: unknown) =>
  isAcpProcessError(cause) ? acpTransportFailure(cause) : undefined;
