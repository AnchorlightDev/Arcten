"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";
import { LodestarMark } from "@/components/brand";
import { ErrorBanner } from "@/components/ui";
import { errorMessage, useMe, useSetupStatus } from "@/lib/api";

/** Routes to setup, sign-in or the dashboard depending on real server state. */
export default function Index() {
  const router = useRouter();
  const setup = useSetupStatus();
  const me = useMe();

  useEffect(() => {
    if (setup.data?.setupRequired) router.replace("/setup");
    else if (me.data) router.replace("/overview");
    else if (setup.data && me.isError) router.replace("/login");
  }, [setup.data, me.data, me.isError, router]);

  return (
    <div className="grid min-h-dvh place-items-center px-4">
      {setup.isError ? (
        <div className="w-full max-w-md">
          <ErrorBanner message={errorMessage(setup.error)} onRetry={() => setup.refetch()} />
        </div>
      ) : (
        <LodestarMark className="h-8 w-8 animate-pulse" />
      )}
    </div>
  );
}
