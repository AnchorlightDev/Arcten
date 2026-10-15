/**
 * Uploaded jars are delivered to nodes over plain HTTPS from the control plane, using a short-lived
 * signed link (HMAC over jar + node + expiry, key derived from the master key). The link is created at
 * dispatch time and never stored; the node still verifies the jar's sha256 before running it.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { MasterKey } from "./secrets.js";

const LINK_TTL_S = 15 * 60;
export const JAR_PLACEHOLDER = "lodestar-jar:";

const keyFor = (mk: MasterKey) => createHmac("sha256", mk.key).update("lodestar-jar-download-v1").digest();
const mac = (mk: MasterKey, jarId: string, nodeId: string, exp: number) => createHmac("sha256", keyFor(mk)).update(`${jarId}.${nodeId}.${exp}`).digest("base64url");

/** Path (relative to the control plane URL the node enrolled with). The agent receives it as "cp:<path>". */
export function signedJarPath(mk: MasterKey, jarId: string, nodeId: string, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + LINK_TTL_S;
  return `/api/v1/agent/jars/${jarId}?node=${nodeId}&exp=${exp}&sig=${mac(mk, jarId, nodeId, exp)}`;
}

export function verifyJarLink(mk: MasterKey, jarId: string, nodeId: string, exp: number, sig: string, now = Date.now()): "ok" | "expired" | "invalid" {
  const want = Buffer.from(mac(mk, jarId, nodeId, exp));
  const got = Buffer.from(sig ?? "");
  if (want.length !== got.length || !timingSafeEqual(want, got)) return "invalid";
  return exp * 1000 < now ? "expired" : "ok";
}
