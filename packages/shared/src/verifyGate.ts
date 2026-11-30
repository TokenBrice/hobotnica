import {
  type VerifyGateDefinition,
  VerifyGateDefaultMaxConsecutiveFailures,
  VerifyGateDefaultTimeoutMs,
} from "@hobotnica/contracts";
import { sha256 } from "@noble/hashes/sha2";
import { bytesToHex } from "@noble/hashes/utils";

export const verifyGateDefinitionHash = (gate: VerifyGateDefinition): string =>
  bytesToHex(
    sha256(
      new TextEncoder().encode(
        JSON.stringify({
          name: gate.name,
          command: gate.command,
          cwd: gate.cwd ?? ".",
          timeoutMs: gate.timeoutMs ?? VerifyGateDefaultTimeoutMs,
          isolatedCheckout: gate.isolatedCheckout ?? false,
          maxConsecutiveFailures:
            gate.maxConsecutiveFailures ?? VerifyGateDefaultMaxConsecutiveFailures,
          ...(gate.requireBefore?.length
            ? { requireBefore: [...new Set(gate.requireBefore)].sort() }
            : {}),
          ...(gate.autoRunOn?.length ? { autoRunOn: [...new Set(gate.autoRunOn)].sort() } : {}),
        }),
      ),
    ),
  );
