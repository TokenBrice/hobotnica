import { assert, it } from "@effect/vitest";
import { SecretProviderId } from "@hobotnica/contracts";

import { readSecretFieldValues, writeSecretFieldValues } from "./sourceControlHostSecrets.ts";

const legacyReference = {
  provider: SecretProviderId.make("homelab"),
  reference: "github#token",
};

it("reads literal tokens per host and skips a legacy secret provider reference", () => {
  assert.deepEqual(readSecretFieldValues("ghp_single"), [[null, "ghp_single"]]);
  assert.deepEqual(readSecretFieldValues(legacyReference), []);
  assert.deepEqual(
    readSecretFieldValues({ "GitHub.com ": legacyReference, "ghe.acme.test": "ghp_literal" }),
    [["ghe.acme.test", "ghp_literal"]],
  );
});

it("keeps a legacy reference in place when the literal tokens beside it are rewritten", () => {
  assert.strictEqual(writeSecretFieldValues(legacyReference, [[null, "ignored"]]), legacyReference);
  assert.deepEqual(
    writeSecretFieldValues({ "github.com": legacyReference, "ghe.acme.test": "ghp_old" }, [
      ["ghe.acme.test", "ghp_new"],
    ]),
    { "github.com": legacyReference, "ghe.acme.test": "ghp_new" },
  );
});
