"use client";

import type { paths } from "@lodestar/api-client";
import { createContext, useContext } from "react";

export type McServer = paths["/api/v1/organizations/{orgId}/minecraft/servers/{serverId}"]["get"]["responses"][200]["content"]["application/json"];

export const McCtx = createContext<{ server: McServer; refresh: () => void } | null>(null);

export function useMcServer() {
  const c = useContext(McCtx);
  if (!c) throw new Error("useMcServer outside the server layout");
  return c;
}
