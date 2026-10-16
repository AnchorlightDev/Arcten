"use client";

import { createLodestarClient, LodestarApiError, unwrap } from "@lodestar/api-client";
import { useQuery } from "@tanstack/react-query";

export const api = createLodestarClient("");
export { unwrap, LodestarApiError };

export type MeUser = { id: string; email: string; displayName: string; platformRole: "owner" | "admin" | "none" };
export type Org = {
  id: string;
  slug: string;
  name: string;
  role: "org_admin" | "operator" | "developer" | "viewer" | null;
  permissions: string[];
  brandColor: string | null;
  logoUrl: string | null;
  createdAt: string;
};

export function useMe() {
  return useQuery({
    queryKey: ["me"],
    queryFn: () => unwrap(api.GET("/api/v1/auth/me")),
    retry: (count, err) => !(err instanceof LodestarApiError && err.status === 401) && count < 2,
    staleTime: 30_000,
  });
}

export function useSetupStatus() {
  return useQuery({
    queryKey: ["setup-status"],
    queryFn: () => unwrap(api.GET("/api/v1/setup/status")),
    staleTime: 5_000,
  });
}

export const ROLE_LABEL: Record<string, string> = {
  owner: "Platform Owner",
  admin: "Platform Administrator",
  org_admin: "Organisation Admin",
  operator: "Operator",
  developer: "Developer",
  viewer: "Viewer",
};

export const ENV_LABEL = { development: "Development", staging: "Staging", production: "Production" } as const;
export type Environment = keyof typeof ENV_LABEL;

export function errorMessage(err: unknown): string {
  if (err instanceof LodestarApiError) return err.message;
  if (err instanceof TypeError) return "Can't reach the Lodestar API. Check that the control plane is running.";
  return "Something went wrong.";
}
