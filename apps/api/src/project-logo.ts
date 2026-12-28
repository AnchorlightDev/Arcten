import { ApiError } from "./http.js";

export const MAX_LOGO_BYTES = 1024 * 1024;

/** Where a project's logo is served. The address changes with the image, so browsers can keep each one. */
export const projectLogoUrl = (orgId: string, projectId: string, sha256: string | null) =>
  sha256 ? `/api/v1/organizations/${orgId}/projects/${projectId}/logo?v=${sha256.slice(0, 16)}` : null;

/** What an image really is, read from its first bytes. SVG is left out on purpose: it can carry scripts. */
export function logoType(body: Buffer): "image/png" | "image/jpeg" | "image/webp" {
  if (body.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (body.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (body.toString("latin1", 0, 4) === "RIFF" && body.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  throw new ApiError(400, "not_an_image", "Choose a PNG, JPEG or WebP image.");
}
