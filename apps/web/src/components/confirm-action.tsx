"use client";

import { AlertTriangle, ShieldCheck } from "lucide-react";
import { useCallback, useRef, useState, type ReactNode } from "react";
import { Button, ErrorBanner, Field, Modal } from "@/components/ui";
import { errorMessage, isConfirmationRequired, isStepUpRequired } from "@/lib/api";

export type ConfirmedRunOptions = { confirmed?: boolean; mfaCode?: string };

type Pending =
  | { kind: "confirm"; message: string; environment?: string; opts: ConfirmedRunOptions }
  | { kind: "stepup"; message: string; opts: ConfirmedRunOptions };

/**
 * Runs a mutation and handles server-driven confirmation:
 *  - 409 confirmation_required → confirm modal with the server's message, then re-sends with confirmed: true
 *  - 401/403 mfa_required | step_up_required → prompts for an authenticator code and re-sends with mfaCode
 *    when `supportsMfaCode` is set; otherwise explains how to re-verify.
 * Render `dialog` somewhere in the component.
 */
export function useConfirmedAction<T>(
  run: (opts: ConfirmedRunOptions) => Promise<T>,
  { onSuccess, onError, supportsMfaCode = false, actionLabel = "Continue" }: { onSuccess?: (result: T) => void; onError?: (message: string) => void; supportsMfaCode?: boolean; actionLabel?: string } = {},
) {
  const runRef = useRef(run);
  runRef.current = run;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [code, setCode] = useState("");

  const attempt = useCallback(async (opts: ConfirmedRunOptions) => {
    setBusy(true); setError(null);
    try {
      const result = await runRef.current(opts);
      setPending(null); setCode("");
      onSuccess?.(result);
      return result;
    } catch (err) {
      if (isConfirmationRequired(err) && !opts.confirmed) {
        const env = (err.body.details as { environment?: string } | undefined)?.environment;
        setPending({ kind: "confirm", message: err.message, environment: env, opts });
      } else if (isStepUpRequired(err)) {
        setPending({ kind: "stepup", message: err.message, opts });
        if (opts.mfaCode) setError("That code wasn't accepted. Try a new code.");
      } else {
        const msg = errorMessage(err);
        if (opts.confirmed || opts.mfaCode) setError(msg); else { setPending(null); setError(msg); onError?.(msg); }
      }
      return undefined;
    } finally { setBusy(false); }
  }, [onSuccess, onError]);

  const execute = useCallback(() => attempt({}), [attempt]);
  const close = () => { if (!busy) { setPending(null); setCode(""); setError(null); } };

  let dialog: ReactNode = null;
  if (pending?.kind === "confirm") {
    const prod = pending.environment === "production" || pending.environment === undefined;
    dialog = (
      <Modal open onOpenChange={(o) => !o && close()} title="Confirm action"
        footer={<><Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button>
          <Button variant={prod ? "danger" : "primary"} loading={busy} onClick={() => void attempt({ ...pending.opts, confirmed: true })}>{actionLabel}</Button></>}>
        <div className={prod ? "flex items-start gap-2.5 rounded-md border border-warn/40 bg-warn/[.08] px-3 py-2.5 text-[13px]" : "text-[13px]"}>
          {prod && <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warn" aria-hidden />}
          <div>
            {prod && <div className="mb-0.5 text-2xs font-semibold uppercase tracking-wide text-warn">Production</div>}
            {pending.message}
          </div>
        </div>
        {error && <div className="mt-3"><ErrorBanner message={error} /></div>}
      </Modal>
    );
  } else if (pending?.kind === "stepup") {
    dialog = (
      <Modal open onOpenChange={(o) => !o && close()} title="Verify it's you" description={pending.message}
        footer={supportsMfaCode
          ? <><Button variant="ghost" disabled={busy} onClick={close}>Cancel</Button><Button variant="primary" loading={busy} disabled={code.trim().length < 6} onClick={() => void attempt({ ...pending.opts, mfaCode: code.trim() })}>Verify</Button></>
          : <Button variant="ghost" onClick={close}>Close</Button>}>
        {supportsMfaCode ? (
          <form onSubmit={(e) => { e.preventDefault(); if (code.trim().length >= 6) void attempt({ ...pending.opts, mfaCode: code.trim() }); }}>
            <Field label="Authenticator or recovery code" htmlFor="stepup-code">
              <input id="stepup-code" className="input font-mono tracking-widest" inputMode="numeric" autoComplete="one-time-code" autoFocus value={code} onChange={(e) => setCode(e.target.value)} />
            </Field>
          </form>
        ) : (
          <p className="flex items-start gap-2 text-[13px] text-muted"><ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-accent-text" aria-hidden />
            This action needs a recent multi-factor verification. Sign out and sign back in with your authenticator code, then try again.</p>
        )}
        {error && <div className="mt-3"><ErrorBanner message={error} /></div>}
      </Modal>
    );
  }

  return { execute, busy, error: pending ? null : error, clearError: () => setError(null), dialog };
}

/** Render-prop wrapper around useConfirmedAction for one-off buttons. */
export function ConfirmAction<T>({ run, onSuccess, actionLabel, children }: {
  run: (opts: ConfirmedRunOptions) => Promise<T>;
  onSuccess?: (result: T) => void;
  actionLabel?: string;
  children: (a: { execute: () => void; busy: boolean; error: string | null }) => ReactNode;
}) {
  const a = useConfirmedAction(run, { onSuccess, actionLabel });
  return <>{children({ execute: () => void a.execute(), busy: a.busy, error: a.error })}{a.dialog}</>;
}
