"use client";

// Sortable table headers shared by the desk's tables.

export function sortHint(k: string, dir: 1 | -1): string {
  if (k === "seen") return dir === -1 ? "most trades seen first" : "fewest trades seen first";
  if (k === "last") return dir === -1 ? "latest trade first" : "oldest trade first";
  return dir === -1 ? "highest first" : "lowest first";
}

/** Click once for the biggest first, again to flip. Arrows show the column's own values: ↓ biggest on top, ↑ smallest on top. */
export function SortTh<K extends string>({
  label,
  k,
  sort,
  onSort,
  className,
  title,
}: {
  label: string;
  k: K;
  sort: { key: K | null; dir: 1 | -1 };
  onSort: (next: { key: K; dir: 1 | -1 }) => void;
  className?: string;
  title?: string;
}) {
  const on = sort.key === k;
  const first = -1;
  return (
    <th className={`${className ?? ""}${on ? " sorted" : ""}`} aria-sort={on ? (sort.dir === -1 ? "descending" : "ascending") : "none"}>
      <button
        type="button"
        title={(title ? `${title}\n` : "") + (on ? `${sortHint(k, sort.dir)} · click to flip` : `Sort ${sortHint(k, first)}`)}
        onClick={() => onSort({ key: k, dir: on ? (sort.dir === -1 ? 1 : -1) : first })}
      >
        {label}
        <span className="arrow" aria-hidden="true">{on ? (sort.dir === -1 ? "↓" : "↑") : "↕"}</span>
      </button>
    </th>
  );
}
