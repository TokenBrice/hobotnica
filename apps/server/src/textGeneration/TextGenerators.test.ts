import { it } from "@effect/vitest";
import { ProviderInstanceId, type TextGeneratorConfig } from "@hobotnica/contracts";
import { fromRunner } from "@hobotnica/provider-core/server/textGenerationOperations";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import { expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "./TextGenerators.ts";
import { TEXT_GENERATOR_DRIVERS } from "./textGeneratorDrivers.ts";

const ID = ProviderInstanceId.make("router");

const layer = (generator: Partial<TextGeneratorConfig>) =>
  Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
    Layer.provideMerge(
      ServerSettings.layerTest({
        textGenerators: {
          [ID]: { kind: "openaiCompatible", baseUrl: "https://api.test/v1", ...generator },
        },
      }),
    ),
    Layer.provide(FetchHttpClient.layer),
  );

const request = {
  operation: "generateThreadTitle",
  cwd: "/unused",
  prompt: "Name this thread.",
  outputSchema: Schema.Struct({ title: Schema.String }),
  modelSelection: { instanceId: ID, model: "some/model" },
} as const;

it.effect.each([
  {
    kind: "openaiCompatible",
    baseUrl: "https://api.test/v1/?",
    path: "/v1/chat/completions",
    auth: ["authorization", "Bearer secret"],
    reply: { choices: [{ message: { content: '{"title":"Fix login"}' } }] },
  },
  {
    kind: "anthropic",
    baseUrl: "https://api.test/v1//#",
    path: "/v1/messages",
    auth: ["x-api-key", "secret"],
    reply: {
      content: [
        { type: "thinking", text: null },
        { type: "text", text: null },
        { type: "text", text: '{"title":"Fix login"}' },
      ],
    },
  },
] as const)("$kind generates structured text with its API's request shape", (api) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(`https://api.test${api.path}`);
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get(api.auth[0])).toBe(api.auth[1]);
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("some/model");
      expect(body.messages).toEqual([{ role: "user", content: "Name this thread." }]);
      return Response.json(api.reply);
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ kind: api.kind, baseUrl: api.baseUrl, apiKey: "secret" })),
    );
    const run = yield* generators.runner(ID);
    expect(run).toBeDefined();
    const result = yield* run!(request).pipe(
      Effect.provideService(FetchHttpClient.Fetch, upstream),
    );
    expect(result).toEqual({ title: "Fix login" });
    expect(yield* generators.runner(ProviderInstanceId.make("codex"))).toBeUndefined();

    upstream.mockResolvedValueOnce(
      Response.json({ error: { message: "Incorrect API key provided: secret" } }, { status: 401 }),
    );
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toMatch(/rejected the API key\.$/);
  }),
);

it.effect("a turned-off text generator fails instead of calling its API", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ enabled: false, label: "OpenRouter" })),
    );
    const run = yield* generators.runner(ID);
    const failure = yield* Effect.flip(
      run!(request).pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(failure.detail).toBe("OpenRouter is off. Turn it on in Settings → Providers & Auth.");
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect.each(["not-a-valid-url", "file:///etc/passwd", "ftp://api.test/v1"] as const)(
  "rejects invalid or non-HTTP base URL %s as a typed error instead of a defect",
  (badBaseUrl) =>
    Effect.gen(function* () {
      const upstream = vi.fn<typeof fetch>();
      for (const driver of [
        TEXT_GENERATOR_DRIVERS.openaiCompatible,
        TEXT_GENERATOR_DRIVERS.anthropic,
      ]) {
        const failure = yield* Effect.flip(
          driver
            .generate(
              { baseUrl: badBaseUrl, apiKey: "secret", label: "CustomAPI" },
              "some/model",
              "Hello",
            )
            .pipe(
              Effect.provide(FetchHttpClient.layer),
              Effect.provideService(FetchHttpClient.Fetch, upstream),
            ),
        );
        expect(failure._tag).toBe("TextGeneratorRequestError");
      }
      expect(upstream).not.toHaveBeenCalled();
    }),
);

it.effect("surfaces settings read errors instead of returning undefined", () =>
  Effect.gen(function* () {
    const failingLayer = Layer.effect(TextGenerators.TextGenerators, TextGenerators.make).pipe(
      Layer.provide(
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.fail(new Error("disk unreadable") as never),
        }),
      ),
      Layer.provide(FetchHttpClient.layer),
    );
    const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(failingLayer));
    const error = yield* Effect.flip(generators.runner(ID));
    expect(error._tag).toBe("TextGeneratorRequestError");
    expect(error.detail).toContain("Couldn't read");
  }),
);

const cleanup = {
  cwd: "/unused",
  transcript: "um hello there",
  modelSelection: request.modelSelection,
};

it.effect("splits transcript cleanup into instructions and data with deterministic tuning", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: expect.stringContaining("Edit the transcript only.") },
          { role: "user", content: "<transcript>um hello there</transcript>" },
        ],
      });
      return Response.json({ choices: [{ message: { content: '{"text":"Hello there."}' } }] });
    });
    const generators = yield* TextGenerators.TextGenerators.pipe(Effect.provide(layer({})));
    const generation = fromRunner("Test", (yield* generators.runner(ID))!);
    const result = yield* generation
      .cleanTranscript(cleanup)
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect(result).toEqual({ text: "Hello there." });
    expect(upstream).toHaveBeenCalledOnce();
  }),
);

it.effect("forwards the response timeout to the driver", () =>
  Effect.gen(function* () {
    const generators = yield* TextGenerators.TextGenerators.pipe(
      Effect.provide(layer({ label: "Router" })),
    );
    const run = yield* generators.runner(ID);
    const pending = yield* run!({ ...request, responseTimeout: "4 seconds" }).pipe(
      Effect.provideService(FetchHttpClient.Fetch, () => new Promise<Response>(() => {})),
      Effect.flip,
      Effect.forkChild,
    );
    yield* TestClock.adjust("4 seconds");
    expect((yield* Fiber.join(pending)).detail).toBe("Router took too long to respond.");
  }),
);
