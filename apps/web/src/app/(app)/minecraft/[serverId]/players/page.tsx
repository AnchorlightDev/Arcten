"use client";

import { useQuery } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import Link from "next/link";
import { Badge, Button, ErrorBanner, Field, PageHeader } from "@/components/ui";
import { api, ArctenApiError, errorMessage, unwrap } from "@/lib/api";
import { useMcServer } from "@/lib/minecraft-context";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";

const actions = [
  { value: "kick", label: "Kick player", permission: "mc.players.manage", help: "Disconnect a player who is currently online." },
  { value: "op", label: "Grant operator", permission: "mc.players.manage", help: "Give this player server operator privileges." },
  { value: "deop", label: "Remove operator", permission: "mc.players.manage", help: "Remove this player's server operator privileges." },
  { value: "ban", label: "Ban player", permission: "mc.allowlist.manage", help: "Ban this Java username from joining." },
  { value: "pardon", label: "Unban player", permission: "mc.allowlist.manage", help: "Remove this Java username's ban." },
  { value: "allowlist_add", label: "Add to allowlist", permission: "mc.allowlist.manage", help: "Allow this Java username to join when the allowlist is enabled." },
  { value: "allowlist_remove", label: "Remove from allowlist", permission: "mc.allowlist.manage", help: "Remove this Java username from the allowlist." },
] as const;

type PlayerRecord = { name?: unknown; uuid?: unknown };
function records(text: string | null | undefined): PlayerRecord[] {
  if (!text) return [];
  try { const value: unknown = JSON.parse(text); return Array.isArray(value) ? value.filter((row): row is PlayerRecord => !!row && typeof row === "object") : []; }
  catch { return []; }
}

export default function MinecraftPlayersPage() {
  const { server } = useMcServer();
  const { org } = useOrg();
  const access = useResourceAccess("minecraft_server", server.id);
  const available = actions.filter((item) => access.has(item.permission));
  const files = useQuery({
    queryKey: ["minecraft-player-records", org.id, server.id],
    enabled: server.edition === "java" && server.kind === "server" && access.has("files.view"),
    retry: false,
    queryFn: async () => {
      const paths = ["usercache.json", "whitelist.json", "ops.json", "banned-players.json"] as const;
      const entries = await Promise.all(paths.map(async (path) => {
        try {
          const file = await unwrap(api.GET("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/files/content", { params: { path: { orgId: org.id, serverId: server.id }, query: { path } } }));
          return [path, records(file.text)] as const;
        } catch (error) {
          if (error instanceof ArctenApiError && error.status === 404) return [path, []] as const;
          throw error;
        }
      }));
      const byName = new Map<string, { name: string; uuid?: string; allowlisted: boolean; operator: boolean; banned: boolean }>();
      const get = (row: PlayerRecord) => {
        const name = typeof row.name === "string" ? row.name : "";
        if (!/^[A-Za-z0-9_]{3,16}$/.test(name)) return null;
        const key = name.toLowerCase();
        let player = byName.get(key);
        if (!player) { player = { name, allowlisted: false, operator: false, banned: false }; byName.set(key, player); }
        if (typeof row.uuid === "string") player.uuid = row.uuid;
        return player;
      };
      for (const [path, rows] of entries) for (const row of rows) {
        const player = get(row);
        if (!player) continue;
        if (path === "whitelist.json") player.allowlisted = true;
        if (path === "ops.json") player.operator = true;
        if (path === "banned-players.json") player.banned = true;
      }
      return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
    },
  });
  const [action, setAction] = useState<(typeof actions)[number]["value"]>("kick");
  const actionValue = available.some((item) => item.value === action) ? action : (available[0]?.value ?? "kick");
  const [player, setPlayer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const selected = actions.find((item) => item.value === actionValue);
  const canUseSelected = !!selected && access.has(selected.permission);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true); setError(null); setNotice(null);
    try {
      await unwrap(api.POST("/api/v1/organizations/{orgId}/minecraft/servers/{serverId}/players/actions", {
        params: { path: { orgId: org.id, serverId: server.id } }, body: { action: actionValue, player: player.trim() },
      }));
      setNotice(`${selected?.label ?? "Action"} command sent for ${player.trim()}. Check the console for the server response.`);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  }

  return (
    <div className="space-y-5">
      <PageHeader title="Player management" description="Manage Java player access with permission-checked server actions." />
      {error && <ErrorBanner message={error} />}
      {notice && <div role="status" className="rounded border border-ok/30 bg-ok/5 px-3 py-2 text-xs text-fg">{notice} <Link className="text-accent-text hover:underline" href={`/minecraft/${server.id}/console`}>Open console</Link></div>}
      {server.edition !== "java" || server.kind !== "server" ? <div className="card p-4 text-sm text-muted">Player actions are currently available for standalone Java servers.</div> : (
      <>
      <section className="card">
        <div className="border-b border-line px-4 py-3"><h2 className="text-[13px] font-semibold">Known players</h2><p className="mt-1 text-xs text-muted">Read from the server's user cache, allowlist, operator list, and player bans.</p></div>
        {!access.has("files.view") ? <p className="px-4 py-4 text-xs text-muted">Grant <code>files.view</code> to see saved player records. Player actions use their separate permissions.</p>
          : files.isLoading ? <p className="px-4 py-4 text-xs text-muted">Loading player records…</p>
            : files.isError ? <p className="px-4 py-4 text-xs text-danger">Could not read the server's player files.</p>
              : !files.data?.length ? <p className="px-4 py-4 text-xs text-muted">No saved player records were found.</p>
                : <div className="divide-y divide-line">{files.data.map((person) => {
                  const suggestedAction = person.banned ? "pardon" : person.operator ? "deop" : person.allowlisted ? "allowlist_remove" : "allowlist_add";
                  const suggestion = actions.find((item) => item.value === suggestedAction);
                  const canPrepare = !!suggestion && access.has(suggestion.permission);
                  return <div key={person.name.toLowerCase()} className="flex flex-wrap items-center gap-2 px-4 py-2.5">
                    <span className="min-w-32 font-mono text-xs">{person.name}</span>
                    {person.allowlisted && <Badge tone="ok">Allowlisted</Badge>}{person.operator && <Badge>Operator</Badge>}{person.banned && <Badge tone="danger">Banned</Badge>}
                    {canPrepare && <Button size="sm" className="ml-auto" onClick={() => { setPlayer(person.name); setAction(suggestedAction); }}>{suggestion!.label}</Button>}
                    {!canPrepare && <Button size="sm" className="ml-auto" variant="ghost" onClick={() => setPlayer(person.name)}>Use name</Button>}
                  </div>;
                })}</div>}
      </section>
      <section className="card p-4">
        <h2 className="text-[13px] font-semibold">Run a player action</h2>
        <p className="mt-1 text-xs text-muted">Actions are sent to a running standalone Java server and audited. Enter a Java username (3–16 letters, numbers or underscores). Bedrock servers and proxies are not supported here.</p>
        {available.length === 0 ? <p className="mt-4 text-sm text-muted">You need a player-management or allowlist-management permission to use this screen.</p> : (
          <form className="mt-4 grid gap-4 sm:grid-cols-2" onSubmit={(event) => void submit(event)}>
            <Field label="Action" htmlFor="player-action" hint={selected?.help}>
              <select id="player-action" className="input" value={actionValue} onChange={(event) => setAction(event.target.value as typeof action)}>
                {available.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
              </select>
            </Field>
            <Field label="Java username" htmlFor="player-name" hint="The server must be online to apply this action.">
              <input id="player-name" className="input" autoComplete="off" minLength={3} maxLength={16} pattern="[A-Za-z0-9_]{3,16}" required value={player} onChange={(event) => setPlayer(event.target.value)} placeholder="PlayerName" />
            </Field>
            <div className="sm:col-span-2"><Button variant="primary" type="submit" loading={busy} disabled={!canUseSelected || server.status !== "running" || !player.trim()}>Send action</Button></div>
          </form>
        )}
      </section>
      </>
      )}
      <p className="text-xs text-subtle">The server's console confirms whether the command succeeded. This screen does not claim a ban, allowlist change, or operator change until the server reports it.</p>
    </div>
  );
}
