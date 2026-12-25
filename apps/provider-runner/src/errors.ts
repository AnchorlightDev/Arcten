import type { RunnerErrorCode } from "@arcten/core/provider-runner";

export class RunnerFailure extends Error {
  constructor(public code: RunnerErrorCode, message: string) {
    super(message);
  }
}

/** Provider text is untrusted and may quote a response body: keep it short, printable and free of tokens. */
export function safeText(raw: string, max = 300): string {
  return raw
    .replace(/eyJ[\w-]+(?:\.[\w-]*){0,2}/g, "[removed]")
    .replace(/\bbearer\s+\S+/gi, "[removed]")
    .replace(/\b(\w*(?:token|password|secret|code))(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1$2[removed]")
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .trim()
    .slice(0, max);
}
