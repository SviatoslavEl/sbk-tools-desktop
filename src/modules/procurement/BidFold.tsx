import { useState, type ReactNode } from "react";
import type { ProcurementRequirement } from "./types";

/** Preserve expansion when the user types the first character in a new row. */
export function BidFold({ title, placeholder, status, meta, children }: {
  title: string;
  placeholder: string;
  status: string;
  meta?: string;
  children: ReactNode;
}) {
  const [expanded, setExpanded] = useState(!title.trim());
  return (
    <details className="bid-fold" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary>
        <span className="bid-fold-title" title={title}>{title.trim() || placeholder}</span>
        {meta && <span className="bid-fold-meta">{meta}</span>}
        <span className="bid-fold-status">{status}</span>
      </summary>
      <div className="bid-fold-body">{children}</div>
    </details>
  );
}

export function RequirementFold({ row, children }: { row: ProcurementRequirement; children: ReactNode }) {
  return (
    <BidFold title={row.text} placeholder="Новое требование" status={row.status}
      meta={row.mandatory ? "Обязательное" : undefined}>
      {children}
    </BidFold>
  );
}
