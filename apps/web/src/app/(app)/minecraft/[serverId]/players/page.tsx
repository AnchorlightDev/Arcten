"use client";

import { PlayerManager } from "@/components/player-manager";
import { useMcServer } from "@/lib/minecraft-context";
import { useResourceAccess } from "@/lib/resource-access";

/** The players of one of Arcten's own servers. The Players page under Minecraft does the same for all servers at once. */
export default function MinecraftPlayersPage() {
  const { server: s } = useMcServer();
  const access = useResourceAccess("minecraft_server", s.id);
  return <PlayerManager servers={[{ bindingId: s.id, name: s.name }]} canPlayers={access.has("mc.players.manage")} canAllowlist={access.has("mc.allowlist.manage")} />;
}
