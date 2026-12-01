import { expect, it, vi } from "vitest";
vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/lib/supabase/admin", () => ({ getSupabaseAdmin: vi.fn() }));
import { probeTableColumns } from "./orders-schema-columns";

it("checks all supported columns with one request", async () => {
  const probe = vi.fn(async () => ({ error: null }));
  expect(await probeTableColumns(probe, ["id", "note", "document_type"])).toEqual(["id", "note", "document_type"]);
  expect(probe).toHaveBeenCalledExactlyOnceWith("id,note,document_type");
});
it("keeps older schema compatibility when one column is absent", async () => {
  const probe = vi.fn(async (columns: string) => ({error: columns.includes("note") ? {code:"42703",message:"column absent"} : null}));
  expect(await probeTableColumns(probe, ["id", "note"])).toEqual(["id"]);
});
it("does not turn connection or permission failures into cached missing features", async () => {
  const probe = vi.fn(async () => ({error:{code:"57014",message:"statement timeout"}}));
  await expect(probeTableColumns(probe, ["id"])).rejects.toThrow("statement timeout");
});
it("handles genuinely absent optional tables", async () => {
  expect(await probeTableColumns(async () => ({error:{code:"PGRST205",message:"missing table"}}), ["id"])).toEqual([]);
});
