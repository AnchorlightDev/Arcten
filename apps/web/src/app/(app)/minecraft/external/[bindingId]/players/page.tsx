"use client";

import { ExternalPlayerActivity } from "@/components/external-player-activity";
import { useThisExternalServer } from "@/components/external-servers";
import { PlayerManager } from "@/components/player-manager";
import { useOrg } from "@/lib/org";

/** The players of a server at a hosting provider, and when they are on. */
export default function ExternalServerPlayersPage() {
  const { can } = useOrg();
  const s = useThisExternalServer();
  if (!s) return null;
  const manage = can("providers.operate");
  return (
    <div className={manage ? undefined : "-mt-4 flow-root"}>
      {manage && <PlayerManager servers={[{ bindingId: s.id, name: s.name }]} canPlayers canAllowlist />}
      <ExternalPlayerActivity bindingId={s.id} />
    </div>
  );
}
