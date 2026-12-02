// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect FileSystem does not expose O_NOFOLLOW or descriptor chmod.
import * as NodeFS from "node:fs";

import { writePrivateFileAtomically as writePrivateFile } from "@hobotnica/shared/privateFile";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export class PrivateFileError extends Schema.TaggedError<PrivateFileError>()("PrivateFileError", {
  reason: Schema.Literals(["missing", "unsafe", "too_large", "write_failed"]),
}) {}

const isPrivateFileError = Schema.is(PrivateFileError);

export const readOwnedFile = Effect.fn("PrivateFile.readOwned")(function* (
  path: string,
  uid: number,
  maxBytes: number,
) {
  return yield* Effect.tryPromise({
    try: async () => {
      const file = await NodeFS.promises.open(
        path,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | NodeFS.constants.O_NONBLOCK,
      );
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.uid !== uid) throw new PrivateFileError({ reason: "unsafe" });
        if (stat.size > maxBytes) throw new PrivateFileError({ reason: "too_large" });
        const buffer = Buffer.alloc(maxBytes + 1);
        let length = 0;
        while (length < buffer.length) {
          const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        if (length > maxBytes) throw new PrivateFileError({ reason: "too_large" });
        return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, length));
      } finally {
        await file.close();
      }
    },
    catch: (error) =>
      isPrivateFileError(error)
        ? error
        : new PrivateFileError({
            reason: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unsafe",
          }),
  });
});

export const writePrivateFileAtomically = (path: string, contents: string) =>
  writePrivateFile(path, contents).pipe(
    Effect.mapError(() => new PrivateFileError({ reason: "write_failed" })),
  );
