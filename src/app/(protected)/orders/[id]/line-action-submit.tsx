"use client";

import { useFormStatus } from "react-dom";

export function LineActionSubmit({ retry = false }: { retry?: boolean }) {
  const { pending } = useFormStatus();
  return <button type="submit" disabled={pending} aria-busy={pending} className="btn-secondary text-red-800 disabled:cursor-wait disabled:opacity-60">
    {pending ? (retry ? "Saving QuickBooks note…" : "Cancelling item…") : (retry ? "Retry QuickBooks note" : "Cancel remaining item")}
  </button>;
}
