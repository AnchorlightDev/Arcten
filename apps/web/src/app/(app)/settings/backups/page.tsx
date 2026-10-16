"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { HardDriveUpload } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

export default function BackupStorageSettings() {
  const { user } = useOrg();
  const qc = useQueryClient();
  const storage = useQuery({ queryKey: ["backup-storage"], queryFn: () => unwrap(api.GET("/api/v1/settings/backup-storage")), enabled: user.platformRole !== "none" });
  const [form, setForm] = useState({ endpoint: "", bucket: "", region: "us-east-1", prefix: "lodestar-backups", accessKeyId: "", secretAccessKey: "" });
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (storage.data?.configured) setForm((f) => ({ ...f, endpoint: storage.data.endpoint ?? "", bucket: storage.data.bucket ?? "", region: storage.data.region ?? "us-east-1", prefix: storage.data.prefix ?? "" }));
  }, [storage.data]);

  if (user.platformRole === "none") return <ErrorBanner message="Platform administrators can configure backup storage." />;

  async function save(ev: FormEvent) {
    ev.preventDefault(); setBusy(true); setError(null); setSaved(false);
    try {
      await unwrap(api.PUT("/api/v1/settings/backup-storage", { body: { ...form, prefix: form.prefix.trim(), ...(form.accessKeyId ? { accessKeyId: form.accessKeyId } : {}), ...(form.secretAccessKey ? { secretAccessKey: form.secretAccessKey } : {}) } }));
      setForm((f) => ({ ...f, accessKeyId: "", secretAccessKey: "" }));
      setSaved(true); await qc.invalidateQueries({ queryKey: ["backup-storage"] });
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  async function remove() {
    setBusy(true); setError(null); setSaved(false);
    try {
      await unwrap(api.DELETE("/api/v1/settings/backup-storage"));
      setForm({ endpoint: "", bucket: "", region: "us-east-1", prefix: "lodestar-backups", accessKeyId: "", secretAccessKey: "" });
      setSaved(true); await qc.invalidateQueries({ queryKey: ["backup-storage"] });
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  return (
    <div className="max-w-3xl space-y-6">
      <section className="card">
        <div className="flex items-start gap-3 border-b border-line px-4 py-3">
          <HardDriveUpload className="mt-0.5 h-4 w-4 text-subtle" />
          <div className="flex-1"><h2 className="text-[13px] font-semibold">Off-node backups</h2><p className="mt-0.5 text-xs text-muted">Store Minecraft archives and logical database dumps in an S3-compatible bucket. Credentials are encrypted and agents receive short-lived signed URLs.</p></div>
          <Badge tone={storage.data?.configured ? "ok" : "neutral"}>{storage.data?.configured ? "Configured" : "Local only"}</Badge>
        </div>
        <form onSubmit={save} className="space-y-4 p-4">
          {error && <ErrorBanner message={error} />}{saved && <div className="rounded border border-ok/30 bg-ok/[.07] px-3 py-2 text-xs">Backup storage settings saved.</div>}
          {storage.isError && <ErrorBanner message={errorMessage(storage.error)} />}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="S3 endpoint" htmlFor="backup-endpoint" hint="HTTPS endpoint for AWS S3 or an S3-compatible service."><input id="backup-endpoint" className="input font-mono text-xs" type="url" required value={form.endpoint} onChange={(e) => setForm({ ...form, endpoint: e.target.value })} placeholder="https://s3.example.com" /></Field>
            <Field label="Bucket" htmlFor="backup-bucket"><input id="backup-bucket" className="input font-mono text-xs" required value={form.bucket} onChange={(e) => setForm({ ...form, bucket: e.target.value })} /></Field>
            <Field label="Region" htmlFor="backup-region"><input id="backup-region" className="input font-mono text-xs" required value={form.region} onChange={(e) => setForm({ ...form, region: e.target.value })} /></Field>
            <Field label="Object prefix" htmlFor="backup-prefix"><input id="backup-prefix" className="input font-mono text-xs" value={form.prefix} onChange={(e) => setForm({ ...form, prefix: e.target.value })} /></Field>
            <Field label="Access key ID" htmlFor="backup-access"><input id="backup-access" className="input font-mono text-xs" autoComplete="off" value={form.accessKeyId} onChange={(e) => setForm({ ...form, accessKeyId: e.target.value })} placeholder={storage.data?.configured ? "Leave blank to keep current" : "Required"} /></Field>
            <Field label="Secret access key" htmlFor="backup-secret"><input id="backup-secret" className="input font-mono text-xs" type="password" autoComplete="new-password" value={form.secretAccessKey} onChange={(e) => setForm({ ...form, secretAccessKey: e.target.value })} placeholder={storage.data?.configured ? "Leave blank to keep current" : "Required"} /></Field>
          </div>
          <p className="text-xs text-muted">Credentials are encrypted at rest and used only to create short-lived upload, download, and delete links for hosting nodes.</p>
          <div className="flex justify-end gap-2">{storage.data?.configured && <Button type="button" variant="secondary" loading={busy} onClick={() => void remove()}>Remove target</Button>}<Button type="submit" variant="primary" loading={busy}>Save target</Button></div>
        </form>
      </section>
    </div>
  );
}
