import type { RunnerErrorCode } from "@arcten/core/provider-runner";

export class RunnerFailure extends Error {
  constructor(public code: RunnerErrorCode, message: string) {
    super(message);
  }
}

/** The longest console line Arcten keeps. Longer ones are cut. */
const MAX_CONSOLE_LINE = 4000;

/**
 * A console line, made safe to show. It comes from the game server, where players can write almost
 * anything, so colour codes and control characters are removed. Tabs and line breaks stay.
 */
export function consoleText(raw: string): string {
  return raw
    .replace(/\u001b\[[0-9;?]*[ -\/]*[@-~]/g, "") // colours and cursor moves
    .replace(/\u001b[@-_]/g, "") // other two-character escapes
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]+/g, "")
    .replace(/\s+$/, "")
    .slice(0, MAX_CONSOLE_LINE);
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
