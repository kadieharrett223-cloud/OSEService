"use client";

import { useRef, useState, useTransition, type FormEvent } from "react";
import { useRouter } from "next/navigation";

export function ArrivalDatesForm({ containerId, warehouseDate, confirmedDate, estimatedDate }: {
  containerId: string; warehouseDate: string; confirmedDate: string; estimatedDate: string;
}) {
  const router = useRouter();
  const inFlight = useRef(false);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setMessage("");
    setError("");
    const body = new FormData(event.currentTarget);
    try {
      const response = await fetch("/api/containers/arrival-dates", { method: "POST", body });
      const result = await response.json();
      if (!response.ok || !result.success) throw new Error(result.error || "Could not save arrival dates.");
      setMessage("Arrival dates saved.");
      startRefresh(() => router.refresh());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save arrival dates. Please try again.");
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  }

  return <form onSubmit={save} className="mt-5 border-t border-[#e5e7eb] pt-4">
    <input type="hidden" name="container_id" value={containerId} />
    <fieldset disabled={saving || refreshing} className="mt-3 space-y-3">
      <div><label className="label" htmlFor="eta_date">Arrival Estimate</label><input id="eta_date" name="eta_date" type="date" className="input" defaultValue={confirmedDate || estimatedDate} /></div>
      <div><label className="label" htmlFor="warehouse_arrival_date">Confirmed Warehouse Arrival</label><input id="warehouse_arrival_date" name="warehouse_arrival_date" type="date" className="input" defaultValue={warehouseDate} /></div>
    </fieldset>
    <button disabled={saving || refreshing} aria-busy={saving} type="submit" className="mt-4 w-full rounded-lg bg-[#111827] px-4 py-2 text-sm font-semibold text-white transition hover:bg-[#1f2937] disabled:opacity-60">
      {saving ? "Saving…" : refreshing ? "Saved — Updating…" : "Save Dates"}
    </button>
    <p role="status" aria-live="polite" className="mt-2 text-sm text-green-800">{message}{refreshing ? " Updating customer coverage…" : ""}</p>
    {error ? <p role="alert" className="mt-2 text-sm text-red-800">{error}</p> : null}
  </form>;
}
