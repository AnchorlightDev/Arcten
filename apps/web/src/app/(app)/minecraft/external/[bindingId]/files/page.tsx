"use client";

import { ExternalFiles } from "@/components/external-files";
import { providerName, useThisExternalServer } from "@/components/external-servers";
import { useOrg } from "@/lib/org";

/** The files of one server at a hosting provider such as Shockbyte. */
export default function ExternalServerFilesPage() {
  const { can } = useOrg();
  const s = useThisExternalServer();
  return s ? <ExternalFiles bindingId={s.id} provider={providerName(s.providerType)} canManage={can("providers.manage")} /> : null;
}
