"use client";

import { ArrowLeft } from "lucide-react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ExternalFiles } from "@/components/external-files";
import { externalHref, providerName, useExternalServers } from "@/components/external-servers";
import { EmptyState, ErrorBanner, PageHeader, Skeleton } from "@/components/ui";
import { errorMessage } from "@/lib/api";
import { useOrg } from "@/lib/org";

/** The files of one server at a hosting provider such as Shockbyte. */
export default function ExternalServerFilesPage() {
  const { bindingId } = useParams<{ bindingId: string }>();
  const { can } = useOrg();
  const servers = useExternalServers();
  const s = servers.data?.find((server) => server.id === bindingId);

  const back = (href: string, label: string) => <Link href={href} className="mb-3 inline-flex items-center gap-1 text-xs text-accent-text hover:underline"><ArrowLeft className="h-3 w-3" /> {label}</Link>;

  if (servers.isError) return <>{back("/providers", "Providers")}<ErrorBanner message={errorMessage(servers.error)} onRetry={() => void servers.refetch()} /></>;
  if (!servers.data) return <>{back("/providers", "Providers")}<Skeleton className="h-64" /></>;
  if (!s) {
    return <>{back("/providers", "Providers")}<div className="card"><EmptyState icon={<ArrowLeft className="h-5 w-5" />} title="Server not found"
      body="It may have been removed at the provider, or its connection was deleted." /></div></>;
  }

  return (
    <>
      {back(externalHref(s), s.name)}
      <PageHeader title="Files" description={`The files of ${s.name}, at ${providerName(s.providerType)}.`} />
      <ExternalFiles bindingId={s.id} provider={providerName(s.providerType)} canManage={can("providers.manage")} />
    </>
  );
}
