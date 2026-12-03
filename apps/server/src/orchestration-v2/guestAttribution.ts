import type { OrchestrationMessageContext } from "@hobotnica/contracts";

/**
 * Guest attribution survives only on messages stored before guest links were removed. No client
 * may claim it on a new or edited message, so it is dropped from every incoming command.
 */
export function withoutGuestAttribution<
  C extends { readonly context?: OrchestrationMessageContext | undefined },
>(command: C): C {
  if (command.context?.guest === undefined) return command;
  const { guest: _guest, ...context } = command.context;
  return { ...command, context };
}
