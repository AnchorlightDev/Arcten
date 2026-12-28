import Link from "next/link";
import type { ReactNode } from "react";

/** One server as a card, for phones: a table that wide would separate its buttons from its name. */
export function ServerCard({ logo, name, detail, status, href, facts = [], summary, actions, children }: {
  /** Shown before the name. */
  logo?: ReactNode;
  name: string;
  detail: ReactNode;
  status: ReactNode;
  href?: string;
  /** Label and value pairs. Ones without a value are left out. */
  facts?: [label: string, value: ReactNode][];
  /** A few short lines in place of facts, for a long list. */
  summary?: ReactNode;
  /** Buttons at the end of the summary. */
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="group relative px-4 py-3.5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          {logo}
          <div className="min-w-0">
            <div className="break-words text-sm font-medium">
              {href ? <Link href={href} className="after:absolute after:inset-0 group-hover:text-accent-text">{name}</Link> : name}
            </div>
            <div className="text-xs text-subtle">{detail}</div>
          </div>
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">{status}</div>
      </div>
      {(summary || actions) && (
        <div className="mt-2 flex items-end justify-between gap-3">
          <div className="min-w-0 space-y-0.5 break-words text-xs text-muted">{summary}</div>
          {/* Above the card's link, which covers the whole card. */}
          {actions && <div className="relative shrink-0">{actions}</div>}
        </div>
      )}
      {facts.length > 0 && <dl className="mt-2.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
        {facts.filter(([, value]) => value).map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-subtle">{label}</dt>
            <dd className="break-words text-muted">{value}</dd>
          </div>
        ))}
      </dl>}
      {children}
    </li>
  );
}
