import type { ScenarioActor } from "./contracts";
import type { OperationAttemptResult } from "./execution";

export interface ActorCredentials {
  email: string;
  password: string;
}

export interface HttpOperationExecutorOptions {
  webUrl: string;
  organizationId: string;
  credentialsFor: (actor: ScenarioActor) => ActorCredentials;
  fetchImpl?: typeof fetch;
}

interface ApiRecord {
  id: string;
  entity_key: string;
  data: Record<string, unknown>;
}

function matches(record: ApiRecord, expected: Record<string, unknown>): boolean {
  for (const [key, value] of Object.entries(expected)) {
    if (key === "id") {
      if (record.id !== String(value)) return false;
      continue;
    }
    if (record.data[key] !== value) return false;
  }
  return true;
}

function responseCookies(response: Response): Record<string, string> {
  const getSetCookie = (response.headers as Headers & { getSetCookie?: () => string[] }).getSetCookie;
  const cookies = typeof getSetCookie === "function" ? getSetCookie.call(response.headers) : [response.headers.get("set-cookie") ?? ""];
  const parsed: Record<string, string> = {};
  for (const cookie of cookies) {
    const pair = cookie.split(";")[0] ?? "";
    const index = pair.indexOf("=");
    if (index > 0) parsed[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
  }
  return parsed;
}

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");
}

/**
 * Candidate-facing operation adapter used for explicit negative-control steps.
 * It talks to the candidate's public HTTP API as the declared actor and never
 * decides verification outcomes: it only reports whether the candidate
 * accepted or rejected the attempted operation.
 */
export function createHttpOperationExecutor(options: HttpOperationExecutorOptions) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const baseUrl = options.webUrl.replace(/\/+$/, "");
  const orgId = encodeURIComponent(options.organizationId);

  async function login(actor: ScenarioActor): Promise<{ cookie: string; csrf: string | null }> {
    const credentials = options.credentialsFor(actor);
    const response = await fetchImpl(`${baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: credentials.email, password: credentials.password }),
    });
    if (!response.ok) {
      throw new Error(`candidate login failed for actor ${actor.id}: HTTP ${response.status}`);
    }
    const cookies = responseCookies(response);
    if (!cookies.bop_session) throw new Error(`candidate login returned no session cookie for actor ${actor.id}`);
    // The API issues the readable double-submit CSRF cookie on safe responses.
    const me = await fetchImpl(`${baseUrl}/api/v1/auth/me`, {
      headers: { Cookie: cookieHeader(cookies) },
    });
    Object.assign(cookies, responseCookies(me));
    return { cookie: cookieHeader(cookies), csrf: cookies.csrf_token ?? null };
  }

  return async function executeOperation(
    actor: ScenarioActor,
    operation: string,
    input: Record<string, unknown>
  ): Promise<OperationAttemptResult> {
    const { cookie, csrf } = await login(actor);
    const mutationHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      Cookie: cookie,
      ...(csrf ? { "X-CSRF-Token": csrf } : {}),
    };
    if (operation === "record.transition") {
      const entityKey = String(input.entityKey ?? "");
      const to = String(input.to ?? "");
      const match = input.match && typeof input.match === "object" && !Array.isArray(input.match)
        ? (input.match as Record<string, unknown>)
        : {};
      if (!entityKey || !to) {
        throw new Error("record.transition requires entityKey and to");
      }
      const listResponse = await fetchImpl(
        `${baseUrl}/api/v1/orgs/${orgId}/app/entities/${encodeURIComponent(entityKey)}/records?limit=100`,
        { headers: { Cookie: cookie } }
      );
      if (!listResponse.ok) {
        throw new Error(`candidate record list failed: HTTP ${listResponse.status}`);
      }
      const listBody = (await listResponse.json()) as { data?: ApiRecord[] };
      const target = (listBody.data ?? []).find((record) => matches(record, match));
      if (!target) {
        throw new Error(`candidate record not found for operation ${operation}`);
      }
      const response = await fetchImpl(
        `${baseUrl}/api/v1/orgs/${orgId}/app/entities/${encodeURIComponent(entityKey)}/records/${encodeURIComponent(target.id)}/transition`,
        {
          method: "POST",
          headers: mutationHeaders,
          body: JSON.stringify({ to }),
        }
      );
      let detail: unknown = null;
      const text = await response.text();
      if (text) {
        try {
          detail = JSON.parse(text);
        } catch {
          detail = text.slice(0, 500);
        }
      }
      return { rejected: !response.ok, status: response.status, detail };
    }
    if (operation === "record.create") {
      const entityKey = String(input.entityKey ?? "");
      if (!entityKey) throw new Error("record.create requires entityKey");
      const sourceData = input.data && typeof input.data === "object" && !Array.isArray(input.data)
        ? { ...(input.data as Record<string, unknown>) }
        : {};
      const lookups = input.relationLookup && typeof input.relationLookup === "object" && !Array.isArray(input.relationLookup)
        ? (input.relationLookup as Record<string, { entityKey?: unknown; field?: unknown; value?: unknown }>)
        : {};
      for (const [field, lookup] of Object.entries(lookups)) {
        const targetEntityKey = String(lookup.entityKey ?? "");
        const lookupField = String(lookup.field ?? "");
        if (!targetEntityKey || !lookupField) {
          throw new Error(`record.create relationLookup for ${field} requires entityKey and field`);
        }
        const targetList = await fetchImpl(
          `${baseUrl}/api/v1/orgs/${orgId}/app/entities/${encodeURIComponent(targetEntityKey)}/records?limit=100`,
          { headers: { Cookie: cookie } }
        );
        if (!targetList.ok) {
          throw new Error(`candidate relation lookup failed for ${targetEntityKey}: HTTP ${targetList.status}`);
        }
        const targetBody = (await targetList.json()) as { data?: ApiRecord[] };
        const found = (targetBody.data ?? []).find((record) => record.data[lookupField] === lookup.value);
        if (!found) {
          throw new Error(`candidate relation lookup found no ${targetEntityKey} with ${lookupField}=${String(lookup.value)}`);
        }
        sourceData[field] = found.id;
      }
      const response = await fetchImpl(
        `${baseUrl}/api/v1/orgs/${orgId}/app/entities/${encodeURIComponent(entityKey)}/records`,
        {
          method: "POST",
          headers: mutationHeaders,
          body: JSON.stringify({ data: sourceData }),
        }
      );
      let detail: unknown = null;
      const text = await response.text();
      if (text) {
        try {
          detail = JSON.parse(text);
        } catch {
          detail = text.slice(0, 500);
        }
      }
      return { rejected: !response.ok, status: response.status, detail };
    }
    throw new Error(`unsupported candidate operation ${JSON.stringify(operation)}`);
  };
}
