import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ auth: vi.fn(), cancel: vi.fn(), memo: vi.fn(), client: {} }));
vi.mock("@/lib/auth", () => ({ requireUser: state.auth }));
vi.mock("@/lib/supabase/admin", () => ({ getSupabaseAdmin: () => state.client }));
vi.mock("@/lib/orders/line-cancellation", () => ({ cancelOrderLine: state.cancel, syncLineCancellationMemo: state.memo }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); } }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), unstable_cache: (fn: unknown) => fn }));
vi.mock("@/lib/product-queue", () => ({ recalculateProductQueues: vi.fn() }));
vi.mock("@/lib/orders/orders-projection-cache", () => ({ revalidateOrdersProjection: vi.fn() }));
vi.mock("@/lib/orders/erp-health-cache", () => ({ revalidateErpHealth: vi.fn() }));
vi.mock("@/lib/quickbooks/integration", () => ({ appendQuickbooksInternalMemoForOrder: vi.fn(), syncQuickbooksInvoice: vi.fn() }));
import { cancelOrderLineAction } from "@/app/(protected)/orders/actions";

const orderId = "11111111-1111-4111-8111-111111111111";
const lineId = "22222222-2222-4222-8222-222222222222";
function form() {
  const data = new FormData();
  for (const [key, value] of Object.entries({ orderId, lineId, reason: "Customer cancelled", expectedRemaining: "1", confirmation: "CANCEL_REMAINING_ITEM", actorId: "forged-employee", actorName: "Someone else" })) data.set(key, value);
  return data;
}
beforeEach(() => {
  vi.clearAllMocks();
  state.auth.mockResolvedValue({ id: "33333333-3333-4333-8333-333333333333", fullName: "Signed-in employee" });
  state.cancel.mockResolvedValue({ event_id: "event", order_id: orderId, order_ids: [orderId], line_ids: [lineId], product_ids: ["product"] });
  state.memo.mockResolvedValue("SYNCED");
});
it("uses only the verified signed session identity, never actor fields posted by the browser", async () => {
  await expect(cancelOrderLineAction(form())).rejects.toThrow("Item%20cancelled");
  expect(state.cancel).toHaveBeenCalledWith(state.client, {
    orderId, lineId, reason: "Customer cancelled", expectedRemaining: 1,
    actorId: "33333333-3333-4333-8333-333333333333", actorName: "Signed-in employee",
  });
});
it("rejects an unsigned request before calling the privileged cancellation transaction", async () => {
  state.auth.mockRejectedValue(new Error("Login required"));
  await expect(cancelOrderLineAction(form())).rejects.toThrow("Login required");
  expect(state.cancel).not.toHaveBeenCalled();
  expect(state.memo).not.toHaveBeenCalled();
});
