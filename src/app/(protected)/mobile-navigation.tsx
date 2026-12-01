"use client";

import { useRef, useState, type ReactNode } from "react";

export function MobileNavigation({ children }: { children: ReactNode }) {
  const toggle = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return <div className="occ-navigation" data-open={open} onKeyDown={event => {
    if (event.key === "Escape") {
      setOpen(false);
      toggle.current?.focus();
    }
  }}>
    <div className="occ-navigation-toggle"><span>Olympic Command Center</span><button ref={toggle} type="button" aria-expanded={open} aria-controls="occ-workflow-navigation" onClick={() => setOpen(!open)}>{open ? "Close menu" : "☰ Menu"}</button></div>
    <div id="occ-workflow-navigation" className="occ-navigation-panel" onClick={event => {
      if ((event.target as HTMLElement).closest("a")) setOpen(false);
    }}>{children}</div>
  </div>;
}
