import { expect, it } from "@effect/vitest";
import { fakeSourceControlDriverInstance } from "@hobotnica/source-control-testing/fakeSourceControlDriver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClientRequest, HttpClientResponse } from "effect/http";

import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  sourceControlMediaResponse,
  SVG_CONTENT_SECURITY_POLICY,
} from "./sourceControlMediaResponse.ts";

const url = "https://github.com/owner/repo/blob/main/docs/shot.png";

it.effect.each([
  ["image/svg+xml", SVG_CONTENT_SECURITY_POLICY],
  ["image/foo+xml; charset=utf-8", SVG_CONTENT_SECURITY_POLICY],
  ["image/png", undefined],
] as const)("sandboxes %s when it renders as a document", ([contentType, policy]) => {
  const media = sourceControlDefinitions.mediaUrl(url)!;
  return Effect.gen(function* () {
    const response = yield* sourceControlMediaResponse(
      { url, cwd: "/repo", repository: "owner/repo", expiresAt: 60_000 },
      {},
    );
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe(contentType.split(";")[0]);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["content-security-policy"]).toBe(policy);
  }).pipe(
    Effect.provide(
      Layer.merge(
        Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
        Layer.succeed(BuiltInDrivers.SourceControlDrivers, [
          {
            driver: { kind: media.definition.kind, definition: media.definition },
            instance: fakeSourceControlDriverInstance(media.definition.kind, {
              pullRequests: null,
              fetchMedia: (request) =>
                Effect.succeed(
                  HttpClientResponse.fromWeb(
                    HttpClientRequest.get(request.url),
                    new Response("<x/>", { headers: { "content-type": contentType } }),
                  ),
                ),
            }),
          },
        ]),
      ),
    ),
  );
});
