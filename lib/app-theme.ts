import type { AppTheme } from "./app-spec";

/**
 * Generic, non-vertical visual theme presets. Every preset is validated
 * against the App Spec `app.theme` schema (hex colors and WCAG >= 4.5:1
 * contrast). Discovery may emit its own theme; these presets guarantee the
 * offline fallback still produces a distinct, accessible look.
 */
export const APP_THEME_PRESETS: readonly AppTheme[] = [
  {
    palette: {
      light: {
        background: "#f4f8f4",
        surface: "#ffffff",
        text: "#10261b",
        textMuted: "#4b6255",
        accent: "#0b6b4f",
        accentForeground: "#ffffff",
        border: "#c8d8cf",
      },
      dark: {
        background: "#0b1410",
        surface: "#13211a",
        text: "#eaf4ee",
        textMuted: "#a9bbaf",
        accent: "#5ac89f",
        accentForeground: "#04140d",
        border: "#2a3e33",
      },
    },
    typography: "mixed",
    density: "comfortable",
    radius: "soft",
  },
  {
    palette: {
      light: {
        background: "#f2f7fb",
        surface: "#ffffff",
        text: "#102131",
        textMuted: "#4a5f72",
        accent: "#0b5e8a",
        accentForeground: "#ffffff",
        border: "#c5d6e3",
      },
      dark: {
        background: "#0b131b",
        surface: "#12202c",
        text: "#e8f1f8",
        textMuted: "#a4b7c8",
        accent: "#5cb3e0",
        accentForeground: "#04121c",
        border: "#283b4c",
      },
    },
    typography: "mixed",
    density: "compact",
    radius: "soft",
  },
  {
    palette: {
      light: {
        background: "#faf6ef",
        surface: "#ffffff",
        text: "#261c0f",
        textMuted: "#6a5945",
        accent: "#8a4b0a",
        accentForeground: "#ffffff",
        border: "#e0d4c2",
      },
      dark: {
        background: "#15110b",
        surface: "#221b12",
        text: "#f7efe2",
        textMuted: "#c0b09a",
        accent: "#e5a94f",
        accentForeground: "#1c1304",
        border: "#3d3224",
      },
    },
    typography: "serif",
    density: "spacious",
    radius: "rounded",
  },
  {
    palette: {
      light: {
        background: "#faf3f8",
        surface: "#ffffff",
        text: "#241621",
        textMuted: "#665063",
        accent: "#8b2f63",
        accentForeground: "#ffffff",
        border: "#decbd8",
      },
      dark: {
        background: "#160f14",
        surface: "#241a22",
        text: "#f6ecf3",
        textMuted: "#c4adbf",
        accent: "#e08cbd",
        accentForeground: "#1f0b18",
        border: "#40303c",
      },
    },
    typography: "mixed",
    density: "comfortable",
    radius: "rounded",
  },
  {
    palette: {
      light: {
        background: "#f4f5fb",
        surface: "#ffffff",
        text: "#161a2e",
        textMuted: "#535a75",
        accent: "#3946b8",
        accentForeground: "#ffffff",
        border: "#cdd1e3",
      },
      dark: {
        background: "#0e101c",
        surface: "#181b2d",
        text: "#edeff9",
        textMuted: "#adb3cc",
        accent: "#8f9cf2",
        accentForeground: "#090b16",
        border: "#2f3450",
      },
    },
    typography: "sans",
    density: "compact",
    radius: "sharp",
  },
  {
    palette: {
      light: {
        background: "#f5f6f6",
        surface: "#ffffff",
        text: "#171b1b",
        textMuted: "#515b5b",
        accent: "#285a5a",
        accentForeground: "#ffffff",
        border: "#ced6d6",
      },
      dark: {
        background: "#101414",
        surface: "#1a2020",
        text: "#edf2f2",
        textMuted: "#aab7b7",
        accent: "#62c1bd",
        accentForeground: "#061616",
        border: "#2e3a3a",
      },
    },
    typography: "sans",
    density: "comfortable",
    radius: "soft",
  },
];

function hashSeed(seed: string): number {
  let hash = 2166136261 >>> 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return hash;
}

/** Pick a deterministic preset from an org name / visual direction seed. */
export function fallbackAppTheme(seed: string): AppTheme {
  const preset = APP_THEME_PRESETS[hashSeed(seed) % APP_THEME_PRESETS.length];
  return structuredClone(preset);
}
