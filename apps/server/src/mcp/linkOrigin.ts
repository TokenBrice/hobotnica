import {
  linkOriginIsFenced,
  OrchestratorMcpFailure,
  type OrchestrationV2LinkOrigin,
  type OrchestrationV2ThreadShell,
} from "@hobotnica/contracts";
import * as Effect from "effect/Effect";

import { assertFullAccess, type Caller } from "./threadAccess.ts";

/**
 * Below full access, work a linked environment started here (all of it carries that session in
 * `linkOrigin`) may change only work from the same link: not the user's threads, projects or
 * settings. Nothing starts a link's work anymore, but its threads remain. Reads are not fenced. It is a routing rule for Hobotnica's tools;
 * agents still run as this environment's user, so a full-access link is not fenced at all.
 */

type LinkCaller = {
  readonly caller: Pick<OrchestrationV2ThreadShell, "linkOrigin"> | undefined;
};

/** The link that fences a caller, if any: one paired below full access. */
export const fencingLinkOrigin = (caller: LinkCaller) => {
  const origin = caller.caller?.linkOrigin;
  return origin !== undefined && linkOriginIsFenced(origin) ? origin : undefined;
};

const outsideLinkMessage = (origin: OrchestrationV2LinkOrigin, message: string) =>
  `This work was started from ${origin.label} through a linked environment, so ${message} A link paired with full access is not limited this way.`;

const outsideLink = (origin: OrchestrationV2LinkOrigin, message: string) =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message: outsideLinkMessage(origin, message),
  });

/** A thread a fenced caller may change: one its own link started. */
export const assertSameLink = (
  caller: LinkCaller,
  target: Pick<OrchestrationV2ThreadShell, "id" | "linkOrigin">,
) => {
  const origin = fencingLinkOrigin(caller);
  return origin === undefined || target.linkOrigin?.sessionId === origin.sessionId
    ? Effect.void
    : Effect.fail(outsideLink(origin, `it may change only threads that link started.`));
};

/** Fenced work never changes what the environment already has: projects, settings, scheduled runs. */
export const assertNotLinked = (caller: LinkCaller, what: string) => {
  const origin = fencingLinkOrigin(caller);
  return origin === undefined
    ? Effect.void
    : Effect.fail(outsideLink(origin, `it cannot ${what}.`));
};

/** A fenced caller is held below full access by its link, not its thread, so the refusal names the link. */
export const assertFullAccessNamingLink = (caller: Caller, message: string, what: string) => {
  const origin = fencingLinkOrigin(caller);
  return assertFullAccess(
    caller,
    origin === undefined
      ? message
      : outsideLinkMessage(
          origin,
          `it has that link's ${origin.access === undefined ? "" : `${origin.access} `}access, which is below the full access needed to ${what}.`,
        ),
  );
};
