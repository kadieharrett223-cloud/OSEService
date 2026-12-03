import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";
import { invoiceNumberQuery, savedInvoiceNumberPattern } from "@/lib/quickbooks/invoice-lookup";

const state = vi.hoisted(() => ({
  user: vi.fn(), sync: vi.fn(), revalidate: vi.fn(),
  data: {} as Record<string, Array<Record<string, unknown>>>, error: null as string | null,
}));
vi.mock("@/lib/auth", () => ({ requireUser: state.user }));
vi.mock("@/lib/quickbooks/integration", () => ({ syncQuickbooksInvoicesByNumber: state.sync }));
vi.mock("next/cache", () => ({ revalidatePath: state.revalidate }));
vi.mock("next/navigation", () => ({ redirect: (url: string) => { throw new Error(`redirect:${url}`); } }));
vi.mock("@/app/(protected)/orders/actions", () => ({ createOrderFromQuickbooksInvoiceAction: vi.fn() }));
vi.mock("@/app/(protected)/orders/new/order-submit-button", () => ({
  OrderSubmitButton: ({ label }: { label: string }) => React.createElement("button", null, label),
}));
vi.mock("@/lib/supabase/admin", () => ({ getSupabaseAdmin: () => ({ from(table: string) {
  let rows = state.data[table] ?? [];
  let from = 0, to = Infinity;
  const q = {
    select() { return q; }, order() { return q; }, limit() { return q; },
    range(start: number, end: number) { from = start; to = end; return q; },
    ilike(key: string, value: string) { rows = rows.filter(r => String(r[key]).toLowerCase() === value.toLowerCase()); return q; },
    in(key: string, values: string[]) { rows = rows.filter(r => values.includes(String(r[key]))); return q; },
    then(resolve: (value: unknown) => unknown) { return Promise.resolve({ data: rows.slice(from, to + 1), error: state.error ? { message: state.error } : null }).then(resolve); },
  }; return q;
} }) }));
import NewOrderPage from "@/app/(protected)/orders/new/page";
import { findQuickbooksInvoiceAction } from "@/app/(protected)/orders/new/actions";

beforeEach(() => {
  vi.stubGlobal("React", React);
  state.user.mockReset().mockResolvedValue({ id: "staff" });
  state.sync.mockReset().mockResolvedValue({ invoiceCount: 2, customerCount: 0 });
  state.revalidate.mockReset(); state.error = null;
  state.data = { qbo_invoices: [], customers: [], shipping_orders: [] };
});

it("checks live QuickBooks when a new invoice has not reached the saved snapshot", async () => {
  const before = renderToStaticMarkup(await NewOrderPage({ searchParams: Promise.resolve({ invoice: "127600" }) }));
  expect(before).toContain("Select Find Invoice to check QuickBooks now");
  expect(before).not.toContain("No QuickBooks invoices matched");
  const form = new FormData(); form.set("invoice", " 127600 ");
  await expect(findQuickbooksInvoiceAction(form)).rejects.toThrow("redirect:/orders/new?invoice=127600&checked=live");
  expect(state.sync).toHaveBeenCalledExactlyOnceWith("127600");
  expect(state.revalidate).toHaveBeenCalledWith("/orders/new");
});

it("keeps duplicate invoice numbers separated by customer and exact snapshot identity", async () => {
  state.data.qbo_invoices = [
    { id: "qbo-42450", invoice_number: "127600", customer_id: "northern", payment_status: "Unpaid", total_amount: 1518 },
    { id: "qbo-42451", invoice_number: "127600", customer_id: "henry", payment_status: "Paid", total_amount: 0 },
    { id: "unrelated", invoice_number: "1276001", customer_id: "northern", payment_status: "Paid", total_amount: 99 },
  ];
  state.data.customers = [{ id: "northern", company_name: "Northern Tool" }, { id: "henry", full_name: "Henry Thompson" }];
  const html = renderToStaticMarkup(await NewOrderPage({ searchParams: Promise.resolve({ invoice: "127600", checked: "live" }) }));
  expect(html).toContain("Northern Tool"); expect(html).toContain("Henry Thompson");
  expect(html).toContain('name="qbo_invoice_id" value="qbo-42450"');
  expect(html).toContain('name="qbo_invoice_id" value="qbo-42451"');
  expect(html).not.toContain('value="unrelated"');
  expect(html).toContain("Add With Payment Hold");
});

it("reports failed live retrieval as an error rather than a false missing-invoice result", async () => {
  state.sync.mockRejectedValueOnce(new Error("QuickBooks connection unavailable"));
  const form = new FormData(); form.set("invoice", "127600");
  await expect(findQuickbooksInvoiceAction(form)).rejects.toThrow("error=QuickBooks%20connection%20unavailable");
  expect(state.revalidate).not.toHaveBeenCalled();
  const html = renderToStaticMarkup(await NewOrderPage({ searchParams: Promise.resolve({ invoice: "127600", error: "QuickBooks connection unavailable" }) }));
  expect(html).toContain("QuickBooks connection unavailable");
  expect(html).not.toContain("No QuickBooks invoices matched");
});

it("does not silently omit a duplicate invoice beyond the API page limit", async () => {
  state.data.qbo_invoices = Array.from({ length: 1001 }, (_, i) => ({ id: `match-${i}`, invoice_number: "127600", payment_status: "Paid", total_amount: 1 }));
  const html = renderToStaticMarkup(await NewOrderPage({ searchParams: Promise.resolve({ invoice: "127600", checked: "live" }) }));
  expect(html.match(/name="qbo_invoice_id"/g)).toHaveLength(1001);
  expect(html).toContain('value="match-1000"');
});

it("requires authentication before looking up or saving invoice snapshots", async () => {
  state.user.mockRejectedValueOnce(new Error("Sign in required"));
  await expect(findQuickbooksInvoiceAction(new FormData())).rejects.toThrow("Sign in required");
  expect(state.sync).not.toHaveBeenCalled();
});

it("does not disguise a database failure as no QuickBooks matches", async () => {
  state.error = "snapshot read failed";
  await expect(NewOrderPage({ searchParams: Promise.resolve({ invoice: "127600" }) })).rejects.toThrow("Could not load invoice matches");
});

it("uses exact DocNumber identity and escapes QBO query literals and saved LIKE patterns", () => {
  expect(invoiceNumberQuery("127600", 201)).toBe("select * from Invoice where DocNumber = '127600' order by Id startposition 201 maxresults 200");
  expect(invoiceNumberQuery("A'B\\C")).toContain("DocNumber = 'A\\'B\\\\C'");
  expect(savedInvoiceNumberPattern("INV_10%")).toBe("INV\\_10\\%");
  expect(() => invoiceNumberQuery(" ")).toThrow("valid QuickBooks invoice number");
});
