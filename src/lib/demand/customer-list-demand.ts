export type CustomerDemandRow = {
  invoice: string;
  orderId: string;
  sourceInvoiceId: string | null;
  openQty: number;
  warehouseQty: number;
  waitingQty: number;
  inWarehouse: boolean;
  willCall: boolean;
  qty: number;
  approvedQty: number;
  shippedQty: number;
  invoiceOrderedQty: number | null;
  provenInvoiceShippedQty: number;
  invoiceFullyShipped: boolean;
  canonicalOpenQty?: number;
};

/** Produces one active Customer List row per source invoice after authoritative shipment reconciliation. */
export function mergeOpenCustomerDemand<T extends CustomerDemandRow>(items: T[]): T[] {
  const customerDemandByInvoice = new Map<string, T>();
  for (const item of items) {
    const key = item.sourceInvoiceId
      ? `SOURCE_INVOICE:${item.sourceInvoiceId}`.toUpperCase()
      : `ORDER:${item.orderId}`.toUpperCase();
    const existing = customerDemandByInvoice.get(key);
    if (!existing) {
      customerDemandByInvoice.set(key, { ...item });
      continue;
    }
    existing.openQty += item.openQty;
    if (item.canonicalOpenQty != null) {
      existing.canonicalOpenQty = (existing.canonicalOpenQty ?? 0) + item.canonicalOpenQty;
    }
    existing.warehouseQty += item.warehouseQty;
    existing.waitingQty += item.waitingQty;
    existing.inWarehouse = existing.inWarehouse || item.inWarehouse;
    existing.willCall = existing.willCall || item.willCall;
    existing.qty = Math.max(existing.qty, item.qty);
    existing.approvedQty = Math.max(existing.approvedQty, item.approvedQty);
    existing.shippedQty += item.shippedQty;
    existing.invoiceOrderedQty = existing.invoiceOrderedQty ?? item.invoiceOrderedQty;
    existing.provenInvoiceShippedQty = Math.max(existing.provenInvoiceShippedQty, item.provenInvoiceShippedQty);
    existing.invoiceFullyShipped = existing.invoiceFullyShipped || item.invoiceFullyShipped;
  }
  for (const item of customerDemandByInvoice.values()) {
    if (item.invoiceFullyShipped) {
      item.openQty = 0;
      item.warehouseQty = 0;
      item.waitingQty = 0;
      item.inWarehouse = false;
      continue;
    }
    // The canonical queue already reconciles split invoice lines and completed
    // siblings. Re-expanding its remainder to the invoice/product total would
    // resurrect units shipped on a sibling no longer in the active queue.
    if (item.canonicalOpenQty != null) {
      item.openQty = Math.max(0, item.canonicalOpenQty);
      item.warehouseQty = Math.min(item.warehouseQty, item.openQty);
      item.waitingQty = Math.max(0, item.openQty - item.warehouseQty);
      item.inWarehouse = item.warehouseQty > 0;
      item.qty = Math.max(item.approvedQty, item.openQty + item.shippedQty);
      item.approvedQty = item.qty;
      continue;
    }
    if (item.invoiceOrderedQty == null) continue;
    const orderedQty = Math.max(0, Number(item.invoiceOrderedQty));
    const shippedQty = Math.min(orderedQty, Math.max(0, item.shippedQty, item.provenInvoiceShippedQty));
    item.qty = orderedQty;
    item.approvedQty = orderedQty;
    item.shippedQty = shippedQty;
    item.openQty = Math.max(0, orderedQty - shippedQty);
    item.warehouseQty = Math.min(item.warehouseQty, item.openQty);
    item.waitingQty = Math.max(0, item.openQty - item.warehouseQty);
    item.inWarehouse = item.warehouseQty > 0;
  }
  return Array.from(customerDemandByInvoice.values()).filter((item) => item.openQty > 0);
}
