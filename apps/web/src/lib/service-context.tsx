"use client";

import type { paths } from "@lodestar/api-client";
import { createContext, useContext } from "react";

export type Service = paths["/api/v1/organizations/{orgId}/services/{serviceId}"]["get"]["responses"][200]["content"]["application/json"];

export const ServiceCtx = createContext<{ service: Service; refresh: () => void } | null>(null);

export function useService() {
  const c = useContext(ServiceCtx);
  if (!c) throw new Error("useService outside service layout");
  return c;
}
