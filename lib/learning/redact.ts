/**
 * Conservative secret redaction for learning artifacts.
 *
 * Applied before any prompt/response/artifact content is persisted into the
 * knowledge/experience store. Raw execution telemetry elsewhere is untouched.
 */

const PATTERNS: Array<{ name: string; regex: RegExp; replace: string }> = [
  { name: "private_key", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replace: "[REDACTED_PRIVATE_KEY]" },
  { name: "bearer", regex: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replace: "Bearer [REDACTED]" },
  { name: "api_key_assignment", regex: /\b([A-Z0-9_]*(?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY)[A-Z0-9_]*)\s*([=:])\s*["']?([^\s"',;]{4,})["']?/gi, replace: "$1$2[REDACTED]" },
  { name: "sk_token", regex: /\bsk-[A-Za-z0-9_-]{12,}\b/g, replace: "[REDACTED_TOKEN]" },
  { name: "aws_access_key", regex: /\bAKIA[0-9A-Z]{16}\b/g, replace: "[REDACTED_AWS_KEY]" },
  { name: "github_token", regex: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replace: "[REDACTED_GH_TOKEN]" },
  { name: "basic_auth_url", regex: /(https?:\/\/)[^\s/:@]+:[^\s/@]+@/gi, replace: "$1[REDACTED]@" },
];

export function redactSecrets(text: string): { text: string; redacted: boolean; matches: string[] } {
  let out = text;
  const matches: string[] = [];
  for (const pattern of PATTERNS) {
    pattern.regex.lastIndex = 0;
    if (pattern.regex.test(out)) {
      matches.push(pattern.name);
      pattern.regex.lastIndex = 0;
      out = out.replace(pattern.regex, pattern.replace);
    }
  }
  return { text: out, redacted: matches.length > 0, matches };
}

export function redactValue(value: unknown): unknown {
  if (typeof value === "string") return redactSecrets(value).text;
  if (Array.isArray(value)) return value.map((item) => redactValue(item));
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (/(api[_-]?key|secret|token|password|credential|private[_-]?key)$/i.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactValue(item);
      }
    }
    return out;
  }
  return value;
}
