"use client";

import { useEffect } from "react";
import { captureBrowserException } from "@/components/sentry-browser";

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => { captureBrowserException(error); }, [error]);

  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col justify-center px-6">
      <h1 className="text-xl font-semibold text-fg">This page hit a problem</h1>
      <p className="mt-2 text-sm text-muted">Your Arcten data is still safe. Try loading the page again.</p>
      <button type="button" className="mt-5 w-fit rounded-md bg-accent-solid px-4 py-2 font-display font-semibold text-accent-fg hover:bg-accent-hover" onClick={() => reset()}>
        Try again
      </button>
    </main>
  );
}
