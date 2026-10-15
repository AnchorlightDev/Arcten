"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as Tooltip from "@radix-ui/react-tooltip";
import { useState, type ReactNode } from "react";
import { LodestarApiError } from "@lodestar/api-client";

export function Providers({ children }: { children: ReactNode }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: {
        queries: {
          refetchOnWindowFocus: true,
          staleTime: 10_000,
          // 4xx answers (forbidden, not found, validation) won't change on retry; only retry network/5xx.
          retry: (count, err) => !(err instanceof LodestarApiError && err.status < 500) && count < 2,
        },
      } }),
  );
  return (
    <QueryClientProvider client={client}>
      <Tooltip.Provider delayDuration={300}>{children}</Tooltip.Provider>
    </QueryClientProvider>
  );
}
