import type {
  PreviewAutomationResizeInput,
  PreviewViewportPresetId,
  PreviewViewportSetting,
} from "@hobotnica/contracts";

interface PreviewViewportDimensions {
  readonly width: number;
  readonly height: number;
}

// Chromium EmulatedDevices.ts CSS viewport sizes in Chrome DevTools default-device order.
const PREVIEW_VIEWPORT_PRESET_DEFINITIONS: Readonly<
  Record<PreviewViewportPresetId, PreviewViewportDimensions>
> = {
  "iphone-se": { width: 375, height: 667 },
  "iphone-xr": { width: 414, height: 896 },
  "iphone-12-pro": { width: 390, height: 844 },
  "iphone-14-pro-max": { width: 430, height: 932 },
  "pixel-7": { width: 412, height: 915 },
  "samsung-galaxy-s8-plus": { width: 360, height: 740 },
  "samsung-galaxy-s20-ultra": { width: 412, height: 915 },
  "ipad-mini": { width: 768, height: 1024 },
  "ipad-air": { width: 820, height: 1180 },
  "ipad-pro": { width: 1024, height: 1366 },
  "surface-pro-7": { width: 912, height: 1368 },
  "surface-duo": { width: 540, height: 720 },
  "galaxy-z-fold-5": { width: 344, height: 882 },
  "asus-zenbook-fold": { width: 853, height: 1280 },
  "samsung-galaxy-a51-71": { width: 412, height: 914 },
  "nest-hub": { width: 1024, height: 600 },
  "nest-hub-max": { width: 1280, height: 800 },
};

export function resolvePreviewViewport(
  input: PreviewAutomationResizeInput,
): PreviewViewportSetting {
  if (input.mode === "fill") return { _tag: "fill" };
  if (input.mode === "preset" && input.preset !== undefined) {
    const preset = PREVIEW_VIEWPORT_PRESET_DEFINITIONS[input.preset];
    if (!preset) throw new Error(`Unknown preview viewport preset: ${input.preset}`);
    const landscape = input.orientation === "landscape";
    const portrait = input.orientation === "portrait";
    const nativePortrait = preset.height >= preset.width;
    const shouldSwap = (landscape && nativePortrait) || (portrait && !nativePortrait);
    return {
      _tag: "preset",
      width: shouldSwap ? preset.height : preset.width,
      height: shouldSwap ? preset.width : preset.height,
      presetId: input.preset,
    };
  }
  if (input.width === undefined || input.height === undefined) {
    throw new Error("Custom preview viewport requires width and height");
  }
  return {
    _tag: "freeform",
    width: input.width,
    height: input.height,
  };
}
