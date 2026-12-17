import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
const memo = vi.hoisted(() => vi.fn());
vi.mock("@/lib/quickbooks/integration", () => ({ appendQuickbooksInternalMemoForOrder: memo }));
import { cancelOrderLine, syncLineCancellationMemo, type LineCancellationEvent } from "./line-cancellation";
import { getCanonicalPhysicalOrderSummary, remainingCanonicalPhysicalLineIds } from "./physical-fulfillment";
import { classifyOrder } from "./order-visibility";
import { planQuickbooksOrderRefresh } from "./quickbooks-refresh";
import { getCanonicalOpenDemandLines } from "@/lib/demand/product-demand";
import { orderWarehouseCoverage } from "./order-warehouse-coverage";
import { evaluateOrderHealth } from "./order-health";

const cancelled = {
  id: "cancelled-line", product_id: "lift", qbo_invoice_line_id: "qbo-1",
  qbo_invoice_lines: { qbo_line_id: "1", qbo_sku: "4PML-9" },
  ordered_qty: 3, approved_qty: 3, fulfilled_qty: 1, cancelled_qty: 2,
  line_cancelled_at: "2026-12-17T16:00:00Z", fulfillment_status: "CANCELLED",
  approval_status: "REMOVED", warehouse_status: "IN_WAREHOUSE", products: { sku: "4PML-9" },
};
const active = { ...cancelled, id: "active-line", qbo_invoice_line_id: "qbo-2",
  qbo_invoice_lines: { qbo_line_id: "2", qbo_sku: "4PML-9" },
  ordered_qty: 1, approved_qty: 1, fulfilled_qty: 0, cancelled_qty: 0,
  line_cancelled_at: null, fulfillment_status: "PENDING", approval_status: "APPROVED" };
const rawPayload = { Line: [
  { Id: "1", DetailType: "SalesItemLineDetail", SalesItemLineDetail: { Qty: 3, ItemRef: { name: "4PML-9" } } },
  { Id: "2", DetailType: "SalesItemLineDetail", SalesItemLineDetail: { Qty: 1, ItemRef: { name: "4PML-9" } } },
] };
const event: LineCancellationEvent = { event_id: "event-1", order_id: "order-1", order_ids: ["order-1"],
  line_ids: ["cancelled-line"], product_ids: ["lift"], cancelled_qty: 2,
  memo_message: "Cancel remaining 2; 1 shipped unchanged", occurred_at: "2026-12-17T16:00:00Z" };

describe("individual item cancellation", () => {
  beforeEach(() => memo.mockReset());
  it("closes only the exact invoice row, preserves shipments, and consumes no forecast capacity", () => {
    const summary = getCanonicalPhysicalOrderSummary({ rawPayload, lines: [active, cancelled] });
    expect(summary).toMatchObject({ ordered: 4, fulfilled: 1, remaining: 1 });
    expect(summary.items[0]).toMatchObject({ remaining: 0, cancelled: 2, fulfilled: 1, line: { id: "cancelled-line" } });
    expect(summary.items[1]).toMatchObject({ remaining: 1, line: { id: "active-line" } });
    expect([...remainingCanonicalPhysicalLineIds(summary)]).toEqual(["active-line"]);
    expect(orderWarehouseCoverage(summary.items, new Map())).toMatchObject({ inStockQty: 0, incomingQty: 0 });
  });
  it("a cancelled exact obligation beats pending/fulfilled shadow rows without closing a second same-SKU row", () => {
    const shadow = { ...cancelled, id: "shadow", line_cancelled_at: null, fulfillment_status: "FULFILLED", fulfilled_qty: 3 };
    const summary = getCanonicalPhysicalOrderSummary({ rawPayload, lines: [shadow, active, cancelled] });
    expect(summary.items[0]?.line?.id).toBe("cancelled-line");
    expect(summary.items[0]?.fulfilled).toBe(1);
    // A shadow linked to line 1 must not supply shipment evidence to line 2.
    expect(summary.items[1]?.remaining).toBe(1);
  });
  it("keeps a fully cancelled order in history, outside active warehouse and customer queues", () => {
    const payload = { Line: rawPayload.Line.slice(0, 1) };
    const order = { review_status: "APPROVED", shipping_order_lines: [cancelled], qbo_invoices: { raw_payload: payload } };
    expect(classifyOrder(order)).toMatchObject({ isArchivedOrder: true, isVisibleOperationalOrder: false, isWarehouseOrder: false, isPartiallyShippedOrder: false });
    expect(getCanonicalPhysicalOrderSummary({ lines: [cancelled] })).toMatchObject({ ordered: 3, fulfilled: 1, remaining: 0 });
    expect(getCanonicalOpenDemandLines([cancelled], new Set(), new Set())).toEqual([]);
  });
  it("preserves a partly shipped legacy representation closed in the same exact cancellation event", () => {
    const legacy = { ...cancelled, id: "legacy", qbo_invoice_line_id: null, qbo_invoice_lines: null, line_cancellation_event_id: "same-event" };
    const shadow = { ...cancelled, fulfilled_qty: 0, cancelled_qty: 3, line_cancellation_event_id: "same-event" };
    const summary = getCanonicalPhysicalOrderSummary({ rawPayload, lines: [legacy, shadow, active] });
    expect(summary).toMatchObject({ ordered: 4, fulfilled: 1, remaining: 1 });
    expect(summary.items[0]?.line?.id).toBe("legacy");
    expect(summary.items[1]?.line?.id).toBe("active-line");
  });
  it("keeps cancelled-item health clean while retaining its shipment evidence", () => {
    expect(evaluateOrderHealth({ lines: [{ ...cancelled, queue_position_start: null, queue_position_count: null,
      inventory_allocations: [{ quantity: 2, allocation_status: "RELEASED" }] }],
      qboRawPayload: { Line: rawPayload.Line.slice(0, 1) },
      shipments: [{ lines: [{ shipping_order_line_id: cancelled.id, quantity: 1 }] }],
    })).toEqual([]);
  });
  it("does not reactivate a cancellation during refresh, removal, or a stale duplicate representation", () => {
    const invoice = { id: "qbo-1", product_id: "lift", qbo_sku: "4PML-9", ordered_qty: 3 };
    const shadow = { ...cancelled, id: "shadow", line_cancelled_at: null, fulfilled_qty: 0 };
    for (const invoiceLines of [[invoice], []]) {
      const plan = planQuickbooksOrderRefresh(invoiceLines, [shadow, cancelled], new Map());
      expect(plan.updates).toEqual([]);
      expect(plan.inserts).toEqual([]);
      expect(plan.removals.some(row => row.lineId === cancelled.id)).toBe(false);
    }
  });
  it("a cancellation resolution also excludes an approved bridge rescued from historical demand", () => {
    const shadow = { ...active, qbo_invoice_line_id: "qbo-1", logical_demand_key: "qbo-1" };
    expect(getCanonicalOpenDemandLines([shadow], new Set(), new Set(), [
      { qbo_invoice_line_id: "qbo-1", resolution_type: "CANCELLED_CLOSED", status: "ACTIVE" },
    ])).toEqual([]);
    expect(getCanonicalOpenDemandLines([active], new Set(), new Set(), [
      { qbo_invoice_line_id: "qbo-1", resolution_type: "CANCELLED_CLOSED", status: "ACTIVE" },
    ])).toHaveLength(1);
  });
  it("does not turn historical mapping removals into deliberate cancellations", () => {
    expect(getCanonicalPhysicalOrderSummary({ rawPayload: { Line: rawPayload.Line.slice(0, 1) }, lines: [{ ...cancelled, line_cancelled_at: null }] }).remaining).toBe(3);
  });
  it("rejects an unsuccessful database cancellation before attempting any QuickBooks note", async () => {
    const client = { rpc: vi.fn().mockResolvedValue({ error: { message: "quantity changed" } }) } as unknown as SupabaseClient;
    await expect(cancelOrderLine(client, { orderId: "order", lineId: "line", reason: "cancel", expectedRemaining: 2, actorId: "actor", actorName: "Employee" })).rejects.toThrow("quantity changed");
    expect(memo).not.toHaveBeenCalled();
  });
  it("passes the authenticated login session identity separately from an employee foreign key", async () => {
    const rpc = vi.fn().mockResolvedValue({ data: event, error: null });
    const client = { rpc } as unknown as SupabaseClient;
    const actorId = "4af182cb-eaa0-4a4a-af69-c909a044c588";
    await expect(cancelOrderLine(client, { orderId: "order", lineId: "line", reason: "Customer cancelled", expectedRemaining: 2, actorId, actorName: "Kadie" })).resolves.toEqual(event);
    expect(rpc).toHaveBeenCalledWith("cancel_shipping_order_line", {
      p_order_id: "order", p_line_id: "line", p_reason: "Customer cancelled", p_expected_remaining: 2,
      p_actor_id: actorId, p_actor_name: "Kadie",
    });
  });
  it("persists a note failure and retries the same event without re-cancelling or touching stock", async () => {
    const eq = vi.fn().mockResolvedValue({ error: null });
    const update = vi.fn(() => ({ eq }));
    const insert = vi.fn().mockResolvedValue({ error: null });
    const from = vi.fn((table: string) => table === "shipping_order_lines" ? { update } : { insert });
    const client = { from } as unknown as SupabaseClient;
    memo.mockRejectedValueOnce(new Error("QuickBooks unavailable")).mockResolvedValueOnce({ status: "already_synced" });
    expect(await syncLineCancellationMemo(client, event)).toBe("FAILED");
    expect(update).toHaveBeenLastCalledWith({ line_cancellation_memo_status: "FAILED", line_cancellation_memo_error: "QuickBooks unavailable" });
    expect(await syncLineCancellationMemo(client, event)).toBe("SYNCED");
    expect(memo.mock.calls[0]).toEqual(memo.mock.calls[1]);
    expect(memo).toHaveBeenLastCalledWith("order-1", { eventKey: "line-cancel:event-1", message: event.memo_message, occurredAt: event.occurred_at });
    expect(new Set(from.mock.calls.map(call => call[0]))).toEqual(new Set(["shipping_order_lines", "audit_log"]));
  });
});
