/**
 * Credential redaction for app data the CLI prints: field names that hold a
 * credential become `<redacted>`, and credential-shaped text inside strings
 * (Raft keys, bearer tokens, JWTs) is cut to its prefix.
 */
function isCredentialField(name: string): boolean {
  const normalized = name.replace(/[^a-z0-9]/gi, "").toLowerCase();
  return [
    "apikey",
    "authorization",
    "bearer",
    "cookie",
    "credential",
    "password",
    "secret",
    "session",
    "token",
  ].some((suffix) => normalized === suffix || normalized.endsWith(suffix));
}

export function redactCredentialText(value: string): string {
  return value
    .replace(/\b(sk_(?:agent|machine|computer|daemon)_)[A-Za-z0-9._-]+/g, "$1<redacted>")
    .replace(/\b(sap_)[A-Za-z0-9._-]+/g, "$1<redacted>")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1<redacted>")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, "<redacted>");
}

export function redactActionErrorValue(value: unknown, fieldName?: string): unknown {
  if (fieldName && isCredentialField(fieldName) && value !== null && value !== undefined) {
    return "<redacted>";
  }
  if (typeof value === "string") return redactCredentialText(value);
  if (Array.isArray(value)) return value.map((item) => redactActionErrorValue(item));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, redactActionErrorValue(item, key)]),
    );
  }
  return value;
}
