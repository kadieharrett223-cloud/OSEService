/**
 * Decides what re-entering a QuickBooks invoice should change on an existing order.
 *
 * Kept free of database access so the rules — above all "never touch a line that already shipped"
 * — can be tested directly.
 */

import { isMiscNonInventoryItem } from "./misc-non-inventory";

export type RefreshInvoiceLine = {
  id: string;
  qbo_line_id?: string | null;
  product_id?: string | null;
  ordered_qty?: number | null;
  qbo_sku?: string | null;
  source_description?: string | null;
};

export type RefreshOrderLine = {
  id: string;
  qbo_invoice_line_id?: string | null;
  legacy_item_code?: string | null;
  product_id?: string | null;
  ordered_qty?: number | null;
  approved_qty?: number | null;
  fulfilled_qty?: number | null;
  line_cancelled_at?: string | null;
};

export type RefreshPlan = {
  updates: Array<{ lineId: string; ordered_qty: number; approved_qty: number; approval_status: string; product_id: string | null; qboInvoiceLineId?: string }>;
  inserts: Array<{ qboInvoiceLineId: string; productId: string; orderedQty: number; qboSku: string | null; qboLineId: string | null }>;
  skippedShipped: string[];
  skippedUnmapped: string[];
  removals: Array<{ lineId: string; productId: string | null }>;
  productIds: string[];
};

export type InvoiceOrderResolution =
  | { action: "refresh"; orderId: string }
  | { action: "create" };

/** An invoice already in the system is always reused, so entering it can never create a duplicate. */
export function resolveInvoiceOrder(existingOrder: { id: string } | null | undefined): InvoiceOrderResolution {
  return existingOrder?.id ? { action: "refresh", orderId: existingOrder.id } : { action: "create" };
}

/** Match QBO's deleted-item variants to the corresponding live product alias. */
export function qboSkuCandidates(value: string | null | undefined) {
  const raw = String(value ?? "").trim();
  if (!raw) return [] as string[];

  const candidates = [raw.toUpperCase()];
  let liveSku = raw
    .replace(/\s*\(deleted[^)]*\)\s*$/i, "")
    .trim()
    .toUpperCase();
  if (liveSku && liveSku !== candidates[0]) candidates.push(liveSku);

  while (/[-\s]1$/.test(liveSku)) {
    liveSku = liveSku.replace(/[-\s]1$/, "").trim();
    if (liveSku && !candidates.includes(liveSku)) candidates.push(liveSku);
  }
  if (/-PKG$/.test(liveSku)) {
    liveSku = liveSku.replace(/-PKG$/, "").trim();
    if (liveSku && !candidates.includes(liveSku)) candidates.push(liveSku);
  }
  // Historical import rows often retain a vendor prefix (for example
  // "HL-4PML-9") while the current QBO catalog uses the actual model code
  // ("4PML-9").  Those are the same item, not separate inventory.  Strip
  // only the known prefix when the remaining code starts with a model digit;
  // this deliberately leaves real names such as HLCJ-6 and HPU1103 intact.
  const withoutVendorPrefix = liveSku.match(/^(?:HL|HK|YZ)-([0-9].*)$/)?.[1] ?? null;
  if (withoutVendorPrefix && !candidates.includes(withoutVendorPrefix)) candidates.push(withoutVendorPrefix);
  return candidates;
}

/**
 * Returns the positive-quantity line identities currently present in the
 * authoritative QBO invoice payload.  Snapshot tables retain historical
 * records after an invoice is edited, so their rows alone cannot decide
 * which same-SKU line is still live.
 */
export function liveQuickBooksLineQuantities(rawPayload: { Line?: unknown[] } | null | undefined) {
  const quantities = new Map<string, number>();
  for (const rawLine of rawPayload?.Line ?? []) {
    if (!rawLine || typeof rawLine !== "object") continue;
    const line = rawLine as {
      Id?: string | number | null;
      SalesItemLineDetail?: { Qty?: number | string | null } | null;
    };
    const id = String(line.Id ?? "").trim();
    const quantity = Number(line.SalesItemLineDetail?.Qty ?? 0);
    if (id && Number.isFinite(quantity) && quantity > 0) quantities.set(id, quantity);
  }
  return quantities;
}

/**
 * Builds the safe lookup used by both QBO snapshot sync and forward intake.
 * A direct catalog SKU is authoritative. An alias is usable only when it
 * points to one product, so an old duplicate alias cannot silently route a
 * newly-paid customer to the wrong queue.
 */
export function buildSafeQboProductIdByAlias(
  products: Array<{ id: string; sku: string | null; status?: string | null }>,
  aliases: Array<{ product_id: string; alias: string | null }>,
) {
  const directProductIdsBySku = new Map<string, Set<string>>();
  const aliasProductIdsBySku = new Map<string, Set<string>>();
  const add = (target: Map<string, Set<string>>, value: string | null, productId: string) => {
    const key = String(value ?? "").trim().toUpperCase();
    if (!key) return;
    const productIds = target.get(key) ?? new Set<string>();
    productIds.add(productId);
    target.set(key, productIds);
  };

  for (const product of products) add(directProductIdsBySku, product.sku, product.id);
  for (const alias of aliases) add(aliasProductIdsBySku, alias.alias, alias.product_id);

  const resolved = new Map<string, string>();
  const statusById = new Map(products.map(product => [product.id, product.status?.toUpperCase()]));
  for (const [sku, productIds] of directProductIdsBySku) {
    // An explicitly retired SKU must not override its unique active, approved
    // alias. Unknown status retains the existing conservative direct-SKU rule.
    if ([...productIds].every(id => statusById.get(id) === "INACTIVE")) {
      const activeAliases = [...(aliasProductIdsBySku.get(sku) ?? [])]
        .filter(id => statusById.get(id) === "ACTIVE");
      if (activeAliases.length === 1) {
        resolved.set(sku, activeAliases[0]!);
        continue;
      }
      // Multiple active destinations require mapping review, never a guess.
      if (activeAliases.length > 1) continue;
    }
    if (productIds.size === 1) resolved.set(sku, [...productIds][0]!);
  }
  for (const [sku, productIds] of aliasProductIdsBySku) {
    if (!directProductIdsBySku.has(sku) && productIds.size === 1) {
      resolved.set(sku, [...productIds][0]!);
    }
  }
  return resolved;
}

/** Resolve only exact, already-approved SKU aliases; this never guesses a product. */
export function resolveKnownQboProductId(
  qboSku: string | null | undefined,
  productIdByAlias: Map<string, string>,
  existingProductId: string | null | undefined = null,
  itemIdentityChanged = false,
) {
  const aliasProductId = qboSkuCandidates(qboSku)
    .map((candidate) => productIdByAlias.get(candidate))
    .find(Boolean) ?? null;
  // A direct catalog SKU (or one unique, approved alias) is current source
  // truth.  Retaining a stale saved product here previously let an old wrong
  // link keep routing a real 4PC-6 line to a different product after every
  // QBO sync.  Only an unknown/ambiguous QBO label may retain the existing
  // identity; it is not safe to infer a replacement from that label.
  if (aliasProductId) return aliasProductId;
  // QBO sometimes displays two approved model names as "SKU (alternate SKU)".
  // Accept this only when BOTH exact labels independently resolve to the same
  // product. A partial match or conflicting alternative must remain in review.
  const pairedAliases = String(qboSku ?? "").trim().toUpperCase()
    .match(/^([A-Z0-9-]+)\s+\(([A-Z0-9-]+)\)$/);
  if (pairedAliases) {
    const primary = productIdByAlias.get(pairedAliases[1]!);
    const alternate = productIdByAlias.get(pairedAliases[2]!);
    if (primary && primary === alternate) return primary;
  }
  return itemIdentityChanged ? null : existingProductId ?? null;
}

export function isNonInventoryQuickbooksLine(line: { qbo_sku?: string | null; source_description?: string | null }) {
  const sku = String(line.qbo_sku ?? "").trim().toLowerCase();
  const description = String(line.source_description ?? "").trim().toLowerCase();
  return isAlwaysNonInventoryQuickbooksLine(line)
    || sku === "inspection"
    || /\bservice\b|\binstall(?:ation)?\b/.test(`${sku} ${description}`);
}

/** Ignore marketing benefits when classifying descriptions, never the actual item/SKU name. */
export function withoutFreeShippingBenefits(description: string) {
  return description.replace(/\bfree\s+(?:shipping|freight|delivery)\b/gi, "");
}

/** A model SKU identifies the product; promotional description words do not identify a charge. */
export function quickbooksInventoryClassificationText(sku: string | null | undefined, description: string) {
  const model = qboSkuCandidates(sku).at(-1) ?? "";
  const isModelSku = /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(model) && /[A-Z]/.test(model) && /[0-9]/.test(model);
  // Keep the item name in all cases: Discount-1, Shipping-1, etc. remain charges.
  return `${sku ?? ""} ${isModelSku ? "" : withoutFreeShippingBenefits(description)}`;
}

/** Exact QBO service-fee identity, including deleted/duplicate item-name variants. */
export function isDispatchServiceQuickbooksItem(sku: string | null | undefined) {
  return qboSkuCandidates(sku).at(-1) === "DISPATCH";
}

/** These rows cannot represent warehouse demand even when a stale mapping exists. */
export function isAlwaysNonInventoryQuickbooksLine(line: { qbo_sku?: string | null; source_description?: string | null }) {
  const sku = String(line.qbo_sku ?? "").trim().toLowerCase();
  // Product descriptions advertise free shipping/freight/delivery. That
  // benefit does not turn a physical lift into an accounting-only charge.
  // Keep the actual item name intact so Shipping/Delivery charge SKUs still
  // stay non-inventory, even if their descriptions also say "free".
  const description = withoutFreeShippingBenefits(String(line.source_description ?? "").trim().toLowerCase());
  return isMiscNonInventoryItem(line.qbo_sku, line.source_description)
    // Dispatch is QBO's service-fee item. Its description can name travel
    // costs instead of saying "service", so classify the exact item identity.
    || isDispatchServiceQuickbooksItem(line.qbo_sku)
    || sku === "note"
    || sku.startsWith("note:")
    // Accounting corrections must never become physical customer demand.
    || /discount|shipping|freight|delivery|sales tax|tax adjustment|synchrony\s+balance\s+adjustment|balance\s+adjustment.*refund|refund\s+error/.test(quickbooksInventoryClassificationText(sku, description));
}

export function planQuickbooksOrderRefresh(
  invoiceLines: RefreshInvoiceLine[],
  orderLines: RefreshOrderLine[],
  productIdByAlias: Map<string, string>,
): RefreshPlan {
  // A durable cancellation wins over a shadow representation of the same exact QBO line.
  const existingByInvoiceLine = new Map([...orderLines].sort((a, b) => Number(Boolean(a.line_cancelled_at)) - Number(Boolean(b.line_cancelled_at))).map((line) => [line.qbo_invoice_line_id ?? "", line]));
  const plan: RefreshPlan = { updates: [], inserts: [], skippedShipped: [], skippedUnmapped: [], removals: [], productIds: [] };
  const productIds = new Set<string>();
  const attachedLegacyLineIds = new Set<string>();

  for (const invoiceLine of invoiceLines) {
    const rawOrderedQty = Number(invoiceLine.ordered_qty ?? Number.NaN);
    if (Number.isFinite(rawOrderedQty) && rawOrderedQty <= 0) continue;
    const productId = resolveKnownQboProductId(invoiceLine.qbo_sku, productIdByAlias, invoiceLine.product_id);
    // QuickBooks occasionally carries a physical catalog item as a
    // DescriptionOnly/service-style row. An exact approved product link is
    // stronger evidence than that presentation metadata: retaining it keeps
    // the customer's obligation and queue position intact. An unlinked note,
    // freight, discount, or service row remains non-inventory.
    if (isAlwaysNonInventoryQuickbooksLine(invoiceLine) || (isNonInventoryQuickbooksLine(invoiceLine) && !productId)) continue;
    const orderedQty = rawOrderedQty > 0 ? rawOrderedQty : 1;
    const existing = existingByInvoiceLine.get(invoiceLine.id);

    if (existing) {
      if (existing.line_cancelled_at) continue;
      // Shipped history is authoritative and must never be rewritten by a refresh.
      if (Number(existing.fulfilled_qty ?? 0) > 0) {
        plan.skippedShipped.push(existing.id);
        continue;
      }
      const resolvedProductId = productId ?? existing.product_id ?? null;
      // A missing mapping on a refreshed QBO row is not evidence that the
      // customer stopped buying the item. Preserve an existing product link
      // (and therefore its Customer List obligation) until the QBO line is
      // actually removed from the invoice or a user deliberately remaps it.
      if (!productId && !existing.product_id) {
        plan.skippedUnmapped.push(invoiceLine.id);
        continue;
      }
      plan.updates.push({
        lineId: existing.id,
        ordered_qty: orderedQty,
        approved_qty: orderedQty,
        approval_status: "APPROVED",
        product_id: resolvedProductId,
      });
      if (existing.product_id) productIds.add(existing.product_id);
      if (resolvedProductId) productIds.add(resolvedProductId);
      continue;
    }

    // Historical imports predate QBO line identifiers. When QBO later sends a
    // deleted-item suffix (for example MRSL-6-1 (deleted)), reuse exactly one
    // matching legacy line rather than creating a pending QBO duplicate beside
    // its recorded shipment. This is deliberately SKU-exact and one-to-one;
    // ambiguous historical lines still require a human mapping decision.
    const invoiceSkuCandidates = new Set(qboSkuCandidates(invoiceLine.qbo_sku));
    const matchingLegacyLines = orderLines.filter((line) => (
      !line.qbo_invoice_line_id
      && !attachedLegacyLineIds.has(line.id)
      && Boolean(line.product_id)
      && qboSkuCandidates(line.legacy_item_code).some((candidate) => invoiceSkuCandidates.has(candidate))
    ));
    if (matchingLegacyLines.length === 1) {
      const legacyLine = matchingLegacyLines[0]!;
      if (legacyLine.line_cancelled_at) continue;
      const legacyProductId = legacyLine.product_id ?? null;
      const resolvedProductId = productId ?? legacyProductId;
      if (resolvedProductId) {
        plan.updates.push({
          lineId: legacyLine.id,
          qboInvoiceLineId: invoiceLine.id,
          ordered_qty: orderedQty,
          approved_qty: orderedQty,
          approval_status: "APPROVED",
          product_id: resolvedProductId,
        });
        attachedLegacyLineIds.add(legacyLine.id);
        productIds.add(resolvedProductId);
        continue;
      }
    }

    if (!productId) {
      plan.skippedUnmapped.push(invoiceLine.id);
      continue;
    }

    plan.inserts.push({
      qboInvoiceLineId: invoiceLine.id,
      productId,
      orderedQty,
      qboSku: invoiceLine.qbo_sku ?? null,
      qboLineId: invoiceLine.qbo_line_id ?? null,
    });
    productIds.add(productId);
  }

  const currentInvoiceLineIds = new Set(invoiceLines.map((line) => line.id));
  for (const orderLine of orderLines) {
    if (orderLine.line_cancelled_at) continue;
    if (!orderLine.qbo_invoice_line_id || currentInvoiceLineIds.has(orderLine.qbo_invoice_line_id)) continue;
    if (Number(orderLine.fulfilled_qty ?? 0) > 0) {
      plan.skippedShipped.push(orderLine.id);
      continue;
    }
    plan.removals.push({ lineId: orderLine.id, productId: orderLine.product_id ?? null });
    if (orderLine.product_id) productIds.add(orderLine.product_id);
  }

  plan.productIds = Array.from(productIds);
  return plan;
}
