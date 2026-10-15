import type { ReactNode } from "react";
import { Badge, PageHeader } from "./ui";

/**
 * Honest placeholder for areas not built yet. Shows what's planned and when;
 * never renders sample data.
 */
export function ComingSoon({ title, milestone, icon, summary, planned }: { title: string; milestone: string; icon: ReactNode; summary: string; planned: string[] }) {
  return (
    <>
      <PageHeader title={title} />
      <div className="card px-6 py-12 sm:px-10">
        <div className="mx-auto max-w-lg text-center">
          <div className="mx-auto mb-4 grid h-11 w-11 place-items-center rounded-lg border border-line-strong bg-raised text-muted">{icon}</div>
          <Badge tone="accent">{milestone}</Badge>
          <h2 className="mt-3 text-sm font-semibold">Not available in this release</h2>
          <p className="mt-1 text-sm text-muted">{summary}</p>
        </div>
        <ul className="mx-auto mt-8 grid max-w-xl gap-x-6 gap-y-2 text-[13px] text-muted sm:grid-cols-2">
          {planned.map((p) => (
            <li key={p} className="flex items-start gap-2">
              <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-subtle" />
              {p}
            </li>
          ))}
        </ul>
      </div>
    </>
  );
}
