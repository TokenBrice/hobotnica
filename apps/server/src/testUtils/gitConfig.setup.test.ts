import { expect, it, onTestFinished, vi } from "vite-plus/test";

it.each(["abc", "-1", "1.5"])("replaces the malformed inherited count %s", async (count) => {
  const inherited = process.env;
  onTestFinished(() => {
    process.env = inherited;
  });
  process.env = { GIT_CONFIG_COUNT: count };

  vi.resetModules();
  await import("./gitConfig.setup.ts");
  expect(process.env).toMatchObject({
    GIT_CONFIG_COUNT: "6",
    GIT_CONFIG_KEY_0: "core.autocrlf",
    GIT_CONFIG_KEY_5: "init.defaultBranch",
  });
});

it("preserves inherited Git config and appends the test overrides only once", async () => {
  const inherited = process.env;
  onTestFinished(() => {
    process.env = inherited;
  });
  process.env = {
    ...inherited,
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Inherited user",
    GIT_CONFIG_KEY_1: "init.defaultBranch",
    GIT_CONFIG_VALUE_1: "inherited",
  };

  vi.resetModules();
  await import("./gitConfig.setup.ts");
  expect(process.env.GIT_CONFIG_COUNT).toBe("8");
  vi.resetModules();
  await import("./gitConfig.setup.ts");

  expect(process.env).toMatchObject({
    GIT_CONFIG_COUNT: "8",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Inherited user",
    GIT_CONFIG_KEY_1: "init.defaultBranch",
    GIT_CONFIG_VALUE_1: "inherited",
    GIT_CONFIG_KEY_7: "init.defaultBranch",
    GIT_CONFIG_VALUE_7: "main",
  });
});
