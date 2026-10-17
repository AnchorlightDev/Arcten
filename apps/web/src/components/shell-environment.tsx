"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { api, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

export type ShellEnvironment = "development" | "staging" | "production";

/** Tiny global store: the environment of the project the current page belongs to. */
let current: ShellEnvironment | null = null;
const listeners = new Set<() => void>();
function set(env: ShellEnvironment | null) {
  if (current === env) return;
  current = env;
  listeners.forEach((l) => l());
}
function subscribe(l: () => void) {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

export function useShellEnvironment() {
  return useSyncExternalStore(subscribe, () => current, () => null);
}

/** Pages/layouts call this to mark the shell (e.g. amber "Production" chrome). Cleared on unmount. */
export function useMarkEnvironment(env: ShellEnvironment | null | undefined) {
  useEffect(() => {
    set(env ?? null);
    return () => set(null);
  }, [env]);
}

/** Fetches a project (shared cache with the project page) and marks its environment. */
export function useMarkProjectEnvironment(projectId: string | null | undefined) {
  const { org } = useOrg();
  const q = useQuery({
    queryKey: ["project", org.id, projectId],
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/projects/{projectId}", { params: { path: { orgId: org.id, projectId: projectId! } } })),
    enabled: !!projectId,
    staleTime: 30_000,
  });
  const env = (q.data?.environment as ShellEnvironment | undefined) ?? null;
  // Only touch the store when this caller owns a project, so an idle caller never clears another's mark.
  useEffect(() => {
    if (!projectId) return;
    set(env);
    return () => set(null);
  }, [projectId, env]);
}
