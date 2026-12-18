# App Spec v1 visual theming (`app.theme`)

VEYRA Builder customizes the preview's visual design from declarative App Spec
data instead of a fixed baseline palette. Every app spec may carry an optional
`app.theme` block; existing specs without it remain valid and keep the default
VEYRA tokens.

## Schema

```json
{
  "app": {
    "name": "Harborview Ops",
    "theme": {
      "palette": {
        "light": {
          "background": "#f4f8f4",
          "surface": "#ffffff",
          "text": "#10261b",
          "textMuted": "#4b6255",
          "accent": "#0b6b4f",
          "accentForeground": "#ffffff",
          "border": "#c8d8cf"
        },
        "dark": {
          "background": "#0b1410",
          "surface": "#13211a",
          "text": "#eaf4ee",
          "textMuted": "#a9bbaf",
          "accent": "#5ac89f",
          "accentForeground": "#04140d",
          "border": "#2a3e33"
        }
      },
      "typography": "mixed",
      "density": "comfortable",
      "radius": "soft"
    }
  }
}
```

- Colors are strict `#rrggbb` hex values for all seven palette roles in both
  `light` and `dark` palettes.
- `validateAppSpec` (`lib/app-spec.ts`) enforces WCAG contrast >= 4.5:1 for
  text/textMuted/accent against background/surface and for accentForeground
  against accent.
- `typography` is `sans`, `serif`, or `mixed`; `density` is `compact`,
  `comfortable`, or `spacious`; `radius` is `sharp`, `soft`, or `rounded`.

## Capture and generation flow

1. **Setup UI / brief revision** — `/orgs/[slug]/setup` has a **Visual
   direction** field (`visual_direction` on `customization_brief_revisions`,
   migration `000013_brief_visual_direction.sql`). It is inherited by later
   revisions unless replaced.
2. **Discovery** — `worker/discovery.ts` and `worker/discovery-audit.ts` pass
   the visual direction into blueprint generation, audit coverage of
   `spec.app.theme`, and repair missing/inaccessible themes. The offline
   fallback picks a deterministic accessible preset from `lib/app-theme.ts`.
3. **Pipeline** — plan and implement prompts (`worker/pipeline.ts`) require
   applying `app.theme` through CSS design tokens/variables, typography,
   density, and radius, and forbid freezing the baseline palette. Visual
   feedback updates `app.theme` plus frontend token usage. Deterministic
   acceptance (`lib/acceptance-checks.ts`) fails if the effective spec drops or
   changes a required `app.theme`; vision review (`worker/review.ts`) checks
   that the captured candidate visibly applies the theme and flags missing,
   unapplied, or mismatched themes as high/critical defects.
4. **Runtime** — the baseline app renderer (`frontend/components/app/` in the
   Builder base repo) consumes `app.theme` from the fetched App Spec. 
   `AppSpecProvider` mounts `AppThemeStyle`, which emits scoped CSS custom
   properties under `[data-app-theme]` and dark overrides under
   `[data-theme="dark"] [data-app-theme]`. The org shell layout carries the
   `data-app-theme` scope, so both shell chrome and generated app pages reflect
   the theme's palettes, typography, spacing density, and radii.

## Safety boundaries

- Theme data is visual customization only, never domain overreach; discovery
  may not invent entities/features from visual direction.
- Runtime CSS emits only validated hex colors and fixed enums; malformed values
  produce no stylesheet rather than injecting CSS.
- Optional field: omitting `app.theme` preserves backward compatibility and
  existing tests/specs.
- Existing preview worktrees pick up runtime support from new baseline
  iterations or fresh generations; older active previews keep their built
  frontend until rebuilt.
