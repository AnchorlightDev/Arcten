"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { ExternalPluginInstall } from "@/components/external-plugin-install";
import { PageHeader } from "@/components/ui";
import { useOrg } from "@/lib/org";

/** Put one plugin jar on several servers at a hosting provider, replacing its older version on each. */
export default function ProviderPluginsPage() {
  const { can } = useOrg();
  return (
    <>
      <Link href="/minecraft" className="mb-3 inline-flex items-center gap-1 text-xs text-accent-text hover:underline"><ArrowLeft className="h-3 w-3" /> Minecraft</Link>
      <PageHeader title="Install a plugin" description="Put one plugin on several of your servers at a hosting provider at once. Arcten replaces the older version of it on each server." />
      {can("providers.manage")
        ? <ExternalPluginInstall />
        : <div className="card p-4 text-sm text-muted">Changing a server&apos;s files needs permission to manage hosting providers.</div>}
    </>
  );
}
