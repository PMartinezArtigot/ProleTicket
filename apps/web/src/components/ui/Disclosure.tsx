import { useState } from "react";
import type { ReactNode } from "react";

interface Props {
  title: string;
  description?: string;
  defaultOpen?: boolean;
  children: ReactNode;
}

/** Defer inactive tools until first use. Once opened, keep them mounted so an
 * in-progress signing/recovery operation is never discarded by collapsing UI. */
export default function Disclosure({ title, description, defaultOpen = false, children }: Props) {
  const [activated, setActivated] = useState(defaultOpen);
  const [open, setOpen] = useState(defaultOpen);
  return (
    <details
      className="pt-disclosure"
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        setOpen(next);
        if (next) setActivated(true);
      }}
    >
      <summary>
        <span className="pt-disclosure-text">
          <strong>{title}</strong>
          {description && <span>{description}</span>}
        </span>
        <span className="pt-disclosure-chevron" aria-hidden="true" />
      </summary>
      {activated && <div className="pt-disclosure-body">{children}</div>}
    </details>
  );
}
