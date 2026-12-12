import type { SpecPayload } from "../../../../lib/specs";

/**
 * Task 3.x customer request form: validation + payload mapping for the
 * per-org request page. Pure (no DB, no fetch) so it is unit-testable and
 * shared by the client form's pre-flight check and the success contract
 * (title + description required, area selector, creation via the existing
 * POST /api/specs transport as a `draft` spec stamped `createdBy:
 * "customer"`).
 */

export const REQUEST_AREAS = ["homepage", "pricing", "checkout", "branding", "content", "other"] as const;

export type RequestArea = (typeof REQUEST_AREAS)[number];

export interface RequestInput {
  title: string;
  description: string;
  area: string;
}

export type ParsedRequest =
  | { ok: true; value: { title: string; description: string; area: RequestArea } }
  | { ok: false; error: string };

/** Validate raw form fields; trims but never invents content. */
export function parseRequestInput(input: RequestInput): ParsedRequest {
  const title = input.title.trim();
  if (!title) return { ok: false, error: "Give your request a title." };
  const description = input.description.trim();
  if (!description) return { ok: false, error: "Describe the change you want — a sentence or two is enough." };
  if (!(REQUEST_AREAS as readonly string[]).includes(input.area)) {
    return {
      ok: false,
      error: `Pick which area this is about: ${REQUEST_AREAS.join(", ")}.`,
    };
  }
  return { ok: true, value: { title, description, area: input.area as RequestArea } };
}

/**
 * Map a validated request onto the structured spec payload. The free-text
 * description becomes the goal; the area selector is stored as an
 * `area:<name>` file-hint tag (there is no dedicated area column — the tag
 * keeps the mapping lossless until 3.x+ adds one, if ever).
 */
export function buildRequestPayload(value: { description: string; area: RequestArea }): SpecPayload {
  return { goals: [value.description], fileHints: [`area:${value.area}`] };
}
