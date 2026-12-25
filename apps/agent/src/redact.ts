/**
 * Secret redaction for agent error paths. Output from git, docker and
 * database tools can echo credentials (e.g. a remote URL with a token),
 * so every error message passes through here before reaching logs or
 * the control plane.
 */

const MASK = "********";

const SECRET_KEY =
  /pass(word)?|token|secret|private|credential|encryption.?key|access.?key|auth/i;

/** Strip `user:password@` userinfo from any URLs in the text. */
export function redactUrlCredentials(text: string): string {
  return text.replace(
    /([a-z][a-z0-9+.-]*:\/\/)([^\s/@:]+)(:[^\s/@]*)?@/gi,
    (_m, scheme: string) => `${scheme}${MASK}@`,
  );
}

/**
 * Replace every occurrence of each secret value with a mask.
 * Short values (< minLength) are ignored to avoid mangling output.
 */
export function redactSecrets(
  text: string,
  secrets: readonly string[],
  minLength = 4,
): string {
  let out = redactUrlCredentials(text);
  const sorted = [...new Set(secrets)]
    .filter((s) => s.length >= minLength)
    .sort((a, b) => b.length - a.length);
  for (const secret of sorted) {
    if (out.includes(secret)) out = out.split(secret).join(MASK);
  }
  return out;
}

/**
 * Walk request params and collect values that look like secrets:
 * anything under a key matching SECRET_KEY, every value of an `env`
 * map, build secret values, and secret file contents.
 */
export function collectSecrets(params: unknown): string[] {
  const out: string[] = [];
  const visit = (
    value: unknown,
    key: string,
    depth: number,
    forced: boolean,
  ): void => {
    if (depth > 8 || value === null || value === undefined) return;
    if (typeof value === "string") {
      if ((forced || SECRET_KEY.test(key)) && value.length >= 4) out.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, key, depth + 1, forced);
      return;
    }
    if (typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const forceChild =
          forced ||
          k === "env" ||
          (key === "buildSecrets" && k === "value") ||
          (key === "secretFiles" && k === "content");
        visit(v, k, depth + 1, forceChild);
      }
    }
  };
  visit(params, "", 0, false);
  for (const s of [...out]) {
    const encoded = encodeURIComponent(s);
    if (encoded !== s) out.push(encoded);
  }
  return out;
}
