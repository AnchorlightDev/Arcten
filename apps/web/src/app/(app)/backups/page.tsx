import { Archive } from "lucide-react";
import { ComingSoon } from "@/components/coming-soon";

export const metadata = { title: "Backups" };

export default function Page() {
  return (
    <ComingSoon
      title="Backups"
      milestone="Milestone 5"
      icon={<Archive className="h-5 w-5" />}
      summary="Scheduled and on-demand backups to local or S3-compatible storage, with verified restores."
      planned={["Safe stopped-server world backups", "Engine-native database backups", "Encrypted remote storage", "Retention policies", "Restore to a temporary location first", "Integrity checksums"]}
    />
  );
}
