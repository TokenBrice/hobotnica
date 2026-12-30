import type { TextGeneratorKind } from "@hobotnica/contracts";
import * as ByteSize from "effect/ByteSize";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpClient,
  type HttpClientError,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

/** Where a text generator is reached, with its key already read from wherever settings keep it. */
export interface TextGeneratorConnection {
  readonly baseUrl: string;
  readonly apiKey: string;
  /** Names the generator in errors, such as its label or host. */
  readonly label: string;
}

/** Why a model API call failed, worded for the person who configured it. */
export class TextGeneratorRequestError extends Schema.TaggedError<TextGeneratorRequestError>()(
  "TextGeneratorRequestError",
  {
    detail: Schema.String,
    /** The HTTP status, when the API answered with an error. */
    status: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

class TextGeneratorResponseTooLargeError extends Schema.TaggedError<TextGeneratorResponseTooLargeError>()(
  "TextGeneratorResponseTooLargeError",
  { label: Schema.String, limitBytes: Schema.Number },
) {
  get detail(): string {
    return `${this.label} returned a reply larger than ${this.limitBytes} bytes.`;
  }

  override get message(): string {
    return this.detail;
  }
}

type TextGeneratorDriverError = TextGeneratorRequestError | TextGeneratorResponseTooLargeError;

interface TextGeneratorOptions {
  readonly systemPrompt?: string | undefined;
  /** Preferred temperature; dropped for models that accept only their default. */
  readonly temperature?: number | undefined;
  /** Asks for a JSON object reply where the API and server support it. */
  readonly jsonMode?: boolean | undefined;
  readonly responseTimeout?: Duration.Input | undefined;
}

export interface TextGeneratorDriver {
  readonly kind: TextGeneratorKind;
  readonly generate: (
    connection: TextGeneratorConnection,
    model: string,
    prompt: string,
    options?: TextGeneratorOptions,
  ) => Effect.Effect<string, TextGeneratorDriverError, HttpClient.HttpClient>;
}

const MAX_ERROR_DETAIL_LENGTH = 300;
const GENERATE_TIMEOUT = "2 minutes";
export const MAX_TEXT_GENERATOR_RESPONSE_BYTES = 8 * 1024 * 1024;
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const ApiErrorBody = Schema.Struct({
  error: Schema.Struct({ message: Schema.String }),
});
const decodeApiErrorBody = Schema.decodeUnknownOption(ApiErrorBody);

function scrubApiMessage(message: string, apiKey: string) {
  let safe = message;
  if (apiKey) {
    const encoded = encodeURIComponent(apiKey.toWellFormed());
    const formEncoded = new URLSearchParams({ key: apiKey }).toString().slice("key=".length);
    safe = safe.replaceAll(apiKey, "[REDACTED]");
    if (encoded !== apiKey || formEncoded !== apiKey) {
      safe = safe
        .replace(/%[0-9a-f]{2}/giu, (escape) => escape.toUpperCase())
        .replaceAll(encoded, "[REDACTED]")
        .replaceAll(formEncoded, "[REDACTED]");
    }
  }
  return safe.replace(/\bBearer(?:\s|%20|%09|\+)+[^\s,;"']+/giu, "Bearer [REDACTED]");
}

const describeStatus = (
  { label, apiKey }: TextGeneratorConnection,
  status: number,
  message: string | undefined,
) => {
  const reason =
    status === 401 || status === 403
      ? "rejected the API key"
      : status === 404
        ? "couldn't find that model or endpoint"
        : status === 429
          ? "is rate-limiting requests"
          : `returned HTTP ${status}`;
  const safe =
    status === 401 || status === 403 || !message
      ? undefined
      : scrubApiMessage(message, apiKey).trim();
  const end =
    (safe?.codePointAt(MAX_ERROR_DETAIL_LENGTH - 1) ?? 0) > 0xffff
      ? MAX_ERROR_DETAIL_LENGTH - 1
      : MAX_ERROR_DETAIL_LENGTH;
  const detail = safe?.slice(0, end);
  return `${label} ${reason}${detail ? `: ${detail}` : "."}`;
};

const endpoint = (
  connection: TextGeneratorConnection,
  path: string,
): Effect.Effect<string, TextGeneratorRequestError> =>
  Effect.try({
    try: () => new URL(connection.baseUrl),
    catch: (cause) =>
      new TextGeneratorRequestError({
        detail: `${connection.label} has an invalid base URL.`,
        cause,
      }),
  }).pipe(
    Effect.flatMap((url) => {
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        return Effect.fail(
          new TextGeneratorRequestError({
            detail: `${connection.label} base URL must use http or https.`,
          }),
        );
      }
      url.search = "";
      url.hash = "";
      url.pathname = url.pathname.replace(/\/+$/, "") + path;
      return Effect.succeed(url.toString());
    }),
  );

/** Sends a request and decodes a 2xx JSON body; anything else becomes a readable error. */
const sendJson = Effect.fn("TextGenerator.sendJson")(function* <S extends Schema.Top>(
  connection: TextGeneratorConnection,
  request: HttpClientRequest.HttpClientRequest,
  schema: S,
) {
  const { label } = connection;
  const http = HttpClient.withScope(yield* HttpClient.HttpClient);
  const response: HttpClientResponse.HttpClientResponse = yield* http.execute(request).pipe(
    // A redirect could carry the key to another origin.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: `Couldn't reach ${label}. Check the base URL and your connection.`,
          cause,
        }),
    ),
  );
  const body = yield* response.stream.pipe(
    Stream.limitBytes<HttpClientError.HttpClientError | TextGeneratorResponseTooLargeError, never>(
      ByteSize.bytes(MAX_TEXT_GENERATOR_RESPONSE_BYTES),
      () =>
        Stream.fail(
          new TextGeneratorResponseTooLargeError({
            label,
            limitBytes: MAX_TEXT_GENERATOR_RESPONSE_BYTES,
          }),
        ),
    ),
    Stream.mkUint8Array,
    Effect.map((bytes) => Option.getOrUndefined(decodeJson(new TextDecoder().decode(bytes)))),
    Effect.catchTags({ HttpClientError: () => Effect.undefined }),
  );
  if (response.status < 200 || response.status >= 300) {
    const message = decodeApiErrorBody(body).pipe((option) =>
      option._tag === "Some" ? option.value.error.message : undefined,
    );
    return yield* new TextGeneratorRequestError({
      detail: describeStatus(connection, response.status, message),
      status: response.status,
    });
  }
  return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
    Effect.mapError(
      (cause) =>
        new TextGeneratorRequestError({
          detail: `${label} returned a reply Hobotnica couldn't read.`,
          cause,
        }),
    ),
  );
}, Effect.scoped);

const withTimeout =
  (label: string, duration: Duration.Input) =>
  <A, R>(effect: Effect.Effect<A, TextGeneratorDriverError, R>) =>
    effect.pipe(
      Effect.timeoutOrElse({
        duration,
        orElse: () =>
          Effect.fail(
            new TextGeneratorRequestError({ detail: `${label} took too long to respond.` }),
          ),
      }),
    );

/**
 * Sends with `preferred` tuning, then once without any if the API answers HTTP 400. Some servers
 * refuse `response_format`, and some models refuse any `temperature` but their default.
 */
const withBasicRetry = <A, R>(
  preferred: Readonly<Record<string, unknown>>,
  send: (
    tuning: Readonly<Record<string, unknown>>,
  ) => Effect.Effect<A, TextGeneratorDriverError, R>,
) =>
  Object.keys(preferred).length === 0
    ? send({})
    : send(preferred).pipe(
        Effect.catchIf(
          (error) => error._tag === "TextGeneratorRequestError" && error.status === 400,
          () => send({}),
        ),
      );

const ChatCompletion = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      finish_reason: Schema.optional(Schema.NullOr(Schema.String)),
      message: Schema.Struct({ content: Schema.optional(Schema.NullOr(Schema.String)) }),
    }),
  ),
});
const openAICompatible: TextGeneratorDriver = {
  kind: "openaiCompatible",
  generate: (connection, model, prompt, options) => {
    const { label } = connection;
    return endpoint(connection, "/chat/completions").pipe(
      Effect.flatMap((url) => {
        const messages = [
          ...(options?.systemPrompt ? [{ role: "system", content: options.systemPrompt }] : []),
          { role: "user", content: prompt },
        ];
        return withBasicRetry(
          {
            ...(options?.temperature === undefined ? {} : { temperature: options.temperature }),
            ...(options?.jsonMode ? { response_format: { type: "json_object" } } : {}),
          },
          (tuning) => {
            const request = HttpClientRequest.post(url).pipe(
              HttpClientRequest.bodyJsonUnsafe({ model, messages, ...tuning }),
            );
            return sendJson(
              connection,
              connection.apiKey
                ? HttpClientRequest.bearerToken(request, connection.apiKey)
                : request,
              ChatCompletion,
            );
          },
        );
      }),
      Effect.flatMap((completion) => {
        const choice = completion.choices[0];
        const text = choice?.message.content?.trim();
        if (choice?.finish_reason === "length") {
          return Effect.fail(
            new TextGeneratorRequestError({ detail: `${label} reached its output limit.` }),
          );
        }
        return text
          ? Effect.succeed(text)
          : Effect.fail(new TextGeneratorRequestError({ detail: `${label} returned no text.` }));
      }),
      withTimeout(label, options?.responseTimeout ?? GENERATE_TIMEOUT),
    );
  },
};

const ANTHROPIC_VERSION = "2023-06-01";
const AnthropicMessage = Schema.Struct({
  stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
  content: Schema.Array(
    Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.NullOr(Schema.String)) }),
  ),
});
const anthropicRequest = (request: HttpClientRequest.HttpClientRequest, apiKey: string) =>
  request.pipe(
    HttpClientRequest.setHeader("x-api-key", apiKey),
    HttpClientRequest.setHeader("anthropic-version", ANTHROPIC_VERSION),
  );

const anthropic: TextGeneratorDriver = {
  kind: "anthropic",
  generate: (connection, model, prompt, options) => {
    const { label } = connection;
    return endpoint(connection, "/messages").pipe(
      Effect.flatMap((url) =>
        withBasicRetry(
          options?.temperature === undefined ? {} : { temperature: options.temperature },
          (tuning) => {
            const request = HttpClientRequest.post(url).pipe(
              HttpClientRequest.bodyJsonUnsafe({
                model,
                max_tokens: 8192,
                ...(options?.systemPrompt ? { system: options.systemPrompt } : {}),
                messages: [{ role: "user", content: prompt }],
                ...tuning,
              }),
            );
            return sendJson(
              connection,
              anthropicRequest(request, connection.apiKey),
              AnthropicMessage,
            );
          },
        ),
      ),
      Effect.flatMap((message) => {
        if (message.stop_reason === "max_tokens") {
          return Effect.fail(
            new TextGeneratorRequestError({ detail: `${label} reached its output limit.` }),
          );
        }
        const text = message.content
          .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
          .join("")
          .trim();
        return text
          ? Effect.succeed(text)
          : Effect.fail(new TextGeneratorRequestError({ detail: `${label} returned no text.` }));
      }),
      withTimeout(label, options?.responseTimeout ?? GENERATE_TIMEOUT),
    );
  },
};

export const TEXT_GENERATOR_DRIVERS: Readonly<Record<TextGeneratorKind, TextGeneratorDriver>> = {
  openaiCompatible: openAICompatible,
  anthropic,
};
