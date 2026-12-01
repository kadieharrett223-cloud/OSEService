import { AsyncLocalStorage } from "node:async_hooks";
import { expect, it, vi } from "vitest";
const fixture = vi.hoisted(() => ({ scope: null as AsyncLocalStorage<boolean> | null }));
vi.mock("next/cache", () => ({ unstable_cache: (fn: (...args: unknown[]) => Promise<unknown>) => (...args: unknown[]) => fixture.scope!.run(true, () => fn(...args)) }));
vi.mock("@/lib/supabase/admin", () => ({ getSupabaseAdmin: () => ({ from: () => {
  const query = { select: () => query, limit: () => query, eq: () => query, order: () => query, range: () => query,
    then: (resolve: (value: unknown) => unknown) => Promise.resolve({data:[],error:null}).then(resolve) };
  return query;
} }) }));
vi.mock("@/lib/inventory/inventory-display-model", () => ({ loadInventoryDisplayModel: async () => {
  // Next bypasses inner unstable_cache scopes: this must run at request scope.
  expect(fixture.scope!.getStore()).not.toBe(true);
  return {coverageByLineId:new Map(),coverageByProduct:new Map(),canonicalProductKeyById:new Map(),productIdBySku:new Map()};
} }));
import { getCachedOrdersDataset } from "./orders-list-read-model";

it("loads shared inventory caches outside the Orders source-cache rebuild", async () => {
  fixture.scope = new AsyncLocalStorage<boolean>();
  const result = await getCachedOrdersDataset();
  expect(result.projectedOrders).toEqual([]);
  expect(result.tabCounts).toEqual({orders:0,new:0,warehouse:0,partial:0,archived:0,cancelled:0});
});
