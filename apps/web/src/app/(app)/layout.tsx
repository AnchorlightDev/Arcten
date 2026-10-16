"use client";

import { usePathname, useRouter } from "next/navigation";
import { useEffect, type ReactNode } from "react";
import { BrandSpinner } from "@/components/brand";
import { AppShell } from "@/components/shell";
import { BrowserAlertNotifications } from "@/components/browser-alert-notifications";
import { ErrorBanner } from "@/components/ui";
import { errorMessage, ArctenApiError, useMe } from "@/lib/api";
import { OrgProvider } from "@/lib/org";

export default function AppLayout({ children }: { children: ReactNode }) {
  const me = useMe();
  const router = useRouter();
  const pathname = usePathname();
  const unauth = me.error instanceof ArctenApiError && me.error.status === 401;

  useEffect(() => {
    if (unauth) router.replace(`/login?next=${encodeURIComponent(pathname)}`);
  }, [unauth, router, pathname]);

  if (me.isLoading || unauth) {
    return (
      <div className="grid min-h-dvh place-items-center">
        <BrandSpinner className="h-12 w-12" />
      </div>
    );
  }
  if (me.isError || !me.data) {
    return (
      <div className="mx-auto mt-24 max-w-md px-4">
        <ErrorBanner message={errorMessage(me.error)} onRetry={() => me.refetch()} />
      </div>
    );
  }
  if (me.data.organizations.length === 0) {
    return (
      <div className="mx-auto mt-24 max-w-md px-4 text-center text-sm text-muted">
        You're signed in but don't belong to an organisation yet. Ask an administrator to invite you.
      </div>
    );
  }
  return (
    <OrgProvider user={me.data.user} orgs={me.data.organizations}>
      <>
        <AppShell>{children}</AppShell>
        <BrowserAlertNotifications />
      </>
    </OrgProvider>
  );
}
