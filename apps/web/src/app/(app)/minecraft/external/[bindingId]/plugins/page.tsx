"use client";

import { ExternalCompanion } from "@/components/external-companion";
import { ExternalPlugins } from "@/components/external-plugins";
import { useThisExternalServer } from "@/components/external-servers";
import { useOrg } from "@/lib/org";

/** The plugins of a server at a hosting provider, and the Arcten plugin that Arcten looks after itself. */
export default function ExternalServerPluginsPage() {
  const { can } = useOrg();
  const s = useThisExternalServer();
  if (!s) return null;
  return (
    <div className="-mt-4 flow-root">
      <ExternalPlugins bindingId={s.id} canManage={can("providers.manage")} />
      <ExternalCompanion bindingId={s.id} canManage={can("providers.manage")} />
    </div>
  );
}
