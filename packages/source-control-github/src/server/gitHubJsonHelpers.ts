import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { PullRequestActor } from "@hobotnica/contracts";
import { trimOptionalString } from "@hobotnica/source-control-core/server/pullRequestUtils";

export class GitHubRepositorySelectorError extends Schema.TaggedError<GitHubRepositorySelectorError>()(
  "GitHubRepositorySelectorError",
  {
    cwd: Schema.String,
    operation: Schema.String,
  },
) {
  override get message(): string {
    return "A repository was named that GitHub cannot address.";
  }
}

export const trimmed = trimOptionalString;

export function nodesOf<A>(
  connection: { readonly nodes?: ReadonlyArray<A | null> | null | undefined } | null | undefined,
): ReadonlyArray<A> {
  return (connection?.nodes ?? []).flatMap((node) => (node === null ? [] : [node]));
}

/** GitHub returns endCursor even on the last page; hasNextPage is authoritative. */
export function nextCursorOf(
  pageInfo:
    | {
        readonly hasNextPage?: boolean | undefined;
        readonly endCursor?: string | null | undefined;
      }
    | null
    | undefined,
): string | null {
  return pageInfo?.hasNextPage === true ? trimmed(pageInfo.endCursor) : null;
}

interface ActorFields {
  readonly __typename?: string | undefined;
  readonly login?: string | null | undefined;
  readonly name?: string | null | undefined;
  readonly avatarUrl?: string | null | undefined;
}

/** Issue surfaces pass `markBots: false`: their actors never carried `isBot`. */
export function toActor(
  raw: ActorFields | null | undefined,
  options: { readonly markBots: boolean } = { markBots: true },
): PullRequestActor | null {
  const login = trimmed(raw?.login);
  return login === null
    ? null
    : {
        login,
        name: trimmed(raw?.name),
        avatarUrl: trimmed(raw?.avatarUrl),
        ...(options.markBots && raw?.__typename === "Bot" ? { isBot: true } : {}),
      };
}

const VALID_GITHUB_REPOSITORY_PATTERN = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

export function parseValidatedGitHubRepository(value: string): {
  readonly owner: string;
  readonly name: string;
} | null {
  const trimmedValue = value.trim();
  if (!VALID_GITHUB_REPOSITORY_PATTERN.test(trimmedValue)) return null;
  const [owner, name] = trimmedValue.split("/");
  if (
    owner === undefined ||
    name === undefined ||
    owner === "." ||
    owner === ".." ||
    name === "." ||
    name === ".."
  ) {
    return null;
  }
  return { owner, name };
}

export function gitHubRepositoryApiPath(owner: string, name: string): string {
  return `repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
}

export function requireValidatedGitHubRepository(
  input: { readonly cwd?: string; readonly repository: string },
  operation: string,
): Effect.Effect<
  { readonly owner: string; readonly name: string; readonly apiPath: string },
  GitHubRepositorySelectorError
> {
  const parsed = parseValidatedGitHubRepository(input.repository);
  return parsed === null
    ? Effect.fail(new GitHubRepositorySelectorError({ cwd: input.cwd ?? "", operation }))
    : Effect.succeed({
        ...parsed,
        apiPath: gitHubRepositoryApiPath(parsed.owner, parsed.name),
      });
}
