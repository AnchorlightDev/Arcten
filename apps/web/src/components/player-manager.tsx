"use client";

import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, RefreshCw, XCircle } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";

const ACTIONS = [
  { value: "kick", label: "Kick", need: "players", hint: "Disconnects a player who is online. They can join again.", reason: true },
  { value: "ban", label: "Ban", need: "allowlist", hint: "Disconnects the player and keeps them from joining.", reason: true },
  { value: "pardon", label: "Unban", need: "allowlist", hint: "Lets a banned player join again." },
  { value: "allowlist_add", label: "Add to allowlist", need: "allowlist", hint: "Lets the player join while the allowlist is on." },
  { value: "allowlist_remove", label: "Remove from allowlist", need: "allowlist", hint: "The player can't join while the allowlist is on." },
  { value: "op", label: "Make operator", need: "players", hint: "Operators can run every command on the server. Only do this for people you trust fully." },
  { value: "deop", label: "Remove operator", need: "players", hint: "Takes away the player's operator commands." },
  { value: "allowlist_on", label: "Turn the allowlist on", need: "allowlist", hint: "From then on only allowlisted players and operators can join. Add them first.", list: true },
  { value: "allowlist_off", label: "Turn the allowlist off", need: "allowlist", hint: "From then on everyone who isn't banned can join.", list: true },
] as const satisfies readonly { value: string; label: string; need: "players" | "allowlist"; hint: string; reason?: true; list?: true }[];
type Action = (typeof ACTIONS)[number]["value"];

export interface PlayerServer { bindingId: string; name: string }
interface Person { name: string; operator: string[]; allowlisted: string[]; banned: string[]; reasons: string[] }

/** How many rows of a long list are shown before searching is the better way. */
const SHOWN = 100;

/**
 * The players one or several servers know, and what can be done about them. An action goes to the console
 * of every ticked server at once. The servers have the last word, so the lists are read again afterwards.
 */
export function PlayerManager({ servers, canPlayers, canAllowlist }: { servers: PlayerServer[]; canPlayers: boolean; canAllowlist: boolean }) {
  const { org } = useOrg();
  const qc = useQueryClient();
  const key = (id: string) => ["server-players", org.id, id];
  const lists = useQueries({
    queries: servers.map((s) => ({
      queryKey: key(s.bindingId),
      queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/players", { params: { path: { orgId: org.id, bindingId: s.bindingId } } })),
      // Reading a server's files is slow at a provider, so not on every visit.
      staleTime: 5 * 60_000, refetchOnWindowFocus: false, retry: false,
    })),
  });
  const known = servers.map((s, i) => ({ ...s, q: lists[i]! }));
  const usable = known.filter((s) => s.q.data?.supported !== false);
  const several = usable.length > 1;

  const available = ACTIONS.filter((a) => (a.need === "players" ? canPlayers : canAllowlist));
  const [wanted, setAction] = useState<Action>("kick");
  const action = available.find((a) => a.value === wanted) ?? available[0];
  const [player, setPlayer] = useState("");
  const [reason, setReason] = useState("");
  const [left, setLeft] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const chosen = usable.filter((s) => !left.has(s.bindingId));
  const takesPlayer = action && !("list" in action), takesReason = action && "reason" in action;

  const send = useMutation({
    mutationFn: async () => {
      const { results } = await unwrap(api.POST("/api/v1/organizations/{orgId}/providers/players", {
        params: { path: { orgId: org.id } },
        body: { action: action!.value, servers: chosen.map((s) => s.bindingId), ...(takesPlayer ? { player: player.trim() } : {}), reason: takesReason ? reason : "" },
      }));
      return { results, label: `${action!.label}${takesPlayer ? `: ${player.trim()}` : ""}` };
    },
    // The server writes its lists a moment after the command.
    onSuccess: ({ results }) => setTimeout(() => { for (const r of results) if (r.sent) void qc.invalidateQueries({ queryKey: key(r.bindingId) }); }, 2000),
  });

  const people = new Map<string, Person>();
  for (const s of known) for (const p of s.q.data?.players ?? []) {
    const k = p.name.toLowerCase(), person = people.get(k) ?? { name: p.name, operator: [], allowlisted: [], banned: [], reasons: [] };
    people.set(k, person);
    if (p.operator) person.operator.push(s.name);
    if (p.allowlisted) person.allowlisted.push(s.name);
    if (p.banned) { person.banned.push(s.name); if (p.banReason && !person.reasons.includes(p.banReason)) person.reasons.push(p.banReason); }
  }
  const matching = [...people.values()].filter((p) => p.name.toLowerCase().includes(search.trim().toLowerCase())).sort((a, b) => a.name.localeCompare(b.name));
  const reading = known.filter((s) => s.q.isLoading).length;
  const failed = known.filter((s) => s.q.isError);
  const allowlist = usable.filter((s) => s.q.data?.allowlistOn);

  const pick = (name: string, a: Action) => {
    setPlayer(name); setAction(a); send.reset();
    form.current?.scrollIntoView({ block: "center" });
  };
  /** Where something is so: nothing to add when there is one server, or when it is so on all of them. */
  const where = (names: string[]) => (!several ? "" : names.length === usable.length ? " everywhere" : names.length > 2 ? ` on ${names.length} servers` : ` on ${names.join(" and ")}`);

  if (!reading && !failed.length && !usable.length) return <div className="card p-4 text-sm text-muted">{known[0]?.q.data?.reason ?? "There are no servers whose players can be managed."}</div>;

  return (
    <div className="space-y-4">
      {action && (
        <form ref={form} className="card p-4" onSubmit={(e: FormEvent) => { e.preventDefault(); send.mutate(); }}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Action" htmlFor="player-action" hint={action.hint}>
              <select id="player-action" className="input" value={action.value} onChange={(e) => { setAction(e.target.value as Action); send.reset(); }}>
                {available.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
              </select>
            </Field>
            {takesPlayer && (
              <Field label="Player name" htmlFor="player-name">
                <input id="player-name" className="input" autoComplete="off" autoCapitalize="none" spellCheck={false} required maxLength={17} pattern="\.?[A-Za-z0-9_]{1,16}" title="A Minecraft name: letters, numbers and underscores" value={player} onChange={(e) => setPlayer(e.target.value)} />
              </Field>
            )}
            {takesReason && (
              <Field label="Reason (optional)" htmlFor="player-reason" hint="The player sees this.">
                <input id="player-reason" className="input" autoComplete="off" maxLength={100} value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
            )}
          </div>
          {several && (
            <fieldset className="mt-4">
              <legend className="label">On these servers</legend>
              <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
                {usable.map((s) => (
                  <label key={s.bindingId} className="flex items-center gap-2">
                    <input type="checkbox" className="accent-accent" checked={!left.has(s.bindingId)} onChange={(e) => setLeft((old) => {
                      const next = new Set(old);
                      if (e.target.checked) next.delete(s.bindingId); else next.add(s.bindingId);
                      return next;
                    })} />
                    {s.name}
                  </label>
                ))}
              </div>
            </fieldset>
          )}
          <Button className="mt-4" type="submit" variant={action.value === "ban" || action.value === "op" ? "danger" : "primary"} loading={send.isPending} disabled={!chosen.length || (takesPlayer && !player.trim())}>
            {action.label}{several && ` on ${chosen.length} server${chosen.length === 1 ? "" : "s"}`}
          </Button>
          {send.isError && <div className="mt-3"><ErrorBanner message={errorMessage(send.error)} /></div>}
          {send.data && (
            <div role="status" className="mt-3 text-sm">
              <p>{send.data.label}</p>
              <ul className="mt-1 space-y-1 text-xs">
                {send.data.results.map((r) => (
                  <li key={r.bindingId} className="flex items-start gap-1.5">
                    {r.sent ? <CheckCircle2 className="mt-px h-3.5 w-3.5 shrink-0 text-ok" aria-hidden /> : <XCircle className="mt-px h-3.5 w-3.5 shrink-0 text-danger" aria-hidden />}
                    <span>{r.name ?? "A server"}: {r.sent ? "sent" : <span className="text-danger">{r.error}</span>}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-1.5 text-xs text-muted">The server&apos;s console says whether it worked. The list below is read again in a moment.</p>
            </div>
          )}
        </form>
      )}

      <section className="card" aria-labelledby="known-players">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <h2 id="known-players" className="text-sm font-semibold">Known players</h2>
            <p className="mt-0.5 text-xs text-muted">
              {reading ? `Reading ${reading === 1 ? "one server's" : `${reading} servers'`} lists.` : "Who joined lately, operators, and the allowlist and bans."}
              {usable.some((s) => s.q.data) && ` The allowlist is ${allowlist.length ? `on${where(allowlist.map((s) => s.name))}` : "off"}.`}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <input type="search" aria-label="Find a player" placeholder="Find a player" className="input w-40" value={search} onChange={(e) => setSearch(e.target.value)} />
            <Button size="sm" variant="ghost" aria-label="Read the lists again" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={known.some((s) => s.q.isFetching)} onClick={() => { for (const s of known) void s.q.refetch(); }} />
          </div>
        </div>
        {failed.map((s) => <p key={s.bindingId} className="border-b border-line px-4 py-2.5 text-xs text-danger">{s.name}: {errorMessage(s.q.error)}</p>)}
        {!matching.length ? !reading && <p className="px-4 py-4 text-sm text-muted">{search ? "No known player has that name. You can still type it above." : "These servers don't know any players yet."}</p> : (
          <ul className="divide-y divide-line">
            {matching.slice(0, SHOWN).map((p) => (
              <li key={p.name.toLowerCase()} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5">
                <span className="min-w-32 font-mono text-xs">{p.name}</span>
                {p.banned.length > 0 && <Badge tone="danger">Banned{where(p.banned)}</Badge>}
                {p.operator.length > 0 && <Badge tone="warn">Operator{where(p.operator)}</Badge>}
                {p.allowlisted.length > 0 && <Badge tone="ok">Allowlisted{where(p.allowlisted)}</Badge>}
                <span className="ml-auto flex gap-1">
                  {canPlayers && <Button size="sm" variant="ghost" onClick={() => pick(p.name, "kick")}>Kick</Button>}
                  {canAllowlist && <Button size="sm" variant="ghost" onClick={() => pick(p.name, p.banned.length ? "pardon" : "ban")}>{p.banned.length ? "Unban" : "Ban"}</Button>}
                </span>
                {p.reasons.length > 0 && <span className="w-full break-words text-xs text-muted">Reason: {p.reasons.join(", ")}</span>}
              </li>
            ))}
          </ul>
        )}
        {matching.length > SHOWN && <p className="border-t border-line px-4 py-3 text-xs text-muted">{matching.length - SHOWN} more. Search to find one.</p>}
      </section>
    </div>
  );
}
