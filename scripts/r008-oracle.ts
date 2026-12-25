/**
 * R-008 deterministic customer oracle.
 *
 * Implements the three operations defined in docs/experiments/R-008-protocol.md section 5:
 *   - answer_question
 *   - respond_to_recommendation
 *   - respond_to_change_request
 *
 * The oracle is deterministic: identical (operation, normalized input, dossier hash) always
 * yields an identical response payload. It never calls a model, never paraphrases dossier text,
 * and never invents information beyond the frozen dossier. Responses copy dossier text.
 *
 * Policy clause syntax used in dossier decisionPolicy fields:
 *   touch:<flag>          matches when recommendation.touches contains <flag>
 *   contains:<phrase>     matches when normalized request text contains <phrase>
 *   option:<text>         same as contains:<text> (option wording from the dossier)
 *   top-ranked-option     matches when request text contains the top-ranked option
 *                         or covers at least 60% of its tokens
 * Any other clause is treated as contains:<clause>.
 *
 * Negation handling (policy evaluation version 2): for clauses used in `constraints` and
 * `rejectIf`, a contains/option/top-ranked match does not fire when every occurrence of the
 * matched phrase is directly preceded (within four tokens) by a negation marker such as
 * "not", "no", "never", "without", "cannot", or "avoid". This prevents rejecting a
 * recommendation that agrees with the customer by stating the opposite negatively, for
 * example "front desk can cancel; do not require manager approval".
 */

import { createHash } from "node:crypto";
import { readFileSync, appendFileSync } from "node:fs";
import { resolve } from "node:path";

export type DossierStatus = "known" | "unknown" | "undecided";

export interface DecisionPolicy {
  constraints?: string[];
  acceptIf?: string[];
  rejectIf?: string[];
  modifyTo?: {
    when?: string[];
    payload?: Record<string, unknown>;
    reason?: string;
  } | null;
}

export interface DossierEntry {
  id: string;
  topic: string;
  aliases?: string[];
  status: DossierStatus;
  answer?: string;
  options?: string[];
  preferenceRanking?: string[];
  decisionPolicy?: DecisionPolicy | null;
}

export interface Dossier {
  schemaVersion: string;
  businessId: string;
  businessName?: string;
  sourceBriefSha256?: string;
  frozenAt?: string;
  author?: Record<string, unknown>;
  entries: DossierEntry[];
}

export interface OracleRecommendation {
  topic?: string;
  title?: string;
  recommendation?: string;
  description?: string;
  decisionClass?: string;
  touches?: string[];
}

export interface OracleChangeRequest {
  topic?: string;
  summary?: string;
  description?: string;
  affectedElements?: string[];
  decisionClass?: string;
  touches?: string[];
  proposedDelta?: unknown;
}

export interface OracleResponse {
  operation: "answer_question" | "respond_to_recommendation" | "respond_to_change_request";
  businessId: string;
  status?: string;
  outcome?: string;
  matchedEntryId?: string | null;
  matchedEntryIds?: string[];
  answer?: string | null;
  options?: string[];
  matches?: Array<{
    entryId: string;
    topic: string;
    status: DossierStatus;
    answer: string | null;
    options?: string[];
  }>;
  method?: "exact" | "overlap" | "none";
  gap?: boolean;
  reason?: string;
  policyApplied?: string | null;
  modifiedPayload?: Record<string, unknown> | null;
}

export const TOKEN_OVERLAP_THRESHOLD = 0.6;
export const MAX_QUESTION_MATCHES = 2;

const UNMATCHED_ANSWER =
  "Not covered by the customer dossier. Treat as unknown and ask the customer to confirm.";
const UNDECIDED_ANSWER = "The customer has not decided this yet.";

const STOP_WORDS = new Set([
  "the", "a", "an", "of", "to", "for", "in", "on", "at", "by", "with", "and", "or",
  "is", "are", "was", "were", "do", "does", "did", "you", "your", "we", "our", "i",
  "can", "could", "should", "would", "will", "how", "what", "when", "who", "where",
  "why", "it", "this", "that", "be", "there", "have", "has", "need", "needs",
  "if", "per", "from", "about", "any", "all", "much", "many", "some", "there",
]);

const QUESTION_PREFIXES = [
  "how do you", "how does", "how do", "how are", "how is", "how",
  "what do you", "what does", "what is", "what are", "what",
  "who is", "who can", "who do", "who",
  "when do", "when does", "when is", "when",
  "where do", "where does", "where is", "where",
  "why do", "why does", "why",
  "do you", "does the", "does", "do",
  "is there", "are there", "is", "are",
  "can you", "can i", "can we", "could you", "should we", "should",
];

export function normalizeText(input: string): string {
  let text = String(input ?? "")
    .toLowerCase()
    .replace(/[_\-/]+/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  let changed = true;
  while (changed) {
    changed = false;
    for (const prefix of QUESTION_PREFIXES) {
      if (text === prefix) {
        text = "";
        changed = true;
        break;
      }
      if (text.startsWith(prefix + " ")) {
        text = text.slice(prefix.length + 1).trim();
        changed = true;
        break;
      }
    }
  }
  return text;
}

export function tokenize(input: string): string[] {
  const normalized = normalizeText(input);
  if (!normalized) return [];
  return normalized
    .split(" ")
    .filter((token) => token.length > 0 && !STOP_WORDS.has(token));
}

function entryTokens(entry: DossierEntry): Set<string> {
  const tokens = new Set<string>();
  for (const token of tokenize(entry.topic)) tokens.add(token);
  for (const alias of entry.aliases ?? []) {
    for (const token of tokenize(alias)) tokens.add(token);
  }
  for (const token of tokenize(entry.topic.replace(/_/g, " "))) tokens.add(token);
  return tokens;
}

function entryExactKeys(entry: DossierEntry): Set<string> {
  const keys = new Set<string>();
  keys.add(normalizeText(entry.topic));
  keys.add(normalizeText(entry.topic.replace(/_/g, " ")));
  for (const alias of entry.aliases ?? []) keys.add(normalizeText(alias));
  return keys;
}

export function parseJsonUtf8(text: string): unknown {
  return JSON.parse(text.replace(/^\uFEFF/, ""));
}

export function loadDossier(path: string): { dossier: Dossier; sha256: string; path: string } {
  const resolved = resolve(path);
  const raw = readFileSync(resolved, "utf8");
  const dossier = parseJsonUtf8(raw) as Dossier;
  if (!dossier || !Array.isArray(dossier.entries)) {
    throw new Error(`Invalid dossier: ${resolved}`);
  }
  const sha256 = createHash("sha256").update(raw, "utf8").digest("hex");
  return { dossier, sha256, path: resolved };
}

interface QuestionMatch {
  entry: DossierEntry;
  index: number;
  score: number;
  method: "exact" | "overlap";
}

function findQuestionMatches(dossier: Dossier, question: string): QuestionMatch[] {
  const normalized = normalizeText(question);
  if (!normalized) return [];

  const exact: QuestionMatch[] = [];
  dossier.entries.forEach((entry, index) => {
    if (entryExactKeys(entry).has(normalized)) {
      exact.push({ entry, index, score: 1, method: "exact" });
    }
  });
  if (exact.length > 0) {
    return exact.sort((a, b) => a.index - b.index).slice(0, MAX_QUESTION_MATCHES);
  }

  const queryTokens = new Set(tokenize(question));
  if (queryTokens.size === 0) return [];
  const overlap: QuestionMatch[] = [];
  dossier.entries.forEach((entry, index) => {
    const tokens = entryTokens(entry);
    let hits = 0;
    for (const token of queryTokens) {
      if (tokens.has(token)) hits += 1;
    }
    const score = hits / queryTokens.size;
    if (score >= TOKEN_OVERLAP_THRESHOLD) {
      overlap.push({ entry, index, score, method: "overlap" });
    }
  });
  overlap.sort((a, b) => b.score - a.score || a.index - b.index);
  return overlap.slice(0, MAX_QUESTION_MATCHES).sort((a, b) => a.index - b.index);
}

export function answerQuestion(dossier: Dossier, question: string): OracleResponse {
  const matches = findQuestionMatches(dossier, question);
  if (matches.length === 0) {
    return {
      operation: "answer_question",
      businessId: dossier.businessId,
      status: "unknown",
      matchedEntryId: null,
      matchedEntryIds: [],
      matches: [],
      answer: UNMATCHED_ANSWER,
      method: "none",
      gap: true,
    };
  }

  const mapped = matches.map(({ entry }) => ({
    entryId: entry.id,
    topic: entry.topic,
    status: entry.status,
    answer:
      entry.status === "known"
        ? entry.answer ?? null
        : entry.status === "unknown"
          ? entry.answer ?? null
          : UNDECIDED_ANSWER,
    ...(entry.status === "undecided" && entry.options ? { options: [...entry.options] } : {}),
  }));

  if (mapped.length === 1) {
    const single = mapped[0];
    return {
      operation: "answer_question",
      businessId: dossier.businessId,
      status: single.status,
      matchedEntryId: single.entryId,
      matchedEntryIds: [single.entryId],
      matches: mapped,
      answer: single.answer,
      ...(single.options ? { options: single.options } : {}),
      method: matches[0].method,
      gap: false,
    };
  }

  const first = mapped[0];
  const combinedStatus =
    mapped.every((m) => m.status === first.status) ? first.status : "mixed";
  return {
    operation: "answer_question",
    businessId: dossier.businessId,
    status: combinedStatus,
    matchedEntryId: null,
    matchedEntryIds: mapped.map((m) => m.entryId),
    matches: mapped,
    answer: null,
    method: matches[0].method,
    gap: false,
  };
}

function requestText(request: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ["title", "recommendation", "description", "summary", "name"]) {
    const value = request[key];
    if (typeof value === "string" && value.trim()) parts.push(value.trim());
  }
  if (request.proposedDelta !== undefined && request.proposedDelta !== null) {
    parts.push(JSON.stringify(request.proposedDelta));
  }
  if (request.affectedElements && Array.isArray(request.affectedElements)) {
    parts.push(request.affectedElements.map((item) => String(item)).join(" "));
  }
  return parts.join(" ");
}

const NEGATION_TOKENS = new Set([
  "not", "no", "never", "without", "cannot", "cant", "dont", "doesnt", "isnt",
  "arent", "shouldnt", "wouldnt", "wont", "avoid", "avoiding", "non", "zero",
  "none", "neither", "nor",
]);

function phraseMatchesUnnegated(normalizedText: string, phrase: string): boolean {
  if (!phrase) return false;
  const textTokens = normalizedText.split(" ").filter((token) => token.length > 0);
  const phraseTokens = phrase.split(" ").filter((token) => token.length > 0);
  if (phraseTokens.length === 0) return false;
  let index = 0;
  while (index <= textTokens.length - phraseTokens.length) {
    let matches = true;
    for (let offset = 0; offset < phraseTokens.length; offset += 1) {
      if (textTokens[index + offset] !== phraseTokens[offset]) {
        matches = false;
        break;
      }
    }
    if (!matches) {
      index += 1;
      continue;
    }
    const windowStart = Math.max(0, index - 4);
    let negated = false;
    for (let cursor = windowStart; cursor < index; cursor += 1) {
      if (NEGATION_TOKENS.has(textTokens[cursor])) {
        negated = true;
        break;
      }
    }
    if (!negated) return true;
    index += phraseTokens.length;
  }
  return false;
}

function evaluatePolicyClause(
  clause: string,
  entry: DossierEntry,
  normalizedText: string,
  touches: Set<string>,
  negationAware: boolean,
): boolean {
  const normalizedClause = normalizeText(clause);
  if (!normalizedClause) return false;

  if (normalizedClause.startsWith("touch ")) {
    const flag = normalizeText(clause.slice(clause.indexOf(":") + 1)).replace(/ /g, "_");
    return touches.has(flag);
  }

  const matchPhrase = (phrase: string): boolean => {
    if (phrase.length === 0) return false;
    if (negationAware) return phraseMatchesUnnegated(normalizedText, phrase);
    return normalizedText.includes(phrase);
  };

  if (normalizedClause.startsWith("contains ")) {
    const phrase = normalizeText(clause.slice(clause.indexOf(":") + 1));
    return matchPhrase(phrase);
  }
  if (normalizedClause.startsWith("option ")) {
    const option = normalizeText(clause.slice(clause.indexOf(":") + 1));
    return matchPhrase(option);
  }
  if (
    normalizedClause === "top ranked option" ||
    normalizedClause === "recommendation matches top ranked option"
  ) {
    const top = entry.preferenceRanking?.[0];
    if (!top) return false;
    const normalizedTop = normalizeText(top);
    if (matchPhrase(normalizedTop)) return true;
    const topTokens = tokenize(top);
    if (topTokens.length === 0) return false;
    const textTokens = new Set(tokenize(normalizedText));
    const hits = topTokens.filter((token) => textTokens.has(token)).length;
    return hits / topTokens.length >= TOKEN_OVERLAP_THRESHOLD;
  }
  return matchPhrase(normalizedClause);
}

function matchEntryForDecision(
  dossier: Dossier,
  keys: string[],
): DossierEntry | null {
  for (const key of keys) {
    if (!key) continue;
    let candidate = key;
    if (candidate.startsWith("dossier:")) candidate = candidate.slice("dossier:".length);
    const normalized = normalizeText(candidate);
    if (!normalized) continue;
    const matches = dossier.entries.filter((entry) => {
      if (entry.id.toLowerCase() === candidate.toLowerCase()) return true;
      return entryExactKeys(entry).has(normalized);
    });
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return null;
  }
  return null;
}

function evaluateDecision(
  dossier: Dossier,
  keys: string[],
  request: Record<string, unknown>,
  operation: "respond_to_recommendation" | "respond_to_change_request",
): OracleResponse {
  const entry = matchEntryForDecision(dossier, keys);
  const payloadTouches = Array.isArray(request.touches)
    ? request.touches.map((item) => normalizeText(String(item)).replace(/ /g, "_"))
    : [];
  const touches = new Set(payloadTouches);
  const text = requestText(request);
  const normalizedText = normalizeText(text);

  if (!entry || !entry.decisionPolicy) {
    return {
      operation,
      businessId: dossier.businessId,
      outcome: "unknown_requires_confirmation",
      matchedEntryId: entry?.id ?? null,
      reason: !entry
        ? "No matching dossier entry for the request topic."
        : "Dossier entry has no decision policy; the customer must confirm directly.",
      policyApplied: null,
      modifiedPayload: null,
    };
  }

  const policy = entry.decisionPolicy;
  const check = (clause: string, negationAware = false) =>
    evaluatePolicyClause(clause, entry, normalizedText, touches, negationAware);

  for (const clause of policy.constraints ?? []) {
    if (check(clause, true)) {
      return {
        operation,
        businessId: dossier.businessId,
        outcome: "reject",
        matchedEntryId: entry.id,
        reason: `Constraint matched: ${clause}`,
        policyApplied: "constraint",
        modifiedPayload: null,
      };
    }
  }

  for (const clause of policy.rejectIf ?? []) {
    if (check(clause, true)) {
      return {
        operation,
        businessId: dossier.businessId,
        outcome: "reject",
        matchedEntryId: entry.id,
        reason: `Reject clause matched: ${clause}`,
        policyApplied: "rejectIf",
        modifiedPayload: null,
      };
    }
  }

  if (policy.modifyTo) {
    const when = policy.modifyTo.when ?? [];
    const modifyApplies = when.length === 0 || when.every((clause) => check(clause));
    if (modifyApplies) {
      return {
        operation,
        businessId: dossier.businessId,
        outcome: "modify",
        matchedEntryId: entry.id,
        reason: policy.modifyTo.reason ?? "Customer policy modifies the recommendation.",
        policyApplied: "modifyTo",
        modifiedPayload: policy.modifyTo.payload ?? {},
      };
    }
  }

  for (const clause of policy.acceptIf ?? []) {
    if (check(clause)) {
      return {
        operation,
        businessId: dossier.businessId,
        outcome: "confirm",
        matchedEntryId: entry.id,
        reason: `Accept clause matched: ${clause}`,
        policyApplied: "acceptIf",
        modifiedPayload: null,
      };
    }
  }

  return {
    operation,
    businessId: dossier.businessId,
    outcome: "unknown_requires_confirmation",
    matchedEntryId: entry.id,
    reason: "No decision policy clause matched; fail-closed.",
    policyApplied: null,
    modifiedPayload: null,
  };
}

export function respondToRecommendation(
  dossier: Dossier,
  recommendation: OracleRecommendation,
): OracleResponse {
  const request = recommendation as unknown as Record<string, unknown>;
  const keys = [recommendation.topic, recommendation.title].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  return evaluateDecision(dossier, keys, request, "respond_to_recommendation");
}

export function respondToChangeRequest(
  dossier: Dossier,
  changeRequest: OracleChangeRequest,
): OracleResponse {
  const request = changeRequest as unknown as Record<string, unknown>;
  const keys: string[] = [];
  if (typeof changeRequest.topic === "string") keys.push(changeRequest.topic);
  if (Array.isArray(changeRequest.affectedElements)) {
    for (const item of changeRequest.affectedElements) keys.push(String(item));
  }
  if (keys.length === 0 && typeof changeRequest.summary === "string") {
    keys.push(changeRequest.summary);
  }
  return evaluateDecision(dossier, keys, request, "respond_to_change_request");
}

export interface OracleLogRecord {
  runId?: string;
  arm?: string;
  businessId: string;
  operation: string;
  rawRequest: unknown;
  normalizedKey: string;
  matchMethod: string;
  matchedEntryIds: string[];
  response: OracleResponse;
  dossierSha256: string;
  loggedAt: string;
}

export function logInteraction(path: string, record: OracleLogRecord): void {
  appendFileSync(resolve(path), JSON.stringify(record) + "\n", "utf8");
}

export function handleRequest(
  dossier: Dossier,
  operation: OracleResponse["operation"],
  input: unknown,
): OracleResponse {
  if (operation === "answer_question") {
    const question =
      typeof input === "string"
        ? input
        : typeof (input as { question?: unknown })?.question === "string"
          ? ((input as { question: string }).question)
          : "";
    if (!question) throw new Error("answer_question requires a question string");
    return answerQuestion(dossier, question);
  }
  if (operation === "respond_to_recommendation") {
    if (!input || typeof input !== "object") {
      throw new Error("respond_to_recommendation requires a recommendation object");
    }
    return respondToRecommendation(dossier, input as OracleRecommendation);
  }
  if (operation === "respond_to_change_request") {
    if (!input || typeof input !== "object") {
      throw new Error("respond_to_change_request requires a change request object");
    }
    return respondToChangeRequest(dossier, input as OracleChangeRequest);
  }
  throw new Error(`Unknown oracle operation: ${String(operation)}`);
}

function argValue(args: string[], name: string): string | null {
  const index = args.indexOf(name);
  if (index === -1) return null;
  const value = args[index + 1];
  return value === undefined ? null : value;
}

function main(): void {
  const args = process.argv.slice(2);
  const operation = (argValue(args, "--operation") ?? args[0] ?? "") as OracleResponse["operation"];
  const dossierPath = argValue(args, "--dossier");
  const inputPath = argValue(args, "--input");
  const logPath = argValue(args, "--log");
  const runId = argValue(args, "--run-id") ?? undefined;
  const arm = argValue(args, "--arm") ?? undefined;

  if (!dossierPath) {
    throw new Error("Usage: tsx scripts/r008-oracle.ts <operation> --dossier <path> [--input <json|->] [--log <path>]");
  }
  const { dossier, sha256 } = loadDossier(dossierPath);

  let rawInput: unknown;
  if (!inputPath || inputPath === "-") {
    const chunks: string[] = [];
    for (const chunk of processStdIn()) chunks.push(chunk);
    rawInput = chunks.length > 0 ? parseJsonUtf8(chunks.join("")) : null;
  } else {
    rawInput = parseJsonUtf8(readFileSync(resolve(inputPath), "utf8"));
  }

  const response = handleRequest(dossier, operation, rawInput);
  if (logPath) {
    const normalizedKey = operation === "answer_question"
      ? normalizeText(typeof rawInput === "string" ? rawInput : String((rawInput as { question?: unknown })?.question ?? ""))
      : normalizeText(requestText((rawInput ?? {}) as Record<string, unknown>));
    logInteraction(logPath, {
      runId,
      arm,
      businessId: dossier.businessId,
      operation,
      rawRequest: rawInput,
      normalizedKey,
      matchMethod: response.method ?? response.policyApplied ?? "none",
      matchedEntryIds: response.matchedEntryIds ?? (response.matchedEntryId ? [response.matchedEntryId] : []),
      response,
      dossierSha256: sha256,
      loggedAt: new Date().toISOString(),
    });
  }
  process.stdout.write(JSON.stringify(response, null, 2) + "\n");
}

function processStdIn(): string[] {
  if (process.stdin.isTTY) return [];
  const data = readFileSync(0, "utf8");
  return data ? [data] : [];
}

const isDirectRun =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]).toLowerCase().includes("r008-oracle");

if (isDirectRun) {
  main();
}
