import type { PullRequestActor } from "@hobotnica/contracts";
import { trimOptionalString } from "@hobotnica/source-control-core/server/pullRequestUtils";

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

export function parseRepositorySelector(value: string): {
  readonly owner: string;
  readonly name: string;
} {
  const parts = value.trim().split("/").filter(Boolean);
  return { name: parts.at(-1) ?? "", owner: parts.at(-2) ?? "" };
}
