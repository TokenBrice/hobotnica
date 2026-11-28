-- Hyprland >= 0.57 Lua window rules for Hobotnica tiling.
-- Include from ~/.config/hypr/hyprland.lua via:
--   dofile("/path/to/hobotnica/packaging/linux/hyprland-rules.lua")
hl.window_rule({ match = { class = "hobotnica-desktop|chrome-127\\.0\\.0\\.1(?::[0-9]+)?__[0-9]*-Hobotnica|Hobotnica" }, float = false })
-- Optional ClaudeVille Chrome app rule; remove or customize if you do not run ClaudeVille.
hl.window_rule({ match = { class = "chrome-localhost__-Default" }, float = false })
