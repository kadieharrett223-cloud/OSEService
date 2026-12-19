import React from "react";
import { expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ writes: vi.fn(), entry: { id: "misc", source_sku: "MISC ASSESSORIES", source_description: "Misc accessories", source_system: "QBO_FORWARD_INTAKE", source_record_id: "source" } }));
vi.mock("@/lib/auth", () => ({ requireUser: async () => ({ id: "test-user" }) }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(url); } }));
vi.mock("@/lib/product-queue", () => ({ recalculateProductQueues: vi.fn() }));
vi.mock("@/lib/orders/orders-projection-cache", () => ({ revalidateOrdersProjection: vi.fn() }));
vi.mock("@/lib/supabase/admin", () => ({ getSupabaseAdmin: () => ({ from(table: string) {
  const rows = table === "manual_product_mapping_queue" ? [fixture.entry] : [];
  const query: any = { select() { return query; }, eq() { return query; }, order() { return query; },
    maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
    then: (resolve: any) => Promise.resolve({ data: rows, error: null }).then(resolve),
    update: fixture.writes, insert: fixture.writes, upsert: fixture.writes };
  return query;
} }) }));
import ProductMappingsPage from "./page";
import { createFocusedProductMappingAction, resolveManualProductMappingAction, resolveProductMappingForSkuAction } from "./actions";

it.each([
  ["MISC ASSESSORIES", "Misc accessories"],
  ["Dispatch-1", "Alaska Airlines Roundtrip tickets from SEA - SFO"],
])("keeps non-inventory %s warnings and direct links from offering or saving a product mapping", async (sku, description) => {
  fixture.entry.source_sku = sku;
  fixture.entry.source_description = description;
  vi.stubGlobal("React", React);
  const page: any = await ProductMappingsPage({ searchParams: Promise.resolve({ source_sku: sku }) });
  const text = (node: any): string => typeof node === "string" ? node : Array.isArray(node) ? node.map(text).join("") : node?.props ? text(node.props.children) : "";
  expect(text(page)).toContain("no mapping required");
  expect(text(page)).not.toContain("Map This QuickBooks Item");
  const forms: any[] = [];
  const visit = (node: any) => { if (Array.isArray(node)) return node.forEach(visit); if (!node?.props) return; if (node.type === "form") forms.push(node); visit(node.props.children); };
  visit(page);
  expect(forms).toEqual([]);
  const form = new FormData();
  form.set("sourceSku", sku); form.set("sourceDescription", description); form.set("productId", "stale-product"); form.set("queueId", "misc");
  for (const action of [createFocusedProductMappingAction, resolveManualProductMappingAction, resolveProductMappingForSkuAction]) {
    await expect(action(form)).rejects.toThrow(/non-inventory/);
  }
  expect(fixture.writes).not.toHaveBeenCalled();
});
