"use client";

import { createArctenClient, ArctenApiError, unwrap } from "@arcten/api-client";
import { useQuery } from "@tanstack/react-query";

export const api = createArctenClient("");
export { unwrap, ArctenApiError };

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
    retry: (count, err) => !(err instanceof ArctenApiError && err.status === 401) && count < 2,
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

/** An error whose message is written for the person using the panel. The message of any other error stays hidden. */
export class ShownError extends Error {}

export function errorMessage(err: unknown): string {
  if (err instanceof ArctenApiError || err instanceof ShownError) return err.message;
  if (err instanceof TypeError) return "Can't reach the Arcten API. Check that the control plane is running.";
  return "Something went wrong.";
}

/** Stable machine-readable error code from an API error, if any. */
export function errorCode(err: unknown): string | null {
  return err instanceof ArctenApiError ? err.body.code : null;
}

/** The server wants an explicit second confirmation (e.g. a production deploy). */
export function isConfirmationRequired(err: unknown): err is ArctenApiError {
  return err instanceof ArctenApiError && err.status === 409 && err.body.code === "confirmation_required";
}

/** The server wants the user to re-verify with MFA before continuing. */
export function isStepUpRequired(err: unknown): err is ArctenApiError {
  return err instanceof ArctenApiError && (err.status === 401 || err.status === 403) && (err.body.code === "mfa_required" || err.body.code === "step_up_required");
}
