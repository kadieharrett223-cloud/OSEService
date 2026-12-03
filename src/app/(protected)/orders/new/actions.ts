"use server";

import { redirect } from "next/navigation";
import { revalidatePath } from "next/cache";
import { requireUser } from "@/lib/auth";
import { normalizeInvoiceLookup } from "@/lib/quickbooks/invoice-lookup";
import { syncQuickbooksInvoicesByNumber } from "@/lib/quickbooks/integration";

export async function findQuickbooksInvoiceAction(formData: FormData) {
  await requireUser();
  const value = String(formData.get("invoice") ?? "");
  let number: string;
  try {
    number = normalizeInvoiceLookup(value);
    await syncQuickbooksInvoicesByNumber(number);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not check QuickBooks. Please try again.";
    redirect(`/orders/new?invoice=${encodeURIComponent(value.trim())}&error=${encodeURIComponent(message)}`);
  }
  revalidatePath("/orders/new");
  redirect(`/orders/new?invoice=${encodeURIComponent(number)}&checked=live`);
}
