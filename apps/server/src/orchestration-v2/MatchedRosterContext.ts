import type {
  OrchestrationV2ConversationMessage,
  ProjectId,
  TeamRoster,
} from "@hobotnica/contracts";
import { matchRosters } from "@hobotnica/shared/rosterMatch";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectFileLoader from "../project/ProjectFileLoader.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";

export function matchedRosterContext(
  message: Pick<OrchestrationV2ConversationMessage, "text" | "suppressedRosterIds">,
  local: ReadonlyArray<TeamRoster>,
  repo: ReadonlyArray<TeamRoster> = [],
): string {
  const matches = matchRosters(message.text, local, repo, message.suppressedRosterIds);
  const render = (ids: string) =>
    `\n\n<hobotnica_matched_rosters>\nThe user's message mentions these configured team rosters: ${ids}. Dispatch with delegate_wave({ roster: "<id>", ... }) only if the operator asks.\n</hobotnica_matched_rosters>`;
  const encoder = new TextEncoder();
  const ids: string[] = [];
  for (const roster of matches.slice(0, 8)) {
    const id = JSON.stringify(roster.id).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e");
    if (encoder.encode(render([...ids, id].join(", "))).length > 600) break;
    ids.push(id);
  }
  return ids.length === 0 ? "" : render(ids.join(", "));
}

export const makeMatchedRosterContext = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const projectFiles = yield* Effect.serviceOption(ProjectFileLoader.ProjectFileLoader).pipe(
    Effect.flatMap(Option.match({ onNone: () => ProjectFileLoader.make, onSome: Effect.succeed })),
  );
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  return Effect.fn("matchedRosterContext")(function* <E>(
    message: OrchestrationV2ConversationMessage,
    projectId: Effect.Effect<ProjectId, E>,
  ) {
    if (
      message.createdBy !== "user" ||
      message.role !== "user" ||
      message.notification !== undefined ||
      message.scheduledTaskId !== undefined ||
      message.context?.guest !== undefined ||
      message.text.trim() === "" ||
      isSlashCommandMessage(message)
    )
      return "";
    const local = yield* serverSettings.getSettings.pipe(
      Effect.map((settings) => settings.teamRosters),
      Effect.orElseSucceed(() => []),
    );
    const project = yield* projects
      .getById(yield* projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    const repo = Option.isSome(project)
      ? Option.getOrUndefined(yield* projectFiles.load(project.value.workspaceRoot))?.teamRosters
      : undefined;
    return matchedRosterContext(message, local, repo);
  });
});
