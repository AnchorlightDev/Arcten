"use client";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plus, Shield, Users, X } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Badge, Button, EmptyState, ErrorBanner, Field, Modal, Skeleton } from "@/components/ui";
import { api, errorMessage, LodestarApiError, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const SCOPE_LABEL: Record<string, string> = {
  organization: "Organisation",
  project: "Project",
  service: "Service",
  minecraft_server: "Minecraft server",
  minecraft_network: "Minecraft network",
};

export default function AccessPage() {
  const { org, can } = useOrg();
  const manage = can("org.members.manage");
  const orgId = org.id;

  const permsQ = useQuery({ queryKey: ["access-perms", orgId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/access/permissions", { params: { path: { orgId } } })) });

  if (!manage) {
    return <EmptyState icon={<Shield className="h-5 w-5" />} title="Access control is admin-only" body="You need the Manage members permission to view roles, groups and grants." />;
  }

  return (
    <div className="space-y-10">
      <p className="-mt-1 text-sm text-muted">
        Grant roles to people or groups at any scope — the whole organisation, a project, or a single service or Minecraft server. Grants on a parent apply to everything inside it.
      </p>
      <RolesSection orgId={orgId} permissions={permsQ.data?.permissions ?? []} />
      <GroupsSection orgId={orgId} />
      <GrantsSection orgId={orgId} />
      <EffectiveSection orgId={orgId} />
    </div>
  );
}

// ── Roles ─────────────────────────────────────────────────────────────────────

function RolesSection({ orgId, permissions }: { orgId: string; permissions: { key: string; group: string; label: string }[] }) {
  const qc = useQueryClient();
  const key = ["access-roles", orgId];
  const q = useQuery({ queryKey: key, queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/access/roles", { params: { path: { orgId } } })) });
  const [creating, setCreating] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);

  async function del(roleId: string) {
    setRowError(null);
    try {
      await unwrap(api.DELETE("/api/v1/organizations/{orgId}/access/roles/{roleId}", { params: { path: { orgId, roleId } } }));
    } catch (err) { setRowError(errorMessage(err)); }
    qc.invalidateQueries({ queryKey: key });
  }

  return (
    <section>
      <Header icon={<Shield className="h-4 w-4" />} title="Roles" action={<Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setCreating(true)}>New role</Button>} />
      {rowError && <div className="mb-3"><ErrorBanner message={rowError} /></div>}
      <div className="card divide-y divide-line">
        {!q.data ? <div className="p-4"><Skeleton className="h-8" /></div> : q.data.roles.map((r) => (
          <div key={r.key} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-[13px] font-medium">{r.name}{r.builtIn ? <Badge>Built-in</Badge> : <Badge tone="accent">Custom</Badge>}</div>
              <div className="truncate text-xs text-subtle">{r.description || `${r.permissions.length} permissions`}</div>
            </div>
            <span className="text-2xs text-subtle">{r.permissions.length} perms</span>
            {!r.builtIn && r.id && <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => del(r.id!)}>Delete</Button>}
          </div>
        ))}
      </div>
      <RoleModal orgId={orgId} open={creating} onOpenChange={setCreating} permissions={permissions} onDone={() => qc.invalidateQueries({ queryKey: key })} />
    </section>
  );
}

function RoleModal({ orgId, open, onOpenChange, permissions, onDone }: { orgId: string; open: boolean; onOpenChange: (o: boolean) => void; permissions: { key: string; group: string; label: string }[]; onDone: () => void }) {
  const [name, setName] = useState("");
  const [roleKey, setRoleKey] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setName(""); setRoleKey(""); setPicked(new Set()); setErrors({}); setError(null); } }, [open]);

  const grouped = useMemo(() => {
    const m = new Map<string, typeof permissions>();
    for (const p of permissions) { (m.get(p.group) ?? m.set(p.group, []).get(p.group)!).push(p); }
    return [...m.entries()];
  }, [permissions]);

  function toggle(k: string) { setPicked((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n; }); }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setErrors({}); setError(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/access/roles", { params: { path: { orgId } }, body: { key: roleKey, name, description: "", permissions: [...picked] } }));
      onDone(); onOpenChange(false);
    } catch (err) {
      if (err instanceof LodestarApiError && err.body.code === "validation_failed") setErrors(err.fieldErrors());
      else setError(errorMessage(err));
    } finally { setBusy(false); }
  }

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="New custom role"
      description="A named bundle of permissions you can grant anywhere in the organisation."
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="role" loading={busy}>Create role</Button></>}>
      <form id="role" onSubmit={submit} className="space-y-4" noValidate>
        {error && <ErrorBanner message={error} />}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Name" htmlFor="r-name" error={errors.name}>
            <input id="r-name" className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Field label="Key" htmlFor="r-key" error={errors.key}>
            <input id="r-key" className="input font-mono text-xs" placeholder="builder" value={roleKey} onChange={(e) => setRoleKey(e.target.value)} />
          </Field>
        </div>
        <div className="max-h-72 space-y-3 overflow-y-auto rounded border border-line-strong p-3">
          {grouped.map(([group, perms]) => (
            <fieldset key={group}>
              <legend className="mb-1 text-2xs font-semibold uppercase tracking-wide text-subtle">{group}</legend>
              <div className="grid grid-cols-2 gap-1">
                {perms.map((p) => (
                  <label key={p.key} className="flex cursor-pointer items-center gap-2 text-xs">
                    <input type="checkbox" className="accent-[rgb(var(--accent))]" checked={picked.has(p.key)} onChange={() => toggle(p.key)} />
                    {p.label}
                  </label>
                ))}
              </div>
            </fieldset>
          ))}
        </div>
      </form>
    </Modal>
  );
}

// ── Groups ────────────────────────────────────────────────────────────────────

function GroupsSection({ orgId }: { orgId: string }) {
  const qc = useQueryClient();
  const key = ["access-groups", orgId];
  const q = useQuery({ queryKey: key, queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/access/groups", { params: { path: { orgId } } })) });
  const membersQ = useQuery({ queryKey: ["members", orgId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/members", { params: { path: { orgId } } })) });
  const [creating, setCreating] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const invalidate = () => qc.invalidateQueries({ queryKey: key });

  async function run(fn: () => Promise<unknown>) { setRowError(null); try { await fn(); } catch (err) { setRowError(errorMessage(err)); } invalidate(); }

  return (
    <section>
      <Header icon={<Users className="h-4 w-4" />} title="Permission groups" action={<Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setCreating(true)}>New group</Button>} />
      {rowError && <div className="mb-3"><ErrorBanner message={rowError} /></div>}
      {!q.data ? <div className="card p-4"><Skeleton className="h-8" /></div>
        : q.data.groups.length === 0 ? <EmptyState icon={<Users className="h-5 w-5" />} title="No groups yet" body="Groups bundle users so you can grant them access together." />
        : <div className="space-y-3">
            {q.data.groups.map((g) => (
              <div key={g.id} className="card p-4">
                <div className="mb-2 flex items-center justify-between">
                  <div className="text-[13px] font-medium">{g.name}</div>
                  <Button size="sm" variant="ghost" onClick={() => run(() => unwrap(api.DELETE("/api/v1/organizations/{orgId}/access/groups/{groupId}", { params: { path: { orgId, groupId: g.id } } })))}>Delete</Button>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {g.members.map((m) => (
                    <span key={m.userId} className="inline-flex items-center gap-1 rounded-full border border-line-strong px-2 py-0.5 text-2xs">
                      {m.displayName}
                      <button aria-label={`Remove ${m.displayName}`} onClick={() => run(() => unwrap(api.DELETE("/api/v1/organizations/{orgId}/access/groups/{groupId}/members/{userId}", { params: { path: { orgId, groupId: g.id, userId: m.userId } } })))}><X className="h-3 w-3" /></button>
                    </span>
                  ))}
                  {g.members.length === 0 && <span className="text-2xs text-subtle">No members</span>}
                  <AddMember members={(membersQ.data?.members ?? []).filter((m) => !g.members.some((x) => x.userId === m.userId))} onAdd={(userId) => run(() => unwrap(api.PUT("/api/v1/organizations/{orgId}/access/groups/{groupId}/members/{userId}", { params: { path: { orgId, groupId: g.id, userId } } })))} />
                </div>
              </div>
            ))}
          </div>}
      <NameModal orgId={orgId} open={creating} onOpenChange={setCreating} title="New permission group"
        onCreate={(name) => unwrap(api.POST("/api/v1/organizations/{orgId}/access/groups", { params: { path: { orgId } }, body: { name } }))} onDone={invalidate} />
    </section>
  );
}

function AddMember({ members, onAdd }: { members: { userId: string; displayName: string }[]; onAdd: (userId: string) => void }) {
  if (members.length === 0) return null;
  return (
    <select className="input h-6 w-auto pr-7 text-2xs" value="" aria-label="Add member to group" onChange={(e) => e.target.value && onAdd(e.target.value)}>
      <option value="">+ Add member</option>
      {members.map((m) => <option key={m.userId} value={m.userId}>{m.displayName}</option>)}
    </select>
  );
}

// ── Grants ────────────────────────────────────────────────────────────────────

function GrantsSection({ orgId }: { orgId: string }) {
  const qc = useQueryClient();
  const key = ["access-grants", orgId];
  const q = useQuery({ queryKey: key, queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/access/grants", { params: { path: { orgId } } })) });
  const [creating, setCreating] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);

  async function revoke(grantId: string) {
    setRowError(null);
    try { await unwrap(api.DELETE("/api/v1/organizations/{orgId}/access/grants/{grantId}", { params: { path: { orgId, grantId } } })); }
    catch (err) { setRowError(errorMessage(err)); }
    qc.invalidateQueries({ queryKey: key });
  }

  return (
    <section>
      <Header icon={<KeyRound className="h-4 w-4" />} title="Role grants" action={<Button size="sm" icon={<Plus className="h-3.5 w-3.5" />} onClick={() => setCreating(true)}>New grant</Button>} />
      {rowError && <div className="mb-3"><ErrorBanner message={rowError} /></div>}
      {!q.data ? <div className="card p-4"><Skeleton className="h-8" /></div>
        : q.data.grants.length === 0 ? <EmptyState icon={<KeyRound className="h-5 w-5" />} title="No grants yet" body="Grant a role to a user or group at a scope to give them access." />
        : <div className="card divide-y divide-line">
            {q.data.grants.map((g) => (
              <div key={g.id} className="flex flex-wrap items-center gap-2 px-4 py-3 text-[13px]">
                <Badge tone={g.subject.kind === "group" ? "accent" : undefined}>{g.subject.kind === "group" ? "Group" : "User"}</Badge>
                <span className="font-medium">{g.subject.label}</span>
                <span className="text-subtle">is</span>
                <span className="font-medium">{g.roleName}</span>
                <span className="text-subtle">on {SCOPE_LABEL[g.scopeType] ?? g.scopeType}</span>
                <code className="text-2xs text-subtle">{g.scopeId.slice(0, 8)}</code>
                <span className="flex-1" />
                <Button size="sm" variant="ghost" icon={<X className="h-3.5 w-3.5" />} onClick={() => revoke(g.id)}>Revoke</Button>
              </div>
            ))}
          </div>}
      <GrantModal orgId={orgId} open={creating} onOpenChange={setCreating} onDone={() => qc.invalidateQueries({ queryKey: key })} />
    </section>
  );
}

function GrantModal({ orgId, open, onOpenChange, onDone }: { orgId: string; open: boolean; onOpenChange: (o: boolean) => void; onDone: () => void }) {
  const membersQ = useQuery({ queryKey: ["members", orgId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/members", { params: { path: { orgId } } })) });
  const groupsQ = useQuery({ queryKey: ["access-groups", orgId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/access/groups", { params: { path: { orgId } } })) });
  const rolesQ = useQuery({ queryKey: ["access-roles", orgId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/access/roles", { params: { path: { orgId } } })) });
  const [subjectKind, setSubjectKind] = useState<"user" | "group">("user");
  const [subjectId, setSubjectId] = useState("");
  const [role, setRole] = useState(""); // "key:org_admin" or "custom:<id>"
  const [scopeType, setScopeType] = useState("organization");
  const [scopeId, setScopeId] = useState(orgId);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setSubjectKind("user"); setSubjectId(""); setRole(""); setScopeType("organization"); setScopeId(orgId); setError(null); } }, [open, orgId]);
  useEffect(() => { if (scopeType === "organization") setScopeId(orgId); }, [scopeType, orgId]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError(null);
    const [kind, value] = role.split(":");
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/access/grants", {
        params: { path: { orgId } },
        body: {
          subject: { kind: subjectKind, id: subjectId },
          ...(kind === "key" ? { roleKey: value } : { customRoleId: value }),
          scopeType: scopeType as "organization", scopeId,
        },
      }));
      onDone(); onOpenChange(false);
    } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }

  const subjects = subjectKind === "user" ? (membersQ.data?.members ?? []).map((m) => ({ id: m.userId, label: m.displayName })) : (groupsQ.data?.groups ?? []).map((g) => ({ id: g.id, label: g.name }));

  return (
    <Modal open={open} onOpenChange={onOpenChange} title="Grant a role"
      description="Pick who, which role, and where it applies. Grants on a parent scope flow down to everything inside it."
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="grant" loading={busy} disabled={!subjectId || !role}>Grant</Button></>}>
      <form id="grant" onSubmit={submit} className="space-y-4" noValidate>
        {error && <ErrorBanner message={error} />}
        <div className="grid grid-cols-2 gap-3">
          <Field label="Subject type" htmlFor="g-kind">
            <select id="g-kind" className="input" value={subjectKind} onChange={(e) => { setSubjectKind(e.target.value as "user"); setSubjectId(""); }}>
              <option value="user">User</option><option value="group">Group</option>
            </select>
          </Field>
          <Field label="Subject" htmlFor="g-subj">
            <select id="g-subj" className="input" value={subjectId} onChange={(e) => setSubjectId(e.target.value)}>
              <option value="">Select…</option>
              {subjects.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
            </select>
          </Field>
        </div>
        <Field label="Role" htmlFor="g-role">
          <select id="g-role" className="input" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="">Select…</option>
            {(rolesQ.data?.roles ?? []).map((r) => <option key={r.key} value={r.builtIn ? `key:${r.key}` : `custom:${r.id}`}>{r.name}</option>)}
          </select>
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Scope" htmlFor="g-scope">
            <select id="g-scope" className="input" value={scopeType} onChange={(e) => setScopeType(e.target.value)}>
              {Object.entries(SCOPE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </Field>
          <Field label="Scope ID" htmlFor="g-scopeid">
            <input id="g-scopeid" className="input font-mono text-xs" value={scopeId} disabled={scopeType === "organization"} onChange={(e) => setScopeId(e.target.value)} />
          </Field>
        </div>
        {scopeType !== "organization" && <p className="text-2xs text-subtle">Paste the ID of the {SCOPE_LABEL[scopeType]?.toLowerCase()} from its page URL.</p>}
      </form>
    </Modal>
  );
}

// ── Effective permissions ──────────────────────────────────────────────────────

function EffectiveSection({ orgId }: { orgId: string }) {
  const membersQ = useQuery({ queryKey: ["members", orgId], queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/members", { params: { path: { orgId } } })) });
  const [userId, setUserId] = useState("");
  const [scopeType, setScopeType] = useState("organization");
  const [scopeId, setScopeId] = useState(orgId);
  useEffect(() => { if (scopeType === "organization") setScopeId(orgId); }, [scopeType, orgId]);

  const effQ = useQuery({
    queryKey: ["access-eff", orgId, userId, scopeType, scopeId],
    enabled: !!userId && !!scopeId,
    queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/access/effective", { params: { path: { orgId }, query: { userId, scopeType: scopeType as "organization", scopeId } } })),
  });

  return (
    <section>
      <Header icon={<Shield className="h-4 w-4" />} title="Effective permissions" />
      <p className="mb-3 text-xs text-muted">See exactly what a person can do on a resource, and which grant gives it to them.</p>
      <div className="mb-4 grid grid-cols-3 gap-3">
        <Field label="Member" htmlFor="e-user">
          <select id="e-user" className="input" value={userId} onChange={(e) => setUserId(e.target.value)}>
            <option value="">Select…</option>
            {(membersQ.data?.members ?? []).map((m) => <option key={m.userId} value={m.userId}>{m.displayName}</option>)}
          </select>
        </Field>
        <Field label="Scope" htmlFor="e-scope">
          <select id="e-scope" className="input" value={scopeType} onChange={(e) => setScopeType(e.target.value)}>
            {Object.entries(SCOPE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </Field>
        <Field label="Scope ID" htmlFor="e-scopeid">
          <input id="e-scopeid" className="input font-mono text-xs" value={scopeId} disabled={scopeType === "organization"} onChange={(e) => setScopeId(e.target.value)} />
        </Field>
      </div>
      {effQ.isError && <ErrorBanner message={errorMessage(effQ.error)} />}
      {effQ.data && (
        <div className="card p-4">
          {effQ.data.platformWide && <Badge tone="accent">Platform-wide — holds every permission</Badge>}
          {effQ.data.permissions.length === 0 ? <p className="text-sm text-subtle">No permissions on this resource.</p> : (
            <div className="mb-3 flex flex-wrap gap-1.5">
              {effQ.data.permissions.map((p) => <code key={p} className="rounded bg-surface-2 px-1.5 py-0.5 text-2xs">{p}</code>)}
            </div>
          )}
          {effQ.data.sources.length > 0 && (
            <div className="mt-3 border-t border-line pt-3">
              <div className="mb-1 text-2xs font-semibold uppercase tracking-wide text-subtle">Granted by</div>
              <ul className="space-y-1 text-xs">
                {effQ.data.sources.map((s, i) => (
                  <li key={i} className="text-muted"><span className="font-medium text-fg">{s.roleName}</span> · {SCOPE_LABEL[s.scopeType] ?? s.scopeType} · {s.via}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

// ── Shared ─────────────────────────────────────────────────────────────────────

function Header({ icon, title, action }: { icon: React.ReactNode; title: string; action?: React.ReactNode }) {
  return (
    <div className="mb-3 flex items-center justify-between">
      <h2 className="flex items-center gap-2 text-[13px] font-semibold"><span className="text-muted">{icon}</span>{title}</h2>
      {action}
    </div>
  );
}

function NameModal({ orgId, open, onOpenChange, title, onCreate, onDone }: { orgId: string; open: boolean; onOpenChange: (o: boolean) => void; title: string; onCreate: (name: string) => Promise<unknown>; onDone: () => void }) {
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { if (open) { setName(""); setError(null); } }, [open]);
  async function submit(e: FormEvent) {
    e.preventDefault(); setBusy(true); setError(null);
    try { await onCreate(name); onDone(); onOpenChange(false); } catch (err) { setError(errorMessage(err)); } finally { setBusy(false); }
  }
  return (
    <Modal open={open} onOpenChange={onOpenChange} title={title}
      footer={<><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button variant="primary" type="submit" form="namef" loading={busy}>Create</Button></>}>
      <form id="namef" onSubmit={submit} noValidate>
        {error && <div className="mb-3"><ErrorBanner message={error} /></div>}
        <Field label="Name" htmlFor="nm"><input id="nm" className="input" autoFocus value={name} onChange={(e) => setName(e.target.value)} /></Field>
      </form>
    </Modal>
  );
}
