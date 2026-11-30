import { expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ tables: {} as Record<string, any[]>, queue: null as any }));
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/lib/products/package-dimensions-data", () => ({ getCachedPackageDimensionsBySku: async () => ({}) }));
vi.mock("@/lib/demand/canonical-customer-queue-loader", () => ({ loadCanonicalCustomerQueue: async () => fixture.queue }));
vi.mock("@/lib/supabase/admin", () => ({ getSupabaseAdmin: () => ({
  from(table: string) {
    let rows = fixture.tables[table] ?? [];
    const query: any = {
      select: () => query, order: () => query,
      eq: (key: string, value: unknown) => { rows = rows.filter(row => row[key] === value); return query; },
      neq: (key: string, value: unknown) => { rows = rows.filter(row => row[key] !== value); return query; },
      range: (from: number, to: number) => { rows = rows.slice(from, to + 1); return query; },
      then: (resolve: any) => Promise.resolve({ data: rows, error: null }).then(resolve),
    };
    return query;
  },
}) }));

import { loadInventoryDisplayModel } from "./inventory-display-model";

it("reads retired catalog identities and retains their paid open obligations in Inventory", async () => {
  const line = {
    id: "paid-line", product_id: "retired", ordered_qty: 3, approved_qty: 3, fulfilled_qty: 0,
    approval_status: "APPROVED", fulfillment_status: "PENDING", warehouse_status: "IN_WAREHOUSE",
    fulfillment_source: "WAREHOUSE", legacy_item_code: "4032XL", inventory_allocations: [],
    shipping_orders: { id: "order", source_invoice_id: "invoice", source_type: "QBO_INVOICE",
      review_status: "APPROVED", created_at: "2026-11-22", legacy_customer_name: "Paid customer",
      qbo_invoices: { invoice_number: "127481", raw_payload: { Balance: 0 } } },
  };
  const row = { lineId: line.id, openQty: 3, position: "1-3" };
  fixture.queue = { canonicalLines: [line], qboInvoiceLines: [], queue: [row], queueByLineId: new Map([[line.id, row]]) };
  fixture.tables = {
    products: [
      { id: "retired", sku: "4032XL", canonical_name: "Three Car Storage Lift", status: "Inactive" },
      { id: "unused", sku: "RETIRED", canonical_name: "Unused", status: "Inactive" },
    ],
    inventory_transactions: [{ id: "recount", product_id: "retired", bucket: "ON_FLOOR", delta: 4, source_type: "RECOUNT", created_at: "2026-10-14" }],
  };
  const before = JSON.stringify(fixture.tables);
  const model = await loadInventoryDisplayModel();
  const lift = model.displayRows.find(row => row.sku === "4032XL");
  expect(lift).toMatchObject({ onFloor: 4, openDemand: 3, availableNow: 1 });
  expect(lift?.customerQueue).toEqual([expect.objectContaining({ invoice: "127481", openQty: 3 })]);
  expect(model.displayRows.some(row => row.sku === "RETIRED")).toBe(false);
  expect(JSON.stringify(fixture.tables)).toBe(before);

  // Closing the obligation retires its display again; no business state is written.
  fixture.queue = { canonicalLines: [{ ...line, fulfilled_qty: 3 }], qboInvoiceLines: [], queue: [], queueByLineId: new Map() };
  expect((await loadInventoryDisplayModel()).displayRows).toEqual([]);
});
