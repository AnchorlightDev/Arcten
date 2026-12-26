import { parseDocument } from "yaml";

/** File names Arcten opens in its text editor. Anything else is for downloading. */
export const TEXT_FILE = /\.(txt|properties|ya?ml|json|toml|conf|cfg|ini|log|md|sk|csv|xml|mcmeta|sh)$/i;

/**
 * Check a JSON or YAML file before it is saved, so a typo doesn't stop a server from starting.
 * Returns what is wrong, or null when the file is fine or isn't a kind Arcten can check.
 */
export function validateStructuredFile(filePath: string, text: string): string | null {
  if (/\.json$/i.test(filePath)) {
    try {
      JSON.parse(text);
      return null;
    } catch (error) {
      const detail = error instanceof Error ? error.message : "The document is not valid JSON.";
      return `Fix the JSON syntax before saving: ${detail}`;
    }
  }
  if (/\.ya?ml$/i.test(filePath)) {
    const document = parseDocument(text, { uniqueKeys: true, strict: true });
    const firstError = document.errors[0];
    return firstError ? `Fix the YAML syntax before saving: ${firstError.message}` : null;
  }
  return null;
}
