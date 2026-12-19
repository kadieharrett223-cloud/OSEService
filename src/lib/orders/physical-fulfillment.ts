import { canonicalSkuKey } from "@/lib/products/canonical-sku";
import { isMiscNonInventoryItem } from "./misc-non-inventory";
import { qboSkuCandidates, withoutFreeShippingBenefits, quickbooksInventoryClassificationText, isDispatchServiceQuickbooksItem } from "./quickbooks-refresh";

const NON_INVENTORY_TEXT = /discount|shipping|freight|delivery|sales tax|tax adjustment|synchrony\s+balance\s+adjustment|balance\s+adjustment.*refund|refund\s+error|\bnote\b|\bservice\b|\binstall(?:ation)?\b/i;
const EXCLUDED_PHYSICAL_STATES = new Set(["CANCELLED", "REMOVED", "DENIED"]);

export type PhysicalFulfillmentLine = {
  id?: string | null;
  product_id?: string | null;
  qbo_invoice_line_id?: string | null;
  qbo_invoice_lines?: { qbo_line_id?: string | null; qbo_sku?: string | null } | null;
  approval_status?: string | null;
  warehouse_status?: string | null;
  fulfillment_status?: string | null;
  fulfillment_source?: string | null;
  priority?: string | null;
  queue_position_start?: number | null;
  queue_position_override?: number | null;
  queue_position_count?: number | null;
  approved_at?: string | null;
  created_at?: string | null;
  ordered_qty?: number | null;
  approved_qty?: number | null;
  fulfilled_qty?: number | null;
  cancelled_qty?: number | null;
  line_cancelled_at?: string | null;
  line_cancellation_event_id?: string | null;
  legacy_item_code?: string | null;
  legacy_matched_item_code?: string | null;
  products?: { sku?: string | null; canonical_name?: string | null } | null;
};

export type PhysicalFulfillmentTotals = {
  ordered: number;
  fulfilled: number;
  remaining: number;
  lineCount: number;
};

export type CanonicalPhysicalLineItem = {
  key: string;
  sku: string | null;
  quantity: number;
  fulfilled: number;
  cancelled?: number;
  remaining: number;
  line: PhysicalFulfillmentLine | null;
};

export type CanonicalPhysicalOrderSummary = PhysicalFulfillmentTotals & {
  items: CanonicalPhysicalLineItem[];
  isPartiallyFulfilled: boolean;
  isComplete: boolean;
};

const upper = (value: unknown) => String(value ?? "").trim().toUpperCase();

/** Only a deliberate line cancellation closes a live invoice obligation. Old mapping repairs also used CANCELLED. */
export function isDeliberatelyCancelledLine(line: PhysicalFulfillmentLine | null | undefined) {
  return Boolean(line?.line_cancelled_at);
}

export function isNonInventoryPhysicalLine(line: PhysicalFulfillmentLine) {
  const text = [
    line.legacy_item_code,
    line.products?.sku,
    withoutFreeShippingBenefits(line.products?.canonical_name ?? ""),
  ].filter(Boolean).join(" ");
  return [line.legacy_item_code, line.products?.sku, line.qbo_invoice_lines?.qbo_sku].some(isDispatchServiceQuickbooksItem)
    || isMiscNonInventoryItem(text, line.qbo_invoice_lines?.qbo_sku) || NON_INVENTORY_TEXT.test(text);
}

export function physicalLineOrderedQty(line: PhysicalFulfillmentLine) {
  return Math.max(Number(line.approved_qty ?? 0), Number(line.ordered_qty ?? 0));
}

export function isPhysicalFulfillmentLine(
  line: PhysicalFulfillmentLine,
  options: { manualMappingSkus?: Set<string> } = {},
) {
  // Mapping-review rows are advisory. Once a line has a real product_id, a stale review record
  // must never hide that line from fulfillment or from the Customer List.
  void options;
  return Boolean(line.product_id)
    && !isNonInventoryPhysicalLine(line)
    && !EXCLUDED_PHYSICAL_STATES.has(upper(line.fulfillment_status));
}

export function isRemainingPhysicalFulfillmentLine(
  line: PhysicalFulfillmentLine,
  options: { manualMappingSkus?: Set<string> } = {},
) {
  return isPhysicalFulfillmentLine(line, options)
    && physicalLineOrderedQty(line) > Math.max(0, Number(line.fulfilled_qty ?? 0));
}

export function getPhysicalFulfillmentLines(
  lines: PhysicalFulfillmentLine[] | null | undefined,
  options: { manualMappingSkus?: Set<string> } = {},
) {
  return (lines ?? []).filter((line) => isPhysicalFulfillmentLine(line, options));
}

export function getPhysicalFulfillmentTotals(
  lines: PhysicalFulfillmentLine[] | null | undefined,
  options: { manualMappingSkus?: Set<string> } = {},
): PhysicalFulfillmentTotals {
  const physicalLines = (lines ?? []).filter(line => isPhysicalFulfillmentLine(line, options)
    || (isDeliberatelyCancelledLine(line) && !isNonInventoryPhysicalLine(line)));
  const ordered = physicalLines.reduce((sum, line) => sum + physicalLineOrderedQty(line), 0);
  const fulfilled = physicalLines.reduce((sum, line) => {
    const basis = physicalLineOrderedQty(line);
    return sum + Math.min(basis, Math.max(0, Number(line.fulfilled_qty ?? 0)));
  }, 0);
  const cancelled = physicalLines.reduce((sum, line) => sum + (isDeliberatelyCancelledLine(line)
    ? Math.max(0, physicalLineOrderedQty(line) - Number(line.fulfilled_qty ?? 0)) : 0), 0);

  return {
    ordered,
    fulfilled,
    remaining: Math.max(0, ordered - fulfilled - cancelled),
    lineCount: physicalLines.length,
  };
}

function parseInvoicePhysicalItems(
  rawPayload: unknown,
  linkedQboLineIds: Set<string>,
  mappedPhysicalLines: PhysicalFulfillmentLine[],
) {
  const lines = Array.isArray((rawPayload as { Line?: unknown[] } | null | undefined)?.Line)
    ? (rawPayload as { Line: unknown[] }).Line
    : [];

  return lines.map((line, index) => {
    if (!line || typeof line !== "object") return null;
    const item = line as { Id?: unknown; DetailType?: unknown; Description?: unknown; Qty?: unknown; SalesItemLineDetail?: { Qty?: unknown; ItemRef?: { name?: unknown } } };
    const sku = typeof item.SalesItemLineDetail?.ItemRef?.name === "string" ? item.SalesItemLineDetail.ItemRef.name.trim() : null;
    const description = typeof item.Description === "string" ? item.Description.trim() : "";
    const detailType = typeof item.DetailType === "string" ? item.DetailType : "";
    if (!sku && !description && detailType !== "SalesItemLineDetail") return null;
    const text = quickbooksInventoryClassificationText(sku, description);
    const isCommercialNonInventory = isMiscNonInventoryItem(sku, description)
      || isDispatchServiceQuickbooksItem(sku)
      || description.startsWith("--")
      || /discount|shipping|freight|delivery|sales tax|tax adjustment|synchrony\s+balance\s+adjustment|balance\s+adjustment.*refund|refund\s+error|\bservice\b|\binstall(?:ation)?\b|\bfinance fee\b|\bfinancing fee\b/i.test(text);
    // A discount, freight, tax, or service row must never become a physical
    // obligation just because QBO represents it as a SalesItemLineDetail or a
    // stale mapping happens to link it to a product. "Note" is intentionally
    // handled below: QBO occasionally uses that placeholder for a real mapped
    // component such as a motor.
    if (isCommercialNonInventory) return null;
    const isNonInventory = detailType !== "SalesItemLineDetail"
      || String(sku ?? "").trim().toLowerCase() === "note"
      || String(sku ?? "").trim().toLowerCase().startsWith("note:");
    const detailQtyRaw = item.SalesItemLineDetail?.Qty;
    const topLevelQtyRaw = item.Qty;
    const hasExplicitQty = detailQtyRaw !== undefined || topLevelQtyRaw !== undefined;
    const qty = Number(detailQtyRaw ?? topLevelQtyRaw ?? Number.NaN);
    // QBO sometimes records a real component as a non-sales-detail row. It is
    // physical only when this invoice already has an explicit mapped line for
    // that exact SKU (or a QBO-line link). This preserves a real obligation
    // without ever turning free-text notes into inventory demand.
    const qboLineKey = String(item.Id ?? `${sku ?? "invoice-line"}-${index}`);
    const hasMappedPhysicalMatch = Boolean(sku) && mappedPhysicalLines.some((candidate) =>
      matchesPhysicalLineToInvoiceSku(candidate, sku),
    );
    if (isNonInventory && !linkedQboLineIds.has(qboLineKey) && !hasMappedPhysicalMatch) return null;
    if (hasExplicitQty && Number.isFinite(qty) && qty <= 0) return null;
    return {
      key: String(item.Id ?? `${sku ?? "invoice-line"}-${index}`),
      sku,
      quantity: Number.isFinite(qty) && qty > 0 ? qty : 1,
    };
  }).filter((item): item is { key: string; sku: string | null; quantity: number } => Boolean(item && item.quantity > 0));
}

export function matchesPhysicalLineToInvoiceSku(line: PhysicalFulfillmentLine, invoiceSku: string | null, productIdBySku?: Map<string, string>) {
  return physicalLineInvoiceSkuMatchRank(line, invoiceSku, productIdBySku) !== null;
}

function primaryModelKeys(value: string | null | undefined) {
  const model = String(value ?? "").replace(/^\s*(?:model\s*:\s*)?(?:olympic\s+)?/i, "").match(/^[A-Za-z0-9]+(?:[-/][A-Za-z0-9]+)*/)?.[0];
  return model ? qboSkuCandidates(model).map(canonicalSkuKey).filter(Boolean) : [];
}

function physicalLineInvoiceSkuMatchRank(line: PhysicalFulfillmentLine, invoiceSku: string | null, productIdBySku?: Map<string, string>) {
  if (line.product_id && qboSkuCandidates(invoiceSku).some(sku => productIdBySku?.get(sku) === line.product_id)) return 0;
  const invoiceKeys = qboSkuCandidates(invoiceSku).map(canonicalSkuKey).filter(Boolean);
  if (invoiceKeys.length === 0) return null;
  const directLineKeys = [line.legacy_item_code, line.legacy_matched_item_code, line.products?.sku]
    .map(canonicalSkuKey)
    .filter(Boolean);
  if (invoiceKeys.some((invoiceKey) => directLineKeys.includes(invoiceKey))) return 0;
  const descriptiveLineKeys = [line.products?.canonical_name]
    .map(canonicalSkuKey)
    .filter(Boolean)
    .concat(primaryModelKeys(line.products?.canonical_name));
  return invoiceKeys.some((invoiceKey) => descriptiveLineKeys.includes(invoiceKey)) ? 1 : null;
}

/** Matches a meaningful stored operational code explicitly named in a QBO item description. */
export function matchesPhysicalLineToInvoiceDescription(line: PhysicalFulfillmentLine, description: string | null | undefined) {
  const descriptionKeys = primaryModelKeys(description);
  if (!descriptionKeys.length) return false;
  const lineKeys = [line.legacy_item_code, line.products?.sku]
    .map(canonicalSkuKey)
    .filter((key) => key.length >= 4);
  return lineKeys.some((key) => descriptionKeys.includes(key));
}

export function prioritizePhysicalFulfillmentLine(left: PhysicalFulfillmentLine, right: PhysicalFulfillmentLine) {
  const leftCompleted = upper(left.fulfillment_status) === "FULFILLED" ? 1 : 0;
  const rightCompleted = upper(right.fulfillment_status) === "FULFILLED" ? 1 : 0;
  if (leftCompleted !== rightCompleted) return leftCompleted > rightCompleted ? -1 : 1;

  const leftFulfilled = Math.max(0, Number(left.fulfilled_qty ?? 0));
  const rightFulfilled = Math.max(0, Number(right.fulfilled_qty ?? 0));
  if (leftFulfilled !== rightFulfilled) return leftFulfilled > rightFulfilled ? -1 : 1;

  const leftMapped = Boolean(left.product_id) ? 1 : 0;
  const rightMapped = Boolean(right.product_id) ? 1 : 0;
  if (leftMapped !== rightMapped) return leftMapped > rightMapped ? -1 : 1;

  const leftApproved = Math.max(0, Number(left.approved_qty ?? 0));
  const rightApproved = Math.max(0, Number(right.approved_qty ?? 0));
  if (leftApproved !== rightApproved) return leftApproved > rightApproved ? -1 : 1;

  return (left.id ?? "").localeCompare(right.id ?? "") < 0 ? -1 : 1;
}

/** Display the same exact obligation/evidence that drives the order totals, not a SKU-first sibling. */
export function canonicalInvoiceDisplayLineIds(rawPayload: unknown, lines: PhysicalFulfillmentLine[], productIdBySku?: Map<string, string>) {
  return new Map(getCanonicalPhysicalOrderSummary({ rawPayload, lines, productIdBySku }).items
    .filter((item) => Boolean(item.line?.id))
    .map((item) => [item.key, item.line!.id!]));
}

export function getCanonicalPhysicalOrderSummary({
  rawPayload,
  lines,
  manualMappingSkus,
  productIdBySku,
}: {
  rawPayload?: unknown;
  lines: PhysicalFulfillmentLine[] | null | undefined;
  manualMappingSkus?: Set<string>;
  productIdBySku?: Map<string, string>;
}): CanonicalPhysicalOrderSummary {
  const sourceLines = lines ?? [];
  const linkedQboLineIds = new Set(sourceLines
    .filter((line) => isPhysicalFulfillmentLine(line, { manualMappingSkus }) || isDeliberatelyCancelledLine(line))
    .map((line) => String(line.qbo_invoice_lines?.qbo_line_id ?? "").trim())
    .filter(Boolean));
  const invoiceItems = parseInvoicePhysicalItems(rawPayload, linkedQboLineIds, sourceLines.filter((line) =>
    isPhysicalFulfillmentLine(line, { manualMappingSkus }) || isDeliberatelyCancelledLine(line),
  ));

  if (invoiceItems.length === 0) {
    const physicalLines = sourceLines.filter(line => isPhysicalFulfillmentLine(line, { manualMappingSkus })
      || (isDeliberatelyCancelledLine(line) && !isNonInventoryPhysicalLine(line)));
    const items = physicalLines.map((line, index) => {
      const quantity = physicalLineOrderedQty(line);
      const fulfilled = Math.min(quantity, Math.max(0, Number(line.fulfilled_qty ?? 0)));
      return {
        key: String(line.id ?? `${line.product_id ?? "line"}-${index}`),
        sku: line.legacy_item_code ?? line.products?.sku ?? null,
        quantity,
        fulfilled,
        cancelled: isDeliberatelyCancelledLine(line) ? Math.max(0, quantity - fulfilled) : 0,
        remaining: isDeliberatelyCancelledLine(line) ? 0 : Math.max(0, quantity - fulfilled),
        line,
      };
    });
    const ordered = items.reduce((sum, item) => sum + item.quantity, 0);
    const fulfilled = items.reduce((sum, item) => sum + item.fulfilled, 0);
    const remaining = items.reduce((sum, item) => sum + item.remaining, 0);
    return { items, ordered, fulfilled, remaining, lineCount: items.length, isPartiallyFulfilled: fulfilled > 0 && remaining > 0, isComplete: ordered > 0 && remaining === 0 };
  }

  const usedLineIds = new Set<string>();
  const cancelledQboLineIds = new Set(sourceLines.filter(isDeliberatelyCancelledLine)
    .map(line => line.qbo_invoice_line_id).filter(Boolean));
  const items = invoiceItems.map((item) => {
    const explicitMatches = sourceLines
      .filter((candidate) => {
        if (isDeliberatelyCancelledLine(candidate)
          && candidate.qbo_invoice_lines?.qbo_line_id === item.key) return true;
        if (!isPhysicalFulfillmentLine(candidate, { manualMappingSkus })) return false;
        if (candidate.id && usedLineIds.has(candidate.id)) return false;
        return String(candidate.qbo_invoice_lines?.qbo_line_id ?? "").trim() === item.key;
      })
      .sort((a, b) => Number(isDeliberatelyCancelledLine(b)) - Number(isDeliberatelyCancelledLine(a)) || prioritizePhysicalFulfillmentLine(a, b));
    const skuMatches = sourceLines
      .filter((candidate) => {
        if (candidate.qbo_invoice_line_id && cancelledQboLineIds.has(candidate.qbo_invoice_line_id)) return false;
        if (!isPhysicalFulfillmentLine(candidate, { manualMappingSkus })) return false;
        if (candidate.id && usedLineIds.has(candidate.id)) return false;
        return matchesPhysicalLineToInvoiceSku(candidate, item.sku, productIdBySku);
      })
      .sort((left, right) => {
        const leftCompleted = upper(left.fulfillment_status) === "FULFILLED" ? 1 : 0;
        const rightCompleted = upper(right.fulfillment_status) === "FULFILLED" ? 1 : 0;
        if (leftCompleted !== rightCompleted) return rightCompleted - leftCompleted;
        const leftRank = physicalLineInvoiceSkuMatchRank(left, item.sku, productIdBySku) ?? Number.MAX_SAFE_INTEGER;
        const rightRank = physicalLineInvoiceSkuMatchRank(right, item.sku, productIdBySku) ?? Number.MAX_SAFE_INTEGER;
        return leftRank - rightRank || prioritizePhysicalFulfillmentLine(left, right);
      });
    // The QBO line relationship establishes the obligation, but it must not discard
    // fulfillment evidence stored on an exact-SKU OLD_ERP sibling. A description
    // match is deliberately insufficient: an accessory description can mention its
    // host lift. Only a rank-0 (stored-code/SKU) match may supersede a pending QBO
    // representation, and only when it carries more proven fulfillment.
    const explicitLine = explicitMatches[0] ?? null;
    const fulfilledExactSkuSibling = skuMatches.find((candidate) =>
      physicalLineInvoiceSkuMatchRank(candidate, item.sku, productIdBySku) === 0
      && Number(candidate.fulfilled_qty ?? 0) > Number(explicitLine?.fulfilled_qty ?? 0),
    ) ?? null;
    // Imported rows can lack any stored SKU, while their exact product identity
    // is already linked to one live QBO obligation on this invoice. Preserve
    // that completion without borrowing it across multiple same-product items.
    const linkedProductItems = explicitLine?.product_id ? new Set(sourceLines
      .filter((candidate) => candidate.product_id === explicitLine.product_id
        && candidate.qbo_invoice_lines?.qbo_line_id
        && invoiceItems.some((invoiceItem) => invoiceItem.key === candidate.qbo_invoice_lines?.qbo_line_id))
      .map((candidate) => candidate.qbo_invoice_lines!.qbo_line_id)) : new Set();
    const fulfilledProductSibling = linkedProductItems.size === 1 ? sourceLines
      .filter((candidate) => candidate.product_id === explicitLine?.product_id
        && !candidate.qbo_invoice_line_id
        && isPhysicalFulfillmentLine(candidate, { manualMappingSkus })
        && (!candidate.id || !usedLineIds.has(candidate.id))
        && Number(candidate.fulfilled_qty ?? 0) > Number(explicitLine?.fulfilled_qty ?? 0))
      .sort(prioritizePhysicalFulfillmentLine)[0] ?? null : null;
    // A legacy shipment representation may share this exact cancellation event
    // without owning the QBO FK (the invoice row has a unique parent/product key).
    // Keep that event's highest proven fulfillment, never a different same-SKU item.
    const cancellationEvidence = explicitLine?.line_cancellation_event_id ? sourceLines
      .filter(candidate => candidate.line_cancellation_event_id === explicitLine.line_cancellation_event_id)
      .sort(prioritizePhysicalFulfillmentLine)[0] ?? explicitLine : explicitLine;
    const line = isDeliberatelyCancelledLine(explicitLine) ? cancellationEvidence : fulfilledExactSkuSibling ?? fulfilledProductSibling ?? explicitLine ?? skuMatches[0] ?? null;
    if (line?.id) usedLineIds.add(line.id);
    const fulfilled = Math.min(item.quantity, Math.max(0, Number(line?.fulfilled_qty ?? 0)));
    return {
      key: item.key,
      sku: item.sku,
      quantity: item.quantity,
      fulfilled,
      cancelled: isDeliberatelyCancelledLine(line) ? Math.max(0, item.quantity - fulfilled) : 0,
      remaining: isDeliberatelyCancelledLine(line) ? 0 : Math.max(0, item.quantity - fulfilled),
      line,
    };
  });
  const ordered = items.reduce((sum, item) => sum + item.quantity, 0);
  const fulfilled = items.reduce((sum, item) => sum + item.fulfilled, 0);
  const remaining = items.reduce((sum, item) => sum + item.remaining, 0);
  return { items, ordered, fulfilled, remaining, lineCount: items.length, isPartiallyFulfilled: fulfilled > 0 && remaining > 0, isComplete: ordered > 0 && remaining === 0 };
}

/** A pending duplicate of a completed obligation must never be offered for shipment again. */
export function remainingCanonicalPhysicalLineIds(summary: CanonicalPhysicalOrderSummary) {
  return new Set(summary.items.filter((item) => item.remaining > 0 && item.line?.id).map((item) => item.line!.id!));
}
