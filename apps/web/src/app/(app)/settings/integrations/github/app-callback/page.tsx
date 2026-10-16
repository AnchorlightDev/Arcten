"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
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
          <div className="mx-auto h-6 w-6 animate-spin rounded-full border-2 border-line border-t-accent" />
          <p className="mt-4 text-sm text-muted">Finishing GitHub App setup…</p>
        </>
      )}
    </div>
  );
}

export default function GithubAppCallbackPage() {
  return <Suspense><Callback /></Suspense>;
}
