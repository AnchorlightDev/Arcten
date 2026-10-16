"use client";

import { useQuery } from "@tanstack/react-query";
import { api, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

type ResourceScope = "organization" | "project" | "service" | "minecraft_server" | "minecraft_network";

/** Reads the API's effective resource grants; UI hints never replace API checks. */
export function useResourceAccess(scopeType: ResourceScope, scopeId: string) {
  const { org, can } = useOrg();
  const query = useQuery({
    queryKey: ["resource-access", org.id, scopeType, scopeId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/access/effective", {
      params: { path: { orgId: org.id }, query: { scopeType, scopeId } },
    })),
    enabled: !!scopeId,
  });
  return {
    query,
    has: (permission: string) => can("org.members.manage") || !!query.data?.permissions.includes(permission),
  };
}
