"use client";

import { useFormStatus } from "react-dom";

export function UploadSubmitButton({ label = "Upload Files" }: { label?: string }) {
  const { pending } = useFormStatus();
  return <button type="submit" className="btn-primary min-h-11 w-full sm:w-auto" disabled={pending} aria-busy={pending} aria-label={pending ? "Uploading files" : label}>
    <span role="status" aria-live="polite">{pending ? "Uploading… Please keep this page open" : label}</span>
  </button>;
}
