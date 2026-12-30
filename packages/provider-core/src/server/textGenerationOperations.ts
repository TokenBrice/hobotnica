import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  type ChatAttachment,
  type ModelSelection,
  TextGenerationError,
} from "@hobotnica/contracts";
import { formatGeneratedBranchName, sanitizeFeatureBranchName } from "@hobotnica/shared/git";
import { extractJsonObject } from "@hobotnica/shared/schemaJson";

import type { ProviderTextGeneration, TranscriptCleanupInput } from "./textGeneration.ts";
import {
  buildTranscriptCleanupPrompt,
  buildBranchNamePrompt,
  buildCommitMessagePrompt,
  buildPrContentPrompt,
  buildThreadTitlePrompt,
} from "./textGenerationPrompts.ts";
import {
  sanitizeCommitSubject,
  sanitizePrTitle,
  sanitizeThreadTitle,
} from "./textGenerationUtils.ts";

export type Operation = keyof ProviderTextGeneration;

export interface Request<S extends Schema.Top> {
  readonly operation: Operation;
  readonly cwd: string;
  /** The complete request, for providers that take a single prompt. */
  readonly prompt: string;
  /** The instructions of `prompt`, for APIs with a system role; `userPrompt` holds the rest. */
  readonly systemPrompt?: string | undefined;
  readonly userPrompt?: string | undefined;
  readonly temperature?: number | undefined;
  readonly jsonMode?: boolean | undefined;
  readonly outputSchema: S;
  readonly modelSelection: ModelSelection;
  readonly attachments?: ReadonlyArray<ChatAttachment> | undefined;
  readonly responseTimeout?: `${number} ${Duration.Unit}` | undefined;
}

export type Runner = <S extends Schema.Top>(
  request: Request<S>,
) => Effect.Effect<S["Type"], TextGenerationError, S["DecodingServices"]>;

export const timeoutResponse =
  (request: Pick<Request<Schema.Top>, "operation" | "responseTimeout">) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | TextGenerationError, R> => {
    const duration = request.responseTimeout;
    return duration === undefined
      ? effect
      : effect.pipe(
          Effect.timeoutOrElse({
            duration,
            orElse: () =>
              Effect.fail(
                new TextGenerationError({
                  operation: request.operation,
                  detail: `Timed out after ${duration}.`,
                }),
              ),
          }),
        );
  };

export const decodeJsonReply = <S extends Schema.Top>(
  request: Pick<Request<S>, "operation" | "outputSchema">,
  provider: string,
  text: string,
) => {
  const decodeOutput = Schema.decodeEffect(Schema.fromJsonString(request.outputSchema));
  return decodeOutput(extractJsonObject(text)).pipe(
    Effect.mapError(
      (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `${provider} returned invalid structured output.`,
          cause,
        }),
    ),
  );
};

const generatedThreadTitle = (raw: string) => {
  const title = sanitizeThreadTitle(raw);
  // Some models echo the output schema's key instead of a title.
  return title.toLowerCase() === "title"
    ? Effect.fail(
        new TextGenerationError({
          operation: "generateThreadTitle",
          detail: 'The model returned the placeholder title "title".',
        }),
      )
    : Effect.succeed(title);
};

const decodeNestedText = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ text: Schema.String })),
  // Other keys mean the JSON is what the speaker dictated.
  { onExcessProperty: "error" },
);
const MAX_NESTED_TEXT_LEVELS = 2;

/** Some models JSON-encode their whole reply again inside `text`. */
const unwrapNestedText = (raw: string): string => {
  let text = raw.trim();
  for (let level = 0; level < MAX_NESTED_TEXT_LEVELS; level += 1) {
    const candidate = text.replace(/^```(?:json)?([\s\S]*)```$/i, "$1").trim();
    const nested = Option.getOrUndefined(decodeNestedText(candidate));
    if (nested === undefined) break;
    text = nested.text.trim();
  }
  return text;
};

const WRAPPED_REPLY = /^(?:```(?:json)?\s*)?\{\s*"text"\s*:/i;

// `\b` only knows ASCII letters, which would miss Cyrillic words.
const WORD = "[\\p{L}\\p{M}\\p{N}_]";
const wholeWord = (pattern: string, flags = "iu") =>
  new RegExp(`(?<!${WORD})(?:${pattern})(?!${WORD})`, flags);

// A lone "actually" is usually emphasis, so it must not switch the checks off.
const SELF_CORRECTION = wholeWord(
  "actually\\s+(?:make|use|change|replace|no|not|never|do|don['’]t|let['’]s)|" +
    "wait\\s*,?\\s*no|i\\s+mean|scratch\\s+that|never\\s+mind|enfin|plut[oô]t",
);
const NEGATION = wholeWord(
  "not|no|never|cannot|without|\\p{L}+n['’]t|ne|n['’]\\p{L}+|pas|jamais|" +
    "nije|nisam|nemoj|не|није|нисам|немој",
  "giu",
);
/** Up to four words said again at once, which cleanup should drop. */
const STUTTER = wholeWord(
  `(${WORD}+(?:[^\\p{L}\\p{M}\\p{N}_]+${WORD}+){0,3})(?:[\\s,.…-]+\\1)+`,
  "giu",
);
const CLI_FLAG = /(?<![\w-])--[A-Za-z0-9][A-Za-z0-9-]*(?:=(?:"[^"]*"|'[^']*'|[^\s"'`()]+))?/g;
const FILE_PATH = /(?<=^|[\s([]|(?<!\w)["'`“‘«])(?:~?\/|[A-Za-z0-9_.-]+\/)[A-Za-z0-9_./-]+/g;

const hasSelfCorrection = (transcript: string, correctionCue: string | undefined) => {
  const text = transcript.normalize("NFC");
  if (SELF_CORRECTION.test(text)) return true;
  // Speech recognition may punctuate or respace the cue, so only its words have to match.
  const cueWords = correctionCue?.normalize("NFC").match(/[\p{L}\p{M}\p{N}]+/gu);
  return cueWords ? wholeWord(cueWords.join("[^\\p{L}\\p{M}\\p{N}]+")).test(text) : false;
};

const countNegations = (text: string) =>
  text.normalize("NFC").replace(STUTTER, "$1").match(NEGATION)?.length ?? 0;

/** Flags with their values, and paths, without the punctuation that ends their clause. */
const literalTokens = (transcript: string) =>
  [CLI_FLAG, FILE_PATH].flatMap((pattern) =>
    Array.from(transcript.matchAll(pattern), ([token]) => token.replace(/[.,;:!?]+$/, "")),
  );

/** Whether the token appears whole, so `--dry` is not found in `--dry-run` or `--dry=1`. */
const containsToken = (text: string, token: string) =>
  new RegExp(`(?<![\\w./~-])${RegExp.escape(token)}(?![\\w/=-]|[.,:]\\w)`).test(text);

/** Whether the edit still says what was dictated, judged only by checks that need no model. */
const isFaithfulCleanup = (
  { transcript, correctionCue }: Pick<TranscriptCleanupInput, "transcript" | "correctionCue">,
  cleaned: string,
): boolean => {
  if (WRAPPED_REPLY.test(cleaned) && !WRAPPED_REPLY.test(transcript.trim())) return false;
  // A reply this much longer is usually an answer to the dictation, not an edit of it.
  if (cleaned.length > Math.max(transcript.length * 1.6 + 40, transcript.length + 120)) {
    return false;
  }
  // A spoken correction may legitimately remove a flag, path or negation.
  if (hasSelfCorrection(transcript, correctionCue)) return true;
  return (
    literalTokens(transcript).every((token) => containsToken(cleaned, token)) &&
    countNegations(cleaned) >= countNegations(transcript)
  );
};

export function fromRunner(
  name: string,
  runner: Runner,
  options?: { readonly timesResponse?: boolean },
): ProviderTextGeneration {
  const run: Runner = options?.timesResponse
    ? runner
    : (request) => runner(request).pipe(timeoutResponse(request));

  const generateCommitMessage: ProviderTextGeneration["generateCommitMessage"] = Effect.fn(
    `${name}.generateCommitMessage`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateCommitMessage",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildCommitMessagePrompt({
        branch: input.branch,
        stagedSummary: input.stagedSummary,
        stagedPatch: input.stagedPatch,
        includeBranch: input.includeBranch === true,
        policy: input.policy,
      }),
    });
    return {
      subject: sanitizeCommitSubject(generated.subject),
      body: generated.body.trim(),
      ...("branch" in generated && typeof generated.branch === "string"
        ? { branch: sanitizeFeatureBranchName(generated.branch) }
        : {}),
    };
  });

  const generatePrContent: ProviderTextGeneration["generatePrContent"] = Effect.fn(
    `${name}.generatePrContent`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generatePrContent",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      ...buildPrContentPrompt({
        baseBranch: input.baseBranch,
        headBranch: input.headBranch,
        commitSummary: input.commitSummary,
        diffSummary: input.diffSummary,
        diffPatch: input.diffPatch,
        policy: input.policy,
        changeRequestTemplate: input.changeRequestTemplate,
        threadContext: input.threadContext,
        producedBy: input.producedBy,
      }),
    });
    return { title: sanitizePrTitle(generated.title), body: generated.body.trim() };
  });

  const generateBranchName: ProviderTextGeneration["generateBranchName"] = Effect.fn(
    `${name}.generateBranchName`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateBranchName",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      responseTimeout: input.responseTimeout,
      ...buildBranchNamePrompt({
        message: input.message,
        attachments: input.attachments,
        naming: input.naming,
      }),
    });
    return { branch: formatGeneratedBranchName(generated.branch, input.naming) };
  });

  const generateThreadTitle: ProviderTextGeneration["generateThreadTitle"] = Effect.fn(
    `${name}.generateThreadTitle`,
  )(function* (input) {
    const generated = yield* run({
      operation: "generateThreadTitle",
      cwd: input.cwd,
      modelSelection: input.modelSelection,
      attachments: input.attachments,
      ...buildThreadTitlePrompt({
        message: input.message,
        projectTitle: input.projectTitle,
        previousTitle: input.previousTitle,
        forkSource: input.forkSource,
        linkedContext: input.linkedContext,
        attachments: input.attachments,
        instructions: input.instructions,
      }),
    });
    return {
      title: yield* generatedThreadTitle(generated.title),
      ...(generated.needsRefinement ? { needsRefinement: true } : {}),
    };
  });

  return {
    cleanTranscript: Effect.fn(`${name}.cleanTranscript`)(function* (input) {
      const generated = yield* run({
        operation: "cleanTranscript",
        cwd: input.cwd,
        modelSelection: input.modelSelection,
        temperature: 0,
        jsonMode: true,
        responseTimeout: input.responseTimeout,
        ...buildTranscriptCleanupPrompt(input),
      });
      const cleaned = unwrapNestedText(generated.text);
      return { text: isFaithfulCleanup(input, cleaned) ? cleaned : input.transcript };
    }),
    generateCommitMessage,
    generatePrContent,
    generateBranchName,
    generateThreadTitle,
  } satisfies ProviderTextGeneration;
}
