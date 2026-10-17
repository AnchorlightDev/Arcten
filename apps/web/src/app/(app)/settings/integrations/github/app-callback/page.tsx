"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { BrandSpinner } from "@/components/brand";
import { Button, ErrorBanner } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";

function Callback() {
  const params = useSearchParams();
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const ran = useRef(false);

  useEffect(() => {
    if (ran.current) return;
    ran.current = true;
    const code = params.get("code");
    const state = params.get("state");
    // GitHub sends installs back here (setup_url) with installation_id instead of a manifest code.
    if (params.get("installation_id") && !code) {
      // Hand the install back to the API so it links the installation to this organisation.
      window.location.replace(`/api/v1/github/callback?${params.toString()}`);
      return;
    }
    if (!code || !state) {
      setError("GitHub didn't return a setup code. Start again from Settings → Integrations.");
      return;
    }
    (async () => {
      try {
        const r = await unwrap(api.POST("/api/v1/settings/github/manifest/exchange", { body: { code, state } }));
        router.replace(`/settings/integrations?ghapp=${encodeURIComponent(r.slug)}`);
      } catch (err) {
        setError(errorMessage(err));
      }
    })();
  }, [params, router]);

  return (
    <div className="mx-auto max-w-md py-16 text-center">
      {error ? (
        <div className="space-y-4">
          <ErrorBanner message={error} />
          <Button onClick={() => router.replace("/settings/integrations")}>Back to Integrations</Button>
        </div>
      ) : (
        <>
          <BrandSpinner className="mx-auto h-11 w-11" />
          <p className="mt-4 text-sm text-muted">Finishing GitHub App setup…</p>
        </>
      )}
    </div>
  );
}

export default function GithubAppCallbackPage() {
  return <Suspense><Callback /></Suspense>;
}
