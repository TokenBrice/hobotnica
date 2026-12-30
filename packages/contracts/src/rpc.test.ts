import { describe, expect, it } from "vite-plus/test";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { AssetCreateUrlResult, AttachmentCreateUploadUrlResult } from "./assets.ts";
import { ORCHESTRATION_V2_WS_METHODS } from "./orchestrationV2.ts";
import { WS_METHODS, WsRpcGroup } from "./rpc.ts";

describe("WebSocket RPC contracts", () => {
  it("only accepts asset and upload URLs on their own server routes", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const decodeUpload = Schema.decodeUnknownExit(AttachmentCreateUploadUrlResult);
    const expiresAt = 10_000;

    expect(
      Exit.isSuccess(
        decodeAsset({ relativeUrl: "/api/assets/token.sig/my%20file.png", expiresAt }),
      ),
    ).toBe(true);
    expect(
      Exit.isSuccess(
        decodeUpload({
          relativeUrl: "/api/attachments/upload/token.sig",
          expiresAt,
          attachmentId: "attachment",
        }),
      ),
    ).toBe(true);

    for (const relativeUrl of [
      "data:text/plain,hello",
      "file:///tmp/document",
      "https://other.example/document",
      "//other.example/document",
      "/api/assets/token/../../../other",
    ]) {
      expect(Exit.isFailure(decodeAsset({ relativeUrl, expiresAt }))).toBe(true);
      expect(
        Exit.isFailure(decodeUpload({ relativeUrl, expiresAt, attachmentId: "attachment" })),
      ).toBe(true);
    }
  });

  it("rejects asset file names that decode to a separator, NUL, or control character", () => {
    const decodeAsset = Schema.decodeUnknownExit(AssetCreateUrlResult);
    const accepts = (fileName: string) =>
      Exit.isSuccess(
        decodeAsset({ relativeUrl: `/api/assets/token.sig/${fileName}`, expiresAt: 10_000 }),
      );

    for (const fileName of ["r%C3%A9sum%C3%A9.pdf", "100%25.png", "a%2Eb.png", "...png"]) {
      expect(accepts(fileName)).toBe(true);
    }
    for (const fileName of [
      "..%2fetc",
      "..%2Fetc",
      "a%5cb",
      "a%5Cb",
      "a%00.png",
      "file\u0000.png",
      "file\u0085.png",
      "%2e%2E",
    ]) {
      expect(accepts(fileName)).toBe(false);
    }
  });

  it("rejects retired guest and server-internal commands sent to dispatchCommand", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    for (const rejected of [
      {
        type: "runtime-request.delivery.fail",
        commandId: "forged-delivery-failure",
        threadId: "thread-1",
        requestId: "req-1",
      },
      {
        type: "thread.guest-share.close",
        commandId: "guest-close-1",
        threadId: "thread-1",
      },
      {
        type: "thread.guest-message.dismiss",
        commandId: "guest-dismiss-1",
        threadId: "thread-1",
        guestMessageId: "guest-msg-1",
      },
      {
        type: "prepared-run.fail",
        commandId: "prep-fail-1",
        threadId: "thread-1",
        runId: "run-1",
        failure: { message: "boom" },
      },
    ]) {
      expect(Exit.isFailure(decode(rejected))).toBe(true);
    }
    expect(
      Exit.isSuccess(
        decode({
          type: "thread.active.reorder",
          commandId: "reorder-1",
          threadId: "thread-1",
          orderKey: "a0",
        }),
      ),
    ).toBe(true);
  });

  it("rejects removed thread.archive and thread.unarchive commands", () => {
    const dispatchCommand = WsRpcGroup.requests.get(ORCHESTRATION_V2_WS_METHODS.dispatchCommand);
    if (dispatchCommand === undefined) throw new Error("dispatchCommand is not registered");
    const decode = Schema.decodeUnknownExit(dispatchCommand.payloadSchema);

    expect(
      Exit.isFailure(
        decode({
          type: "thread.archive",
          commandId: "archive-1",
          threadId: "thread-1",
        }),
      ),
    ).toBe(true);
    expect(
      Exit.isFailure(
        decode({
          type: "thread.unarchive",
          commandId: "unarchive-1",
          threadId: "thread-1",
        }),
      ),
    ).toBe(true);
  });

  it("redacts malformed private answers in RPC decode errors", () => {
    const rpc = WsRpcGroup.requests.get(WS_METHODS.secretsAnswerRequest);
    if (rpc === undefined) throw new Error("Secret answer RPC is not registered");
    const decode = Schema.decodeUnknownSync(Schema.toCodecJson(rpc.payloadSchema));
    const reference = { provider: "vault", reference: "op://private/path" };
    for (const answer of [
      { type: "reference", reference, references: { first: reference } },
      { type: "save", secret: { value: "private-secret" } },
    ]) {
      expect(() => decode({ threadId: "thread-1", turnItemId: "item-1", answer })).toThrow(
        /^Invalid secret request answer\.$/,
      );
    }
  });

  it("mounts shell.openExternal with bounded url payload", () => {
    const openExternal = WsRpcGroup.requests.get(WS_METHODS.shellOpenExternal);
    if (openExternal === undefined) throw new Error("shell.openExternal is not registered");
    const decode = Schema.decodeUnknownExit(openExternal.payloadSchema);

    expect(Exit.isSuccess(decode({ url: "https://example.com" }))).toBe(true);
    expect(Exit.isSuccess(decode({ url: "https://example.com/" + "a".repeat(8172) }))).toBe(true);
    expect(Exit.isFailure(decode({ url: "https://example.com/" + "a".repeat(8173) }))).toBe(true);
    expect(Exit.isFailure(decode({}))).toBe(true);
  });
});
