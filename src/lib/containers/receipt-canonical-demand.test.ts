import { expect, it, vi } from "vitest";
import type { getSupabaseAdmin } from "@/lib/supabase/admin";

const fixture = vi.hoisted(() => {
  const products = [{ id: "motor", sku: "HPU2203", canonical_name: "Motor" }, { id: "old-motor", sku: "000181", canonical_name: "HPU2203" }];
  const line = (id: string, productId: string, order: string, position: number) => ({
    id, product_id: productId, approved_qty: 1, ordered_qty: 1, fulfilled_qty: 0,
    approval_status: "APPROVED", fulfillment_status: "PENDING", warehouse_status: "APPROVED",
    created_at: "2026-01-01", queue_position_start: position, inventory_allocations: [],
    products: products.find(p => p.id === productId),
    shipping_orders: { id: order, order_number: order, legacy_customer_name: order },
  });
  const canonicalLines = [line("qbo", "motor", "first", 99), line("legacy", "motor", "first", 1), line("next", "old-motor", "second", 2)];
  const queue = [{ lineId: "qbo", orderId: "first", invoice: "first", openQty: 1, position: "1", orderCreatedAt: "2026-01-01" },
    { lineId: "next", orderId: "second", invoice: "second", openQty: 1, position: "2", orderCreatedAt: "2026-01-01" }];
  return { products, canonicalLines, queue };
});
vi.mock("@/lib/products/old-erp-product-identity", () => ({ getCachedOldErpProductIdentityBySourceRecordId: async () => ({}) }));
vi.mock("@/lib/demand/canonical-customer-queue-loader", () => ({
  loadCanonicalCustomerQueue: async () => ({
    canonicalLines: fixture.canonicalLines,
    queueByLineId: new Map([["qbo", fixture.queue[0]], ["legacy", fixture.queue[0]], ["next", fixture.queue[1]]]),
    queueByProductId: new Map([["motor", [fixture.queue[0]]], ["old-motor", [fixture.queue[1]]]]),
  }),
}));
import { loadContainerReceipt } from "./container-coverage";

it("spends actual receipts once per canonical obligation, including product aliases, without changing business records", async () => {
  const writes = vi.fn(() => { throw new Error("Read-only receipt projection"); });
  const before = JSON.stringify(fixture);
  const db = { from: (table: string) => {
    const query = {
      select: () => query, eq: () => query, neq: () => query, in: () => query, order: () => query, range: () => query,
      maybeSingle: async () => ({ data: { lifecycle_status: "RECEIVED" } }),
      update: writes, insert: writes, upsert: writes, delete: writes,
      then: (resolve: (value: unknown) => unknown) => Promise.resolve({ data: {
        products: fixture.products, product_aliases: [{ product_id: "old-motor", alias: "HPU2203" }],
        container_lines: [{ id: "manifest", product_id: "motor", ordered_qty: 2, on_order_qty: 2, received_qty: 2, products: fixture.products[0] }],
        inventory_transactions: [], inventory_allocations: [], shipping_order_lines: fixture.canonicalLines,
      }[table] ?? [], error: null }).then(resolve),
    }; return query;
  } };
  const receipt = await loadContainerReceipt(db as unknown as ReturnType<typeof getSupabaseAdmin>, "received");
  expect(receipt.rows.map(row => [row.lineId, row.orderId, row.productId, row.remainingQty, row.coveredQty, row.queuePosition])).toEqual([
    ["qbo", "first", "motor", 1, 1, 1], ["next", "second", "motor", 1, 1, 2],
  ]);
  // A historical receipt can cover these units as a capacity preview while
  // current owner stock is exhausted. It must never imply warehouse readiness.
  expect(receipt.forecastRows.map(row => row.warehouseCoverageQty)).toEqual([0, 0]);
  expect(receipt.lines[0].demandQty).toBe(2);
  expect([...receipt.eligibleLineIds]).toEqual(["qbo", "next"]);
  expect(JSON.stringify(fixture)).toBe(before);
  expect(writes).not.toHaveBeenCalled();
});
