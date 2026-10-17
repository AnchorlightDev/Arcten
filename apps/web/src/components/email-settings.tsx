"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Mail } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";

/** Email delivery: SMTP from the worker environment, or Microsoft 365 through the Entra SSO app. */
export function EmailSettings() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ["email-settings"], queryFn: () => unwrap(api.GET("/api/v1/settings/email")) });
  const [provider, setProvider] = useState<"smtp" | "microsoft_graph">("smtp");
  const [sender, setSender] = useState("");
  const [testTo, setTestTo] = useState("");
  const [err, setErr] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => { if (q.data) { setProvider(q.data.provider); setSender(q.data.sender ?? ""); } }, [q.data]);

  async function save(e: FormEvent) {
    e.preventDefault(); setBusy("save"); setErr(null); setOk(null);
    try {
      await unwrap(api.PUT("/api/v1/settings/email", { body: { provider, sender: provider === "microsoft_graph" ? sender.trim() : (sender.trim() || null) } }));
      setOk("Email settings saved."); await qc.invalidateQueries({ queryKey: ["email-settings"] });
    } catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }
  async function test() {
    setBusy("test"); setErr(null); setOk(null);
    try { await unwrap(api.POST("/api/v1/settings/email/test", { body: { to: testTo.trim() } })); setOk(`Test email sent to ${testTo.trim()}.`); }
    catch (er) { setErr(errorMessage(er)); } finally { setBusy(null); }
  }

  const entra = q.data?.entraAvailable;
  return (
    <section className="card">
      <div className="flex items-start gap-3 border-b border-line px-4 py-3">
        <Mail className="mt-0.5 h-4 w-4 text-subtle" />
        <div className="flex-1">
          <h2 className="text-[13px] font-semibold">Email</h2>
          <p className="mt-0.5 text-xs text-muted">Invitations, password resets and alert emails. Send through Microsoft 365 using your Entra SSO app, or through the SMTP server set in the worker environment.</p>
        </div>
        <Badge tone={q.data?.provider === "microsoft_graph" ? "accent" : "neutral"}>{q.data?.provider === "microsoft_graph" ? "Microsoft 365" : "SMTP"}</Badge>
      </div>
      <form onSubmit={save} className="space-y-3 p-4">
        {err && <ErrorBanner message={err} />}
        {ok && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-xs">{ok}</div>}
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Email delivery">
          {([["microsoft_graph", "Microsoft 365 (Entra app)", entra ? "Uses the SSO app's credentials with Microsoft Graph. Needs the Mail.Send application permission with admin consent." : (q.data?.entraReason ?? "Needs Entra single sign-on.")],
             ["smtp", "SMTP", "Uses ARCTEN_SMTP_HOST, PORT, USER, PASSWORD and FROM from the worker environment."]] as const).map(([v, t, d]) => (
            <button type="button" key={v} role="radio" aria-checked={provider === v} disabled={v === "microsoft_graph" && !entra} onClick={() => setProvider(v)}
              className={`rounded border px-3 py-2 text-left disabled:opacity-50 ${provider === v ? "border-accent bg-accent/[.07]" : "border-line-strong hover:border-subtle"}`}>
              <div className="text-[13px] font-medium">{t}</div>
              <div className="mt-0.5 text-xs text-muted">{d}</div>
            </button>
          ))}
        </div>
        {provider === "microsoft_graph" && (
          <Field label="Send from" htmlFor="em-sender" hint="A mailbox or shared mailbox in your tenant, e.g. noreply@yourdomain.com. To stop the app sending as any mailbox, limit it with an Exchange application access policy.">
            <input id="em-sender" type="email" className="input" value={sender} onChange={(e) => setSender(e.target.value)} placeholder="noreply@yourdomain.com" />
          </Field>
        )}
        <div className="flex justify-end"><Button type="submit" variant="primary" loading={busy === "save"} disabled={provider === "microsoft_graph" && !sender.trim()}>Save</Button></div>
        {q.data?.provider === "microsoft_graph" && (
          <div className="flex items-end gap-2 border-t border-line pt-3">
            <div className="flex-1"><Field label="Send a test email to" htmlFor="em-test"><input id="em-test" type="email" className="input" value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="you@yourdomain.com" /></Field></div>
            <Button type="button" loading={busy === "test"} disabled={!testTo.trim()} onClick={() => void test()}>Send test</Button>
          </div>
        )}
      </form>
    </section>
  );
}
