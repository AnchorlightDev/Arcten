"use client";

import { useMutation, useQueries, useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, RefreshCw, XCircle } from "lucide-react";
import { useRef, useState, type FormEvent } from "react";
import { Badge, Button, ErrorBanner, Field } from "@/components/ui";
import { api, errorMessage, unwrap } from "@/lib/api";
import { useOrg } from "@/lib/org";
import { useResourceAccess } from "@/lib/resource-access";
import { useUpkeep } from "@/components/external-servers";

const ACTIONS = [
  { value: "kick", label: "Kick", need: "players", hint: "Disconnects a player who is online. They can join again.", reason: true, network: true },
  { value: "ban", label: "Ban", need: "allowlist", hint: "Disconnects the player and keeps them from joining.", reason: true, network: true },
  { value: "pardon", label: "Unban", need: "allowlist", hint: "Lets a banned player join again.", network: true },
  { value: "allowlist_add", label: "Add to allowlist", need: "allowlist", hint: "Lets the player join while the allowlist is on." },
  { value: "allowlist_remove", label: "Remove from allowlist", need: "allowlist", hint: "The player can't join while the allowlist is on." },
  { value: "op", label: "Make operator", need: "players", hint: "Operators can run every command on the server. Only do this for people you trust fully." },
  { value: "deop", label: "Remove operator", need: "players", hint: "Takes away the player's operator commands." },
  { value: "allowlist_on", label: "Turn the allowlist on", need: "allowlist", hint: "From then on only allowlisted players and operators can join. Add them first.", list: true },
  { value: "allowlist_off", label: "Turn the allowlist off", need: "allowlist", hint: "From then on everyone who isn't banned can join.", list: true },
] as const satisfies readonly { value: string; label: string; need: "players" | "allowlist"; hint: string; reason?: true; list?: true; network?: true }[];
type Action = (typeof ACTIONS)[number]["value"];

export interface PlayerServer { bindingId: string; name: string }
interface Person { name: string; online: string[]; operator: string[]; allowlisted: string[]; banned: string[]; reasons: string[] }

/** The proxies this person may use. Those with LiteBans take kicks and bans for the whole network, where one on a single server would do nothing. */
function useProxies(): PlayerServer[] {
  const { org, can } = useOrg();
  const servers = useUpkeep(), everywhere = useResourceAccess("organization", org.id);
  return servers.data?.filter((s) => /velocity/i.test(s.software ?? "") && (s.own ? everywhere.has("mc.players.manage") || everywhere.has("mc.allowlist.manage") : can("providers.operate"))) ?? [];
}

/** How many rows of a long list are shown before searching is the better way. */
const SHOWN = 100;

/**
 * The players one or several servers know, and what can be done about them. An action goes to the console
 * of every ticked server at once. The servers have the last word, so the lists are read again afterwards.
 * Kicks and bans go to the network's proxy when it can take them.
 */
export function PlayerManager({ servers: given, canPlayers, canAllowlist }: { servers: PlayerServer[]; canPlayers: boolean; canAllowlist: boolean }) {
  const { org } = useOrg();
  const qc = useQueryClient();
  const proxies = useProxies();
  const servers = [...given, ...proxies.filter((p) => !given.some((s) => s.bindingId === p.bindingId))];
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
  /** Proxies that take kicks and bans for every server behind them, and the servers with lists of their own. */
  const networks = usable.filter((s) => s.q.data?.network), plain = usable.filter((s) => !networks.includes(s) && !proxies.some((p) => p.bindingId === s.bindingId));
  const several = plain.length > 1;

  const available = ACTIONS.filter((a) => (a.need === "players" ? canPlayers : canAllowlist));
  const [wanted, setAction] = useState<Action>("kick");
  const action = available.find((a) => a.value === wanted) ?? available[0];
  const [player, setPlayer] = useState("");
  const [reason, setReason] = useState("");
  /** Boxes someone ticked or unticked, kept apart for what a proxy can do and what it can't. */
  const [ticks, setTicks] = useState<Record<string, boolean>>({});
  const [search, setSearch] = useState("");
  const form = useRef<HTMLFormElement>(null);
  const viaNetwork = !!action && "network" in action && networks.length > 0;
  const targets = viaNetwork ? [...networks, ...plain] : plain;
  const tick = (s: PlayerServer) => `${viaNetwork} ${s.bindingId}`;
  const ticked = targets.filter((s) => ticks[tick(s)] ?? (!viaNetwork || networks.includes(s)));
  const kicking = action?.value === "kick";

  // Asking who is on is a command in the server's console. A proxy knows it for its whole network, so then only that is asked.
  // Until it is known whether there is such a proxy, nothing is asked.
  const proxyPending = known.some((s) => s.q.isLoading && proxies.some((p) => p.bindingId === s.bindingId));
  const asked = (proxyPending ? [] : networks.length ? [...networks, ...(kicking ? ticked.filter((s) => !networks.includes(s)) : [])] : plain).filter((s) => canPlayers && s.q.data?.running);
  const onlineKey = (id: string) => ["server-players-online", org.id, id];
  const answers = useQueries({
    queries: asked.map((s) => ({
      queryKey: onlineKey(s.bindingId),
      queryFn: () => unwrap(api.GET("/api/v1/organizations/{orgId}/providers/servers/{bindingId}/players/online", { params: { path: { orgId: org.id, bindingId: s.bindingId } } })),
      staleTime: 30_000, refetchOnWindowFocus: false, retry: false,
    })),
  });
  const online = asked.map((s, i) => ({ ...s, q: answers[i]!, players: answers[i]!.data?.players ?? null }));
  const isOn = (id: string, name: string) => !!online.find((o) => o.bindingId === id)?.players?.some((p) => p.name.toLowerCase() === name.trim().toLowerCase());
  const asking = proxyPending || online.some((o) => o.q.isLoading), silent = online.filter((o) => !o.q.isLoading && !o.players);
  const kickable = [...new Map(online.filter((o) => ticked.some((s) => s.bindingId === o.bindingId)).flatMap((o) => (o.players ?? []).map((p) => [p.name.toLowerCase(), p.name]))).values()].sort((a, b) => a.localeCompare(b));
  // Only where the player is: a kick anywhere else would do nothing.
  const chosen = kicking ? ticked.filter((s) => isOn(s.bindingId, player)) : ticked;
  const proxyUnknown = !!action && "network" in action && proxyPending;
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
    onSuccess: ({ results }) => setTimeout(() => {
      for (const r of results) if (r.sent) for (const k of [key(r.bindingId), onlineKey(r.bindingId)]) void qc.invalidateQueries({ queryKey: k });
    }, 2000),
  });

  const people = new Map<string, Person>();
  const personOf = (name: string) => {
    const k = name.toLowerCase(), person = people.get(k) ?? { name, online: [], operator: [], allowlisted: [], banned: [], reasons: [] };
    people.set(k, person);
    return person;
  };
  for (const s of online) for (const p of s.players ?? []) {
    const person = personOf(p.name), at = p.server ?? s.name;
    // A proxy and the server behind it name the same place differently: one of them is enough.
    if (!person.online.length || !networks.length) person.online.push(at);
  }
  for (const s of known) for (const p of s.q.data?.players ?? []) {
    const person = personOf(p.name);
    if (p.operator) person.operator.push(s.name);
    if (p.allowlisted) person.allowlisted.push(s.name);
    if (p.banned) { person.banned.push(s.name); if (p.banReason && !person.reasons.includes(p.banReason)) person.reasons.push(p.banReason); }
  }
  const matching = [...people.values()].filter((p) => p.name.toLowerCase().includes(search.trim().toLowerCase()))
    .sort((a, b) => Number(b.online.length > 0) - Number(a.online.length > 0) || a.name.localeCompare(b.name));
  const reading = known.filter((s) => s.q.isLoading).length;
  const failed = known.filter((s) => s.q.isError);
  const allowlist = plain.filter((s) => s.q.data?.allowlistOn);

  const pick = (name: string, a: Action) => {
    setPlayer(name); setAction(a); send.reset();
    form.current?.scrollIntoView({ block: "center" });
  };
  /** Where something is so: nothing to add when there is one server, or when it is so on all of them. */
  const where = (names: string[]) => (!several ? "" : names.length === plain.length ? " everywhere" : names.length > 2 ? ` on ${names.length} servers` : ` on ${names.join(" and ")}`);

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
            {kicking && (
              <Field label="Player" htmlFor="player-online" hint={asking ? "Asking who is online." : silent.length ? `${silent.map((s) => s.name).join(" and ")} didn't say who is online.` : kickable.length ? undefined : "Nobody is online there right now."}>
                <select id="player-online" className="input" required disabled={!kickable.length} value={kickable.find((n) => n.toLowerCase() === player.trim().toLowerCase()) ?? ""} onChange={(e) => { setPlayer(e.target.value); send.reset(); }}>
                  <option value="">{asking ? "Asking..." : "Choose who to kick"}</option>
                  {kickable.map((n) => <option key={n} value={n}>{n}</option>)}
                </select>
              </Field>
            )}
            {takesPlayer && !kicking && (
              <Field label="Player name" htmlFor="player-name">
                <input id="player-name" className="input" autoComplete="off" autoCapitalize="none" spellCheck={false} required maxLength={17} pattern="\.?[A-Za-z0-9_]{1,16}" title="A Minecraft name: letters, numbers and underscores" value={player} onChange={(e) => setPlayer(e.target.value)} />
              </Field>
            )}
            {takesReason && (
              <Field label="Reason (optional)" htmlFor="player-reason" hint={action.value === "ban" && viaNetwork ? "The player sees this. With LiteBans, starting it with a time such as 7d makes the ban temporary." : "The player sees this."}>
                <input id="player-reason" className="input" autoComplete="off" maxLength={100} value={reason} onChange={(e) => setReason(e.target.value)} />
              </Field>
            )}
          </div>
          {targets.length > 1 && (
            <fieldset className="mt-4">
              <legend className="label">On these servers</legend>
              <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
                {targets.map((s) => (
                  <label key={s.bindingId} className="flex items-center gap-2">
                    <input type="checkbox" className="accent-accent" checked={ticked.includes(s)} onChange={(e) => { const on = e.target.checked; setTicks((old) => ({ ...old, [tick(s)]: on })); }} />
                    {s.name}{networks.includes(s) && " (whole network)"}
                  </label>
                ))}
              </div>
              {viaNetwork && <p className="mt-1.5 text-xs text-muted">LiteBans on the proxy keeps this network&apos;s bans, so kicks and bans go there. Only tick a server as well if it isn&apos;t behind that proxy.</p>}
            </fieldset>
          )}
          <Button className="mt-4" type="submit" variant={action.value === "ban" || action.value === "op" ? "danger" : "primary"} loading={send.isPending} disabled={!chosen.length || proxyUnknown || (takesPlayer && !player.trim())}>
            {action.label}{viaNetwork ? chosen.length > 0 && ` on ${chosen.map((s) => s.name).join(" and ")}` : several && !kicking && ` on ${chosen.length} server${chosen.length === 1 ? "" : "s"}`}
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
              {reading ? `Reading ${reading === 1 ? "one server's" : `${reading} servers'`} lists.` : "Who is online or joined lately, operators, and the allowlist and bans."}
              {networks.length > 0 && " Bans kept by LiteBans aren't listed."}
              {usable.some((s) => s.q.data) && ` The allowlist is ${allowlist.length ? `on${where(allowlist.map((s) => s.name))}` : "off"}.`}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <input type="search" aria-label="Find a player" placeholder="Find a player" className="input w-40" value={search} onChange={(e) => setSearch(e.target.value)} />
            <Button size="sm" variant="ghost" aria-label="Read the lists again" icon={<RefreshCw className="h-3.5 w-3.5" />} loading={known.some((s) => s.q.isFetching)} onClick={() => { for (const s of [...known, ...online]) void s.q.refetch(); }} />
          </div>
        </div>
        {failed.map((s) => <p key={s.bindingId} className="border-b border-line px-4 py-2.5 text-xs text-danger">{s.name}: {errorMessage(s.q.error)}</p>)}
        {!matching.length ? !reading && <p className="px-4 py-4 text-sm text-muted">{search ? "No known player has that name. You can still type it above." : "These servers don't know any players yet."}</p> : (
          <ul className="divide-y divide-line">
            {matching.slice(0, SHOWN).map((p) => (
              <li key={p.name.toLowerCase()} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-4 py-2.5">
                <span className="min-w-32 font-mono text-xs">{p.name}</span>
                {p.online.length > 0 && <Badge tone="accent">Online{several || networks.length ? ` on ${p.online.join(" and ")}` : ""}</Badge>}
                {p.banned.length > 0 && <Badge tone="danger">Banned{where(p.banned)}</Badge>}
                {p.operator.length > 0 && <Badge tone="warn">Operator{where(p.operator)}</Badge>}
                {p.allowlisted.length > 0 && <Badge tone="ok">Allowlisted{where(p.allowlisted)}</Badge>}
                <span className="ml-auto flex gap-1">
                  {canPlayers && p.online.length > 0 && <Button size="sm" variant="ghost" onClick={() => pick(p.name, "kick")}>Kick</Button>}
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
