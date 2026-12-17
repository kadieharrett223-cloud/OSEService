import { cancelOrderLineAction, retryLineCancellationMemoAction } from "../actions";
import { LineActionSubmit } from "./line-action-submit";

export function LineCancellationPanel({ orderId, lineId, remainingQty, cancelledAt, cancelledQty, reason, memoStatus, memoError }: {
  orderId: string; lineId: string; remainingQty: number;
  cancelledAt?: string | null; cancelledQty?: number | null; reason?: string | null;
  memoStatus?: string | null; memoError?: string | null;
}) {
  if (cancelledAt) return <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
    <p className="font-semibold">Cancelled · {cancelledQty ?? 0} remaining unit(s)</p>
    <p>{reason}</p>
    <p className="mt-1 text-xs">Shipped quantities and physical stock are unchanged.</p>
    <p className="mt-2">{memoStatus === "SYNCED" ? "QuickBooks internal note saved." : memoStatus === "NOT_LINKED" ? "No linked QuickBooks invoice; cancellation is recorded in OCC." : "QuickBooks note pending. The item remains cancelled."}</p>
    {memoError ? <p className="mt-1 text-xs">{memoError}</p> : null}
    {memoStatus !== "SYNCED" && memoStatus !== "NOT_LINKED" ? <form action={retryLineCancellationMemoAction} className="mt-2">
      <input type="hidden" name="orderId" value={orderId} /><input type="hidden" name="lineId" value={lineId} />
      <LineActionSubmit retry />
    </form> : null}
  </div>;
  if (remainingQty <= 0) return null;
  return <details className="rounded-lg border border-red-200 bg-white p-3 text-sm">
    <summary className="cursor-pointer font-semibold text-red-800">Cancel this item</summary>
    <form action={cancelOrderLineAction} className="mt-3 space-y-3">
      <input type="hidden" name="orderId" value={orderId} /><input type="hidden" name="lineId" value={lineId} />
      <input type="hidden" name="expectedRemaining" value={remainingQty} />
      <p>Cancel the remaining {remainingQty} unit(s) and release their warehouse/container reservations. Any shipped units stay recorded. This adds an internal QuickBooks note; credits and refunds are handled separately.</p>
      <label className="block">Cancellation reason<input name="reason" className="input mt-1" minLength={3} maxLength={1000} required /></label>
      <label className="flex items-start gap-2"><input type="checkbox" name="confirmation" value="CANCEL_REMAINING_ITEM" required /><span>Cancel this item’s remaining {remainingQty} unit(s).</span></label>
      <LineActionSubmit />
    </form>
  </details>;
}
