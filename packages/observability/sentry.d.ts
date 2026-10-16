/** Sends a privacy-minimized exception event when a valid HTTPS Sentry DSN is configured. */
export declare function captureException(dsn: string | null | undefined, component: "api" | "worker" | "agent", error: unknown): Promise<void>;
