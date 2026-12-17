import type { SupabaseClient } from "@supabase/supabase-js";
import { appendQuickbooksInternalMemoForOrder } from "@/lib/quickbooks/integration";

export type LineCancellationEvent = {
  event_id: string;
  order_id: string;
  order_ids: string[];
  line_ids: string[];
  product_ids: string[];
  cancelled_qty: number;
  memo_message: string;
  occurred_at: string;
};

/** An external memo failure never undoes a committed cancellation or repeats a stock operation. */
export async function syncLineCancellationMemo(client: SupabaseClient, event: LineCancellationEvent) {
  let status: "SYNCED" | "FAILED" | "NOT_LINKED" = "SYNCED";
  let errorMessage: string | null = null;
  try {
    const result = await appendQuickbooksInternalMemoForOrder(event.order_id, {
      eventKey: `line-cancel:${event.event_id}`,
      message: event.memo_message,
      occurredAt: event.occurred_at,
    });
    if (result.status === "skipped") status = "NOT_LINKED";
  } catch (error) {
    status = "FAILED";
    errorMessage = error instanceof Error ? error.message : "QuickBooks note could not be saved";
  }
  const { error } = await client.from("shipping_order_lines").update({
    line_cancellation_memo_status: status,
    line_cancellation_memo_error: errorMessage,
  }).eq("line_cancellation_event_id", event.event_id);
  if (error) throw new Error(`Item remains cancelled. Could not record QuickBooks note result: ${error.message}`);
  const audit = await client.from("audit_log").insert({
    entity_type: "shipping_order", entity_id: event.order_id,
    action: status === "SYNCED" ? "ORDER_LINE_CANCELLATION_MEMO_SYNCED" : "ORDER_LINE_CANCELLATION_MEMO_PENDING",
    details: { event_id: event.event_id, status, error: errorMessage },
  });
  if (audit.error) throw new Error(`Item remains cancelled. Could not record note audit: ${audit.error.message}`);
  return status;
}

export async function cancelOrderLine(client: SupabaseClient, input: {
  orderId: string; lineId: string; reason: string; expectedRemaining: number; actorId: string; actorName: string | null;
}) {
  const { data, error } = await client.rpc("cancel_shipping_order_line", {
    p_order_id: input.orderId, p_line_id: input.lineId, p_reason: input.reason,
    p_expected_remaining: input.expectedRemaining, p_actor_id: input.actorId, p_actor_name: input.actorName,
  });
  if (error) throw new Error(error.message);
  if (!data?.event_id) throw new Error("Cancellation result could not be verified. Refresh the order before retrying.");
  return data as LineCancellationEvent;
}
