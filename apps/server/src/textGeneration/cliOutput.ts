import { TextGenerationError } from "@hobotnica/contracts";
import { collectUint8StreamText } from "@hobotnica/provider-core/server/collectStreamText";
import { normalizeCliError } from "@hobotnica/provider-core/server/textGenerationUtils";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

export const MAX_CLI_OUTPUT_BYTES = 8 * 1024 * 1024;
const DIAGNOSTIC_BYTES = 4096;

export const collectCliOutput = <E>(
  operation: string,
  stream: Stream.Stream<Uint8Array, E>,
  label: string,
) =>
  collectUint8StreamText({ stream, maxBytes: MAX_CLI_OUTPUT_BYTES }).pipe(
    Effect.mapError(
      (cause) => new TextGenerationError({ operation, detail: `Failed to read ${label}.`, cause }),
    ),
    Effect.filterOrFail(
      (output) => !output.truncated,
      () =>
        new TextGenerationError({
          operation,
          detail: `${label} exceeded ${MAX_CLI_OUTPUT_BYTES} bytes.`,
        }),
    ),
    Effect.map((output) => output.text),
  );

export const collectCliDiagnostic = <E>(
  cli: string,
  operation: string,
  stream: Stream.Stream<Uint8Array, E>,
) =>
  stream.pipe(
    Stream.runFold(
      () => Buffer.alloc(0),
      (tail, chunk) => {
        const keep = Math.max(0, DIAGNOSTIC_BYTES - chunk.byteLength);
        return Buffer.concat([
          tail.subarray(Math.max(0, tail.length - keep)),
          chunk.subarray(-DIAGNOSTIC_BYTES),
        ]);
      },
    ),
    Effect.map((tail) => tail.toString("utf8")),
    Effect.mapError((cause) =>
      normalizeCliError(cli, operation, cause, "Failed to collect process output"),
    ),
  );

export const diagnosticTail = (message: string) =>
  Buffer.from(message).subarray(-DIAGNOSTIC_BYTES).toString("utf8");
