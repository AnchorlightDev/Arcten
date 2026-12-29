"use client";

import { ExternalFiles } from "@/components/external-files";
import { providerName, useThisExternalServer } from "@/components/external-servers";
import { ServerFileCheck } from "@/components/server-file-check";
import { useOrg } from "@/lib/org";

/** The files of one server at a hosting provider such as Shockbyte. */
export default function ExternalServerFilesPage() {
  const { can } = useOrg();
  const s = useThisExternalServer();
  if (!s) return null;
  return (
    <>
      <ServerFileCheck bindingId={s.id} canCheck={can("providers.operate")} canTrust={can("providers.manage")} />
      <ExternalFiles bindingId={s.id} provider={providerName(s.providerType)} canManage={can("providers.manage")} />
    </>
  );
}
