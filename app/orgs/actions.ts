"use server";

/**
 * Task 3 wiring stub — Task 4 implements the real bodies in THIS file
 * (`app/orgs/actions.ts`). The `/orgs` and `/orgs/[slug]` pages import these
 * exact names, so the form wiring is fixed and `npm run build` passes in the
 * meantime. Every export is currently a no-op (returns void) instead of
 * touching the database.
 *
 * NOTE on signatures: form `action` props require
 * `(formData) => void | Promise<void>`, so the stubs return void. Task 4 may
 * widen the return to `{ ok } | { error }` (e.g. via `useActionState`) as long
 * as the export names and this file path stay the same.
 */

export async function createOrgAction(_formData: FormData): Promise<void> {
  return;
}

export async function generateAction(_slug: string): Promise<void> {
  return;
}

export async function iterateAction(_slug: string): Promise<void> {
  return;
}

export async function approveAction(_slug: string, _versionId: number): Promise<void> {
  return;
}

export async function releaseAction(_slug: string, _versionId: number): Promise<void> {
  return;
}

export async function rollbackAction(_slug: string): Promise<void> {
  return;
}

export async function resetPreviewAction(_slug: string, _formData?: FormData): Promise<void> {
  return;
}
