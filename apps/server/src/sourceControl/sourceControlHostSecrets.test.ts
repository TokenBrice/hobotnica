import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, SecretProviderId } from "@hobotnica/contracts";
import * as SecretResolver from "@hobotnica/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";

import {
  collectSourceControlHostSecretReferences,
  invalidateSettingsSecrets,
  resolveSourceControlHostSecrets,
} from "./sourceControlHostSecrets.ts";

const source = (reference: string) => ({
  provider: SecretProviderId.make("homelab"),
  reference,
});

const secretsByReference = new Map([["github#token", "ghp_from_provider"]]);

const perHostHosts = {
  github: { tokens: { "github.com": source("github#token"), "ghe.acme.test": "ghp_literal" } },
};

const literalHosts = {
  github: { tokens: { "github.com": "ghp_literal" } },
};

function countingResolver() {
  const reads: Array<string> = [];
  const resolver = SecretResolver.SecretResolver.of({
    label: (provider) => Effect.succeed(provider),
    read: (references) =>
      Effect.sync(() =>
        references.map((reference) => {
          reads.push(reference.reference);
          return secretsByReference.get(reference.reference);
        }),
      ),
    invalidate: () => Effect.void,
  });
  return { reads, resolver };
}

it.effect("keeps a reference the provider cannot read, so it never passes for an unset one", () =>
  Effect.gen(function* () {
    const { reads, resolver } = countingResolver();
    const hosts = { github: { tokens: { "github.com": source("missing#token") } } };
    const resolved = yield* resolveSourceControlHostSecrets(resolver, hosts, "github");
    assert.deepEqual(resolved.github, { tokens: { "github.com": source("missing#token") } });
    assert.deepEqual(reads, ["missing#token"]);
  }),
);

it.effect("leaves the resolver unused for a kind that holds no reference", () =>
  Effect.gen(function* () {
    const { reads, resolver } = countingResolver();
    const resolved = yield* resolveSourceControlHostSecrets(resolver, literalHosts, "github");
    assert.strictEqual(resolved, literalHosts);
    assert.deepEqual(reads, []);
  }),
);

it.effect("replaces a per-host token reference and keeps the literal beside it", () =>
  Effect.gen(function* () {
    const { reads, resolver } = countingResolver();
    const resolved = yield* resolveSourceControlHostSecrets(resolver, perHostHosts, "github");
    assert.deepEqual(resolved, {
      github: { tokens: { "github.com": "ghp_from_provider", "ghe.acme.test": "ghp_literal" } },
    });
    assert.deepEqual(reads, ["github#token"]);
  }),
);

it("collects the references held in credential fields and skips literal values", () => {
  assert.deepEqual(collectSourceControlHostSecretReferences(perHostHosts), [
    source("github#token"),
  ]);
  assert.deepEqual(collectSourceControlHostSecretReferences(literalHosts), []);
});

it.effect("reads a collected reference again once it is invalidated", () =>
  Effect.gen(function* () {
    let current = "stale";
    const cache = new Map<string, string>();
    const resolver = SecretResolver.SecretResolver.of({
      label: (provider) => Effect.succeed(provider),
      read: (references) =>
        Effect.sync(() =>
          references.map((reference) => {
            const hit = cache.get(reference.reference);
            if (hit !== undefined) return hit;
            cache.set(reference.reference, current);
            return current;
          }),
        ),
      invalidate: (references) =>
        Effect.sync(() => {
          if (references === undefined) cache.clear();
          else for (const reference of references) cache.delete(reference.reference);
        }),
    });
    const read = () => resolveSourceControlHostSecrets(resolver, perHostHosts, "github");
    const textGenerators = {
      [ProviderInstanceId.make("openrouter")]: {
        kind: "openaiCompatible" as const,
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: source("router#key"),
        enabled: true,
      },
    };
    cache.set("router#key", "stale");
    assert.deepEqual((yield* read()).github, {
      tokens: { "github.com": "stale", "ghe.acme.test": "ghp_literal" },
    });
    current = "rotated";
    yield* invalidateSettingsSecrets(
      resolver,
      Effect.succeed({
        sourceControlHosts: perHostHosts,
        textGenerators,
      }),
    );
    assert.isFalse(cache.has("router#key"));
    assert.deepEqual((yield* read()).github, {
      tokens: { "github.com": "rotated", "ghe.acme.test": "ghp_literal" },
    });
    current = "rotated again";
    yield* invalidateSettingsSecrets(resolver, Effect.fail("settings unreadable"));
    assert.deepEqual((yield* read()).github, {
      tokens: { "github.com": "rotated again", "ghe.acme.test": "ghp_literal" },
    });
  }),
);
