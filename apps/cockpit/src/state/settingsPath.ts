export function deriveSettingsPath(
  keybindingsConfigPath: string | null | undefined,
): string | null {
  if (!keybindingsConfigPath || keybindingsConfigPath.trim().length === 0) {
    return null;
  }
  const trimmed = keybindingsConfigPath.trim();
  const lastSlash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (lastSlash === -1) return "settings.json";
  const sep = trimmed[lastSlash] ?? "/";
  return `${trimmed.slice(0, lastSlash)}${sep}settings.json`;
}
