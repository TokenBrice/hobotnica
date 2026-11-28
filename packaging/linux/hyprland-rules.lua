-- Hyprland >= 0.57 Lua window rules for Hobotnica + ClaudeVille tiling.
-- Include from ~/.config/hypr/hyprland.lua via:
--   dofile("/path/to/hobotnica/packaging/linux/hyprland-rules.lua")
hl.window_rule({ match = { class = "hobotnica-desktop|chrome-127\\.0\\.0\\.1__-Hobotnica|Hobotnica" }, float = false })
hl.window_rule({ match = { class = "chrome-localhost__-Default" }, float = false })
