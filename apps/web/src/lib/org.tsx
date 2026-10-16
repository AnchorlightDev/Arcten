"use client";

import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { MeUser, Org } from "./api";

type Ctx = { user: MeUser; org: Org; orgs: Org[]; setOrgId: (id: string) => void; can: (p: string) => boolean };
const OrgContext = createContext<Ctx | null>(null);

const KEY = "lodestar-org";

export function OrgProvider({ user, orgs, children }: { user: MeUser; orgs: Org[]; children: ReactNode }) {
  const [orgId, setOrgIdState] = useState<string | null>(null);

  useEffect(() => {
    try {
      setOrgIdState(localStorage.getItem(KEY));
    } catch {
      /* storage unavailable — fall back to first org */
    }
  }, []);

  const active = orgs.find((o) => o.id === orgId) ?? orgs[0];

  // Apply the active workspace's accent colour to the whole UI.
  useEffect(() => {
    const root = document.documentElement;
    const rgb = active?.brandColor ? hexToRgb(active.brandColor) : null;
    if (rgb) {
      root.style.setProperty("--accent", rgb);
      root.style.setProperty("--accent-solid", rgb);
    } else {
      root.style.removeProperty("--accent");
      root.style.removeProperty("--accent-solid");
    }
    return () => { root.style.removeProperty("--accent"); root.style.removeProperty("--accent-solid"); };
  }, [active?.brandColor]);

  const value = useMemo<Ctx | null>(() => {
    const org = active;
    if (!org) return null;
    return {
      user,
      org,
      orgs,
      setOrgId: (id) => {
        setOrgIdState(id);
        try {
          localStorage.setItem(KEY, id);
        } catch {
          /* ignore */
        }
      },
      // Display hint only — the API enforces every permission independently.
      can: (p) => org.permissions.includes(p),
    };
  }, [orgs, orgId, user]);

  if (!value) return <>{children}</>;
  return <OrgContext.Provider value={value}>{children}</OrgContext.Provider>;
}

export function useOrg(): Ctx {
  const c = useContext(OrgContext);
  if (!c) throw new Error("useOrg outside OrgProvider");
  return c;
}

export function useOptionalOrg(): Ctx | null {
  return useContext(OrgContext);
}

/** "#5491ff" → "84 145 255" for the CSS token (R G B triplet). */
function hexToRgb(hex: string): string | null {
  const m = /^#([0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1]!, 16);
  return `${(n >> 16) & 255} ${(n >> 8) & 255} ${n & 255}`;
}
