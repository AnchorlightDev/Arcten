"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Laptop, ShieldCheck } from "lucide-react";
import { useRouter } from "next/navigation";
import { Badge, Button, ErrorBanner, Skeleton, timeAgo } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";

function device(ua: string | null) {
  if (!ua) return "Unknown device";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : /curl|node|undici/i.test(ua) ? "API client" : "Browser";
  const os = /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "macOS" : /Android/.test(ua) ? "Android" : /iPhone|iPad/.test(ua) ? "iOS" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

export default function SecurityPage() {
  const qc = useQueryClient();
  const router = useRouter();
  const q = useQuery({ queryKey: ["sessions"], queryFn: () => unwrap(api.GET("/api/v1/auth/sessions")) });

  async function revoke(id: string, current: boolean) {
    await unwrap(api.DELETE("/api/v1/auth/sessions/{sessionId}", { params: { path: { sessionId: id } } })).catch(() => {});
    if (current) {
      qc.clear();
      router.replace("/login");
    } else qc.invalidateQueries({ queryKey: ["sessions"] });
  }

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <section className="lg:col-span-2">
        <h2 className="mb-2 text-[13px] font-semibold">Active sessions</h2>
        {q.isError && <ErrorBanner message={errorMessage(q.error)} />}
        <div className="card divide-y divide-line">
          {!q.data
            ? [0, 1].map((i) => <div key={i} className="p-4"><Skeleton className="h-8" /></div>)
            : q.data.items.map((s) => (
                <div key={s.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <span className="grid h-8 w-8 place-items-center rounded border border-line bg-bg text-subtle"><Laptop className="h-4 w-4" /></span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 text-[13px] font-medium">{device(s.userAgent)}{s.current && <Badge tone="ok">This session</Badge>}</div>
                    <div className="text-xs text-subtle">{s.ipAddress ?? "unknown IP"} · signed in {timeAgo(s.createdAt)} · active {timeAgo(s.lastSeenAt)}</div>
                  </div>
                  <Button size="sm" variant={s.current ? "ghost" : "danger"} onClick={() => revoke(s.id, s.current)}>{s.current ? "Sign out" : "Revoke"}</Button>
                </div>
              ))}
        </div>
      </section>
      <aside className="card h-fit p-4">
        <div className="flex items-center gap-2 text-[13px] font-semibold"><ShieldCheck className="h-4 w-4 text-ok" /> How your account is protected</div>
        <ul className="mt-3 space-y-2 text-xs text-muted">
          <li>Passwords are hashed with Argon2id.</li>
          <li>Session tokens are random and stored only as SHA-256 hashes, in HttpOnly cookies.</li>
          <li>Repeated failed sign-ins temporarily lock the account.</li>
          <li>Every sign-in is written to the audit log.</li>
          <li className="text-subtle">Two-factor authentication (TOTP) arrives in Milestone 7.</li>
        </ul>
      </aside>
    </div>
  );
}
