// Override inherited autocrlf, signing and init-branch settings through env so every git child gets stable fixtures.
const entries: ReadonlyArray<readonly [key: string, value: string]> = [
  ["core.autocrlf", "false"],
  ["core.filemode", "false"],
  ["core.longpaths", "true"],
  ["commit.gpgsign", "false"],
  ["tag.gpgsign", "false"],
  ["init.defaultBranch", "main"],
];

const inherited = Number(process.env.GIT_CONFIG_COUNT ?? "0");
// Git refuses to run with a malformed count, so start over instead of writing GIT_CONFIG_KEY_NaN.
const existing = Number.isSafeInteger(inherited) && inherited >= 0 ? inherited : 0;
const alreadyApplied =
  existing >= entries.length &&
  entries.every(([key, value], offset) => {
    const index = existing - entries.length + offset;
    return (
      process.env[`GIT_CONFIG_KEY_${index}`] === key &&
      process.env[`GIT_CONFIG_VALUE_${index}`] === value
    );
  });

if (!alreadyApplied) {
  entries.forEach(([key, value], index) => {
    process.env[`GIT_CONFIG_KEY_${existing + index}`] = key;
    process.env[`GIT_CONFIG_VALUE_${existing + index}`] = value;
  });
  process.env.GIT_CONFIG_COUNT = String(existing + entries.length);
}
