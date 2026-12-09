import { expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  stock: [{ product_id: "jack", bucket: "ON_FLOOR", delta: 10, source_type: "RECOUNT" }],
  stockReads: 0,
  catalogReads: 0,
}));
// Keep the catalog genuinely cached across requests: invalidation is deliberately absent.
vi.mock("next/cache", () => ({ unstable_cache: (fn: () => Promise<unknown>) => {
  let saved: Promise<unknown> | undefined;
  return () => saved ??= fn();
} }));
vi.mock("@/lib/products/package-dimensions-data", () => ({ getCachedPackageDimensionsBySku: async () => ({}) }));
vi.mock("@/lib/demand/canonical-customer-queue-loader", () => ({ loadCanonicalCustomerQueue: async () => ({
  canonicalLines: [], qboInvoiceLines: [], queue: [], queueByLineId: new Map(),
}) }));
vi.mock("@/lib/supabase/admin", () => ({ getSupabaseAdmin: () => ({ from(table: string) {
  if (table === "inventory_transactions") fixture.stockReads++;
  if (table === "products") fixture.catalogReads++;
  let rows = table === "inventory_transactions" ? fixture.stock
    : table === "products" ? [{ id: "jack", sku: "TJ1101A", canonical_name: "Transmission Jack", status: "Active" }] : [];
  const q: any = { select: () => q, order: () => q, eq: () => q,
    range(from: number, to: number) { rows = rows.slice(from, to + 1); return q; },
    then(resolve: any, reject: any) { return Promise.resolve({ data: rows, error: null }).then(resolve, reject); },
  };
  return q;
} }) }));

import { loadInventoryDisplayModel } from "./inventory-display-model";
import { dashboardAvailabilitySummary, dashboardStockSummary } from "./dashboard-stock";

it("uses a newly committed deduction while the catalog remains cached, including Dashboard totals", async () => {
  const before = await loadInventoryDisplayModel();
  expect(before.displayRows[0]).toMatchObject({ onFloor: 10, availableNow: 10 });
  fixture.stock = [...fixture.stock, { product_id: "jack", bucket: "ON_FLOOR", delta: -1, source_type: "FULFILLMENT" }];
  const after = await loadInventoryDisplayModel();
  expect(fixture.catalogReads).toBe(1);
  expect(fixture.stockReads).toBe(2);
  expect(after.displayRows[0]).toMatchObject({ onFloor: 9, availableNow: 9 });
  expect(dashboardAvailabilitySummary(after.displayRows).availableInventory).toBe(9);
  expect(dashboardStockSummary([{ id: "jack", sku: "TJ1101A" }], after.stockTransactions,
    [{ product_id: "jack", stock_product_id: "jack", operational_key: "TJ1101A" }]).onFloorInventory).toBe(9);
});
