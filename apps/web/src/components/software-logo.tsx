import { Box } from "lucide-react";
import { cx } from "./ui";

/**
 * The projects' own logos, from their websites. Some are plain white, so they sit on a coloured tile
 * that shows in both themes. The first name that matches wins.
 */
const LOGOS: { match: RegExp; file: string; tile?: string; className?: string }[] = [
  { match: /neoforge/i, file: "neoforge.png" },
  { match: /forge/i, file: "forge.png" },
  { match: /fabric/i, file: "fabric.png" },
  { match: /purpur/i, file: "purpur.svg", tile: "#17122b" },
  { match: /folia/i, file: "folia.svg", tile: "#2f7d46" },
  { match: /velocity/i, file: "velocity.svg", tile: "#0b86b0" },
  // Waterfall's logo is black.
  { match: /waterfall/i, file: "waterfall.svg", tile: "#2b6cb0", className: "invert" },
  { match: /paper/i, file: "paper.svg", tile: "#2456d6" },
];

/** The logo of a server's software, or a plain box for software without one. The software's name is always shown as text nearby. */
export function SoftwareLogo({ software, className = "h-7 w-7" }: { software: string | null | undefined; className?: string }) {
  const logo = LOGOS.find((l) => l.match.test(software ?? ""));
  const tile = cx("grid shrink-0 place-items-center overflow-hidden rounded-md", className);
  if (!logo) return <span className={cx(tile, "bg-raised text-subtle")} aria-hidden><Box className="h-[60%] w-[60%]" /></span>;
  return (
    <span className={tile} style={logo.tile ? { backgroundColor: logo.tile } : undefined} aria-hidden>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img src={`/software/${logo.file}`} alt="" className={cx(logo.tile ? "h-[70%] w-[70%]" : "h-full w-full", "object-contain", logo.className)} />
    </span>
  );
}
