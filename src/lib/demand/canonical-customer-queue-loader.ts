import { projectCanonicalCustomerQueuesByProductKey, type ProjectedCustomerQueueRow } from "./canonical-customer-queue";
import { customerQueueObligationQty, demandLineIdentity, getCanonicalOpenDemandLines, isOpenCustomerQueueLine, netRecordedFulfilledQty, withProvenFulfilledQty } from "./product-demand";
import type { ReviewedObligationResolution } from "./reviewed-obligation-resolutions";
import { getCanonicalPhysicalOrderSummary } from "@/lib/orders/physical-fulfillment";
import { buildSafeQboProductIdByAlias, liveQuickBooksLineQuantities, qboSkuCandidates, resolveKnownQboProductId } from "@/lib/orders/quickbooks-refresh";
import { customerQueueProductKeys } from "./customer-queue-product-keys";
import { getCachedOldErpProductIdentityBySourceRecordId } from "@/lib/products/old-erp-product-identity";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { CANONICAL_CUSTOMER_QUEUE_CACHE_TAG } from "./canonical-customer-queue-cache";
import { unstable_cache } from "next/cache";
import { createQueueReadPool, fetchQueuePages } from "./queue-query-pages";
import { decodeQueueCache, encodeQueueCache } from "./queue-cache-codec";
import { otherFulfillmentQueueIdentities } from "./customer-queue-source";
import { withoutDuplicateInvoiceRepresentations } from "./duplicate-invoice-representations";

export type CanonicalQueueLine = {
  id: string; product_id: string | null; approved_qty: number | null; fulfilled_qty: number | null;
  canonical_obligation_qty?: number | null;
  customer_queue_paused?: boolean | null;
  customer_queue_pause_reason?: string | null;
  approval_status: string | null; fulfillment_status: string | null; queue_position_start: number | null;
  queue_position_count: number | null; queue_position_override?: number | null; queue_position_override_reason?: string | null; queue_position_override_at?: string | null; queue_position_override_by?: string | null; ordered_qty?: number | null; priority?: string | null; warehouse_status?: string | null; fulfillment_source?: string | null; fulfillment_notes?: string | null; legacy_item_code: string | null; qbo_invoice_line_id: string | null;
  source_record_id: string | null; logical_demand_key?: string | null;
  qbo_authoritative_absent?: boolean;
  qbo_invoice_lines?: { qbo_line_id?: string | null; qbo_sku?: string | null } | null;
  shipping_orders?: { id: string; source_invoice_id?: string | null; source_type?: string | null; order_number?: string | null;
    duplicate_of_order_id?: string | null; cancellation_status?: string | null; review_status?: string | null;
    created_at?: string | null; first_payment_at?: string | null; legacy_customer_name?: string | null; fulfillment_method?: "SHIP" | "WILL_CALL" | null;
    qbo_invoices?: { invoice_number?: string | null; invoice_date?: string | null; raw_payload?: { PrivateNote?: string | null; Line?: unknown[] } | null;
      customers?: { company_name?: string | null; full_name?: string | null } | null } | null } | null;
  products?: { sku?: string | null; canonical_name?: string | null } | null;
  inventory_allocations?: Array<{ source_type?: string | null; container_id?: string | null; quantity?: number | null; allocation_status?: string | null; containers?: { container_number?: string | null; lifecycle_status?: string | null; eta_confirmed_date?: string | null; eta_estimated_date?: string | null } | null }>;
};

export type CanonicalCustomerQueueLoaderResult = {
  queue: ProjectedCustomerQueueRow[];
  canonicalLines: CanonicalQueueLine[];
  qboInvoiceLines: CanonicalQboInvoiceLine[];
  manualMappingSkus: string[];
  queueByLineId: Map<string, ProjectedCustomerQueueRow>;
  queueByLogicalDemandKey: Map<string, ProjectedCustomerQueueRow>;
  queueByProductId: Map<string, ProjectedCustomerQueueRow[]>;
};

export type CanonicalQboInvoiceLine = {
  id: string;
  qbo_invoice_id: string;
  qbo_line_id: string | null;
  qbo_sku: string | null;
  product_id: string | null;
  ordered_qty: number | null;
};

type CachedCanonicalCustomerQueue = {
  queue: ProjectedCustomerQueueRow[];
  canonicalLines: CanonicalQueueLine[];
  qboInvoiceLines: CanonicalQboInvoiceLine[];
  manualMappingSkus: string[];
  /**
   * Every active local representation of an obligation points at its one
   * canonical queue row.  A QBO refresh can temporarily leave both the live
   * QBO line and its bridged old-ERP line on an order; the latter must still
   * display the customer's real queue position rather than "Not in active
   * Customer List".
   */
  queueEntryBySourceLineId: Array<[string, ProjectedCustomerQueueRow]>;
  lineProductIdEntries: Array<[string, string]>;
};

const normalizeSku = (value: string | null | undefined) => String(value ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");
const customerName = (line: CanonicalQueueLine) => line.shipping_orders?.qbo_invoices?.customers?.company_name
  ?? line.shipping_orders?.qbo_invoices?.customers?.full_name
  ?? line.shipping_orders?.legacy_customer_name
  ?? "Customer pending";

// UUID batches stay below the request URL limit; the shared pool still caps all reads at four.
async function fetchByIds<T>(ids: string[], fetch: (batch: string[]) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>, batchSize = 180) {
  const batches = Array.from({ length: Math.ceil(ids.length / batchSize) }, (_, index) => ids.slice(index * batchSize, index * batchSize + batchSize));
  return (await Promise.all(batches.map(async (batch) => {
    const { data, error } = await fetch(batch);
    if (error) throw new Error(error.message);
    return data ?? [];
  }))).flat();
}

/** Loads the exact canonical Customer List population used for display. This function is read-only. */
async function loadCanonicalCustomerQueueFromDatabase(): Promise<CachedCanonicalCustomerQueue> {
  const readStarted = performance.now();
  const supabase = getSupabaseAdmin();
  const read = createQueueReadPool(4);
  const fetchAll = <T,>(fetch: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string; code?: string } | null }>, pageSize = 1000) =>
    fetchQueuePages((from, to) => read(() => fetch(from, to)), 3, pageSize);
  const fetchIds = <T,>(ids: string[], fetch: (batch: string[]) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>, batchSize = 180) =>
    fetchByIds(ids, (batch) => read(() => fetch(batch)), batchSize);
  const [products, aliases, rawLines, fulfillmentRows, reviewedResolutions, mappingRows, archivedIdentityBySourceRecordId] = await Promise.all([
    fetchAll((from, to) => supabase.from("products").select("id,sku,canonical_name,source_record_id").order("id", { ascending: true }).range(from, to)),
    fetchAll((from, to) => supabase.from("product_aliases").select("product_id,alias").order("id", { ascending: true }).range(from, to)),
    fetchAll((from, to) => supabase.from("shipping_order_lines").select(`id,customer_queue_paused,customer_queue_pause_reason,product_id,ordered_qty,approved_qty,fulfilled_qty,approval_status,fulfillment_status,fulfillment_source,fulfillment_notes,priority,warehouse_status,queue_position_start,queue_position_count,queue_position_override,queue_position_override_reason,queue_position_override_at,queue_position_override_by,legacy_item_code,qbo_invoice_line_id,source_record_id,qbo_invoice_lines(qbo_line_id,qbo_sku),shipping_orders(id,source_invoice_id,source_type,order_number,duplicate_of_order_id,cancellation_status,review_status,created_at,first_payment_at,legacy_customer_name,fulfillment_method,qbo_invoices(invoice_number,invoice_date,customers(company_name,full_name))),products(sku,canonical_name),inventory_allocations(source_type,container_id,quantity,allocation_status,containers(container_number,lifecycle_status,eta_confirmed_date,eta_estimated_date))`).neq("fulfillment_status", "CANCELLED").order("id", { ascending: true }).range(from, to), 500),
    fetchAll((from, to) => supabase.from("fulfillments").select("shipping_order_line_id,fulfilled_qty").order("id", { ascending: true }).range(from, to)),
    fetchAll((from, to) => supabase.from("reviewed_obligation_resolutions").select("source_record_id,qbo_invoice_line_id,resolution_type,status").eq("status", "ACTIVE").order("id", { ascending: true }).range(from, to)),
    supabase.from("manual_product_mapping_queue").select("source_sku").eq("status", "OPEN"),
    getCachedOldErpProductIdentityBySourceRecordId(),
  ]);

  console.info("[canonical-queue-read]", { stage: "lines-and-catalog", ms: Math.round(performance.now() - readStarted) });
  const productRows = products as unknown as Array<{ id: string; sku: string | null; canonical_name: string | null; source_record_id: string | null }>;
  const productIdByAlias = buildSafeQboProductIdByAlias(productRows,
    (aliases as Array<{ product_id: string | null; alias: string | null }>).filter(
      (alias): alias is { product_id: string; alias: string | null } => Boolean(alias.product_id),
    ));
  const manualMappingSkus = new Set(((mappingRows.data ?? []) as unknown as Array<{ source_sku: string | null }>).map((row) => normalizeSku(row.source_sku)));

  const fulfillmentEventsByLineId = new Map<string, Array<{ fulfilled_qty: number | null }>>();
  for (const fulfillment of fulfillmentRows as Array<{ shipping_order_line_id: string; fulfilled_qty: number | null }>) {
    fulfillmentEventsByLineId.set(fulfillment.shipping_order_line_id, [...(fulfillmentEventsByLineId.get(fulfillment.shipping_order_line_id) ?? []), fulfillment]);
  }
  const fulfilledByLineId = new Map([...fulfillmentEventsByLineId].map(([lineId, events]) => [lineId, netRecordedFulfilledQty(events)]));
  const queueLines = (rawLines as unknown as CanonicalQueueLine[]).map((line) => ({
    ...withProvenFulfilledQty(line, fulfilledByLineId.get(line.id) ?? 0),
    recorded_fulfilled_qty: fulfilledByLineId.get(line.id) ?? null,
  }));
  const sourceInvoiceIds = [...new Set(queueLines.map((line) => line.shipping_orders?.source_invoice_id).filter((value): value is string => Boolean(value)))];
  const orderNumbers = [...new Set(queueLines.map((line) => line.shipping_orders?.order_number).filter((value): value is string => Boolean(value)))];
  const [qboInvoices, qboLines, qboParents, sourceOrders] = await Promise.all([
    fetchIds(sourceInvoiceIds, (ids) => supabase.from("qbo_invoices").select("id,raw_payload").in("id", ids)),
    // A one-to-many line query keeps its smaller batch to avoid the API row cap.
    fetchIds(sourceInvoiceIds, (ids) => supabase.from("qbo_invoice_lines").select("id,qbo_invoice_id,qbo_line_id,qbo_sku,product_id,ordered_qty").in("qbo_invoice_id", ids), 100),
    fetchIds(orderNumbers, (numbers) => supabase.from("shipping_orders").select("id,order_number,source_invoice_id,duplicate_of_order_id,cancellation_status,qbo_invoices(raw_payload,customers(company_name,full_name)),customers(company_name,full_name)").in("order_number", numbers).eq("source_type", "QBO_INVOICE")),
    fetchIds(sourceInvoiceIds, (ids) => supabase.from("shipping_orders").select("source_invoice_id,review_status,duplicate_of_order_id,cancellation_status").in("source_invoice_id", ids)),
  ]);
  console.info("[canonical-queue-read]", { stage: "invoice-evidence", ms: Math.round(performance.now() - readStarted) });
  const payloadByInvoiceId = new Map((qboInvoices as Array<{ id: string; raw_payload: { PrivateNote?: string | null; Line?: unknown[] } | null }>).map((invoice) => [invoice.id, invoice.raw_payload]));
  const allQboLines = qboLines as CanonicalQboInvoiceLine[];
  const qboLineById = new Map(allQboLines.map((line) => [line.id, line]));
  const liveQboLineQtyByInvoiceId = new Map(
    (qboInvoices as Array<{ id: string; raw_payload: { Line?: unknown[] } | null }>)
      .map((invoice) => [invoice.id, liveQuickBooksLineQuantities(invoice.raw_payload)]),
  );
  // When QBO supplies line identities in its current invoice payload, those
  // identities are authoritative.  Fall back to the snapshot quantity only
  // for old payloads that genuinely do not expose line IDs.
  const qboSourceQty = (line: CanonicalQboInvoiceLine) => {
    const liveQuantities = liveQboLineQtyByInvoiceId.get(line.qbo_invoice_id);
    if (liveQuantities && liveQuantities.size > 0) {
      return liveQuantities.get(String(line.qbo_line_id ?? "")) ?? 0;
    }
    return Math.max(0, Number(line.ordered_qty ?? 0));
  };
  const activeQboParentsByNumber = new Map<string, Array<{ source_invoice_id: string | null; customers?: { company_name?: string | null; full_name?: string | null } | null; qbo_invoices?: { customers?: { company_name?: string | null; full_name?: string | null } | null } | null }>>();
  for (const parent of qboParents as unknown as Array<{ order_number: string | null; source_invoice_id: string | null; duplicate_of_order_id?: string | null; cancellation_status?: string | null; customers?: { company_name?: string | null; full_name?: string | null } | null; qbo_invoices?: { raw_payload?: { PrivateNote?: string | null } | null; customers?: { company_name?: string | null; full_name?: string | null } | null } | null }>) {
    if (parent.duplicate_of_order_id || String(parent.cancellation_status ?? "").toUpperCase() === "CANCELLED" || String(parent.qbo_invoices?.raw_payload?.PrivateNote ?? "").toUpperCase() === "VOIDED") continue;
    activeQboParentsByNumber.set(String(parent.order_number), [...(activeQboParentsByNumber.get(String(parent.order_number)) ?? []), parent]);
  }
  // Read each invoice payload once by its unique ID instead of repeating its
  // full JSON in every joined line/page. Restore the identical parent shape
  // before any identity, void, quantity or customer-priority calculation.
  const bridged = queueLines.map((sourceLine) => {
    const sourceParent = sourceLine.shipping_orders;
    const line = sourceParent?.qbo_invoices ? {
      ...sourceLine,
      shipping_orders: { ...sourceParent, qbo_invoices: {
        ...sourceParent.qbo_invoices,
        raw_payload: payloadByInvoiceId.get(sourceParent.source_invoice_id ?? "") ?? sourceParent.qbo_invoices.raw_payload,
      } },
    } : sourceLine;
    const sourceInvoiceId = line.shipping_orders?.source_invoice_id;
    const parent = line.shipping_orders;
    const parentFields = { parent_duplicate_of_order_id: parent?.duplicate_of_order_id ?? null, parent_cancellation_status: parent?.cancellation_status ?? null, parent_review_status: parent?.review_status ?? null, parent_qbo_voided: String(payloadByInvoiceId.get(sourceInvoiceId ?? "")?.PrivateNote ?? "").toUpperCase() === "VOIDED", parent_source_invoice_id: sourceInvoiceId ?? null, parent_source_type: parent?.source_type ?? null };
    const linkedQboLine = line.qbo_invoice_line_id ? qboLineById.get(line.qbo_invoice_line_id) : null;
    const linkedSourceQty = linkedQboLine ? qboSourceQty(linkedQboLine) : 0;
    if (line.qbo_invoice_line_id && linkedSourceQty > 0) {
      return { ...line, ...parentFields, ...(Number(line.approved_qty ?? 0) > 0 ? { canonical_obligation_qty: linkedSourceQty } : {}) };
    }
    if (!line.product_id) return { ...line, ...parentFields };
    const qboParents = activeQboParentsByNumber.get(String(parent?.order_number ?? "")) ?? [];
    const qboParent = qboParents.find((candidate) => normalizeSku(candidate.customers?.company_name ?? candidate.customers?.full_name) === normalizeSku(customerName(line)));
    const bridgeInvoiceId = qboParent?.source_invoice_id ?? sourceInvoiceId;
    // A QBO edit can retire the original line-id and create a replacement
    // line.  A stale foreign key must not hide genuine open demand from the
    // Customer List. Bridge only to one *live*, positive-quantity invoice
    // line for the same product/alias; multiple matches remain unqueued for
    // review rather than guessing or changing any operational data.
    const candidates = allQboLines.filter((candidate) => (
      candidate.qbo_invoice_id === bridgeInvoiceId
      && qboSourceQty(candidate) > 0
      && (candidate.product_id === line.product_id
        || (!candidate.product_id && resolveKnownQboProductId(candidate.qbo_sku, productIdByAlias) === line.product_id)
        || qboSkuCandidates(candidate.qbo_sku).map(normalizeSku).some((key) => qboSkuCandidates(line.legacy_item_code).map(normalizeSku).includes(key)))
    ));
    const sourceQty = candidates.length === 1 ? qboSourceQty(candidates[0]!) : 0;
    // An OLD_ERP line can be linked to a QBO invoice by source ID while
    // retaining an item that was removed or never belonged to that invoice.
    // If the current QBO payload supplies live line identities and none is a
    // one-to-one product/SKU match, QBO is authoritative: do not let the
    // historical orphan create a Customer List obligation. This is a
    // read-model exclusion only; no stock, allocation, fulfillment, or order
    // record is changed.
    const currentQboPayloadHasLineIds = (liveQboLineQtyByInvoiceId.get(bridgeInvoiceId ?? "")?.size ?? 0) > 0;
    const legacyLineAbsentFromCurrentQbo = (parent?.source_type !== "QBO_INVOICE" || Boolean(line.source_record_id))
      && !line.qbo_invoice_line_id
      && currentQboPayloadHasLineIds
      && candidates.length === 0;
    return candidates.length === 1
      ? { ...line, ...parentFields, logical_demand_key: candidates[0].id, ...(Number(line.approved_qty ?? 0) > 0 && sourceQty > 0 ? { canonical_obligation_qty: sourceQty } : {}) }
      : { ...line, ...parentFields, ...(legacyLineAbsentFromCurrentQbo ? { qbo_authoritative_absent: true } : {}) };
  });

  const completedInvoiceIds = new Set<string>();
  for (const order of sourceOrders as unknown as Array<{ source_invoice_id: string | null; review_status: string | null; duplicate_of_order_id?: string | null; cancellation_status?: string | null }>) {
    // A retired duplicate is not proof that the underlying QBO invoice was completed. Only the
    // canonical parent may suppress that invoice's remaining demand from the customer queue.
    if (order.source_invoice_id
      && !order.duplicate_of_order_id
      && (String(order.cancellation_status ?? "").toUpperCase() === "CANCELLED"
        || ["ARCHIVED", "FULFILLED", "SHIPPED"].includes(String(order.review_status ?? "").toUpperCase()))) {
      completedInvoiceIds.add(order.source_invoice_id);
    }
  }
  const completedLineIds = new Set<string>();
  const byOrderId = new Map<string, typeof bridged>();
  const byInvoiceId = new Map<string, typeof bridged>();
  for (const line of bridged) { if (line.shipping_orders?.id) byOrderId.set(line.shipping_orders.id, [...(byOrderId.get(line.shipping_orders.id) ?? []), line]); if (line.parent_source_invoice_id) byInvoiceId.set(line.parent_source_invoice_id, [...(byInvoiceId.get(line.parent_source_invoice_id) ?? []), line]); }
  for (const lines of byOrderId.values()) {
    const summary = getCanonicalPhysicalOrderSummary({ rawPayload: payloadByInvoiceId.get(lines[0]?.parent_source_invoice_id ?? ""), lines });
    if (summary.isComplete) for (const item of summary.items) if (item.line?.qbo_invoice_line_id) completedLineIds.add(item.line.qbo_invoice_line_id);
  }
  for (const [invoiceId, lines] of byInvoiceId) {
    const summary = getCanonicalPhysicalOrderSummary({ rawPayload: payloadByInvoiceId.get(invoiceId), lines });
    if (summary.isComplete) completedInvoiceIds.add(invoiceId);
  }
  // Canonical demand applies completion evidence before it rescues a mapped
  // operational line. A completed QBO invoice may have an OLD_ERP bridge
  // with stale fulfilled_qty, but it is not a live customer obligation.
  const bridgedWithQueueObligation = bridged.map((line) => isOpenCustomerQueueLine(line)
    ? { ...line, canonical_obligation_qty: customerQueueObligationQty(line) }
    : line);
  const resolvedCanonicalLines = getCanonicalOpenDemandLines(bridgedWithQueueObligation, completedLineIds, completedInvoiceIds, reviewedResolutions as ReviewedObligationResolution[]);
  const canonicalLines = resolvedCanonicalLines;
  // Other fulfillment is outside the active Customer List. Preserve canonicalLines verbatim:
  // inventory totals, shipment evidence and saved allocations must not change.
  const otherSourceIdentities = otherFulfillmentQueueIdentities(canonicalLines);
  // Number the same operational products that inventory displays. Recycled
  // legacy IDs can have an archived SKU that disagrees with the currently
  // accepted item code. Using that archive alone mixed two product queues
  // together, while separately numbering variants later merged by inventory.
  // This changes only position/grouping metadata, never stock ownership.
  const productQueueKeyById = customerQueueProductKeys(productRows, aliases as Array<{ product_id: string | null; alias: string | null }>, archivedIdentityBySourceRecordId, canonicalLines);
  const queueRows: Array<ReturnType<typeof toCustomerQueueRow>> = [];
  const lineProductIdByLineId = new Map<string, string>();
  function toCustomerQueueRow(line: typeof canonicalLines[number]) {
    const parent = line.shipping_orders;
    const approvedQty = customerQueueObligationQty(line);
    const fulfilledQty = Math.max(0, Number(line.fulfilled_qty ?? 0));
    const firstPaymentAt = parent?.first_payment_at ?? null;
    const invoiceDate = parent?.qbo_invoices?.invoice_date ?? null;
    const orderCreatedAt = parent?.created_at ?? null;
    const priorityDate = firstPaymentAt ?? invoiceDate ?? orderCreatedAt;
    const priorityDateSource: "FIRST_PAYMENT" | "INVOICE_DATE" | "ORDER_CREATED" | "INVOICE_NUMBER" = firstPaymentAt
      ? "FIRST_PAYMENT"
      : invoiceDate
        ? "INVOICE_DATE"
        : orderCreatedAt
          ? "ORDER_CREATED"
          : "INVOICE_NUMBER";
    const hasAuditedManualPosition = Boolean(
      line.queue_position_override_reason
      || line.queue_position_override_at
      || line.queue_position_override_by,
    );
    return { invoice: parent?.qbo_invoices?.invoice_number ?? parent?.order_number ?? "—", orderId: parent?.id ?? "", sourceInvoiceId: parent?.source_invoice_id ?? null, lineId: line.id, logicalDemandKey: demandLineIdentity(line), openQty: Math.max(0, approvedQty - fulfilledQty), warehouseQty: 0, waitingQty: Math.max(0, approvedQty - fulfilledQty), inWarehouse: false, willCall: false, qty: approvedQty, approvedQty, shippedQty: fulfilledQty, invoiceOrderedQty: null, provenInvoiceShippedQty: 0, invoiceFullyShipped: false, firstPaymentAt, invoiceDate, priorityDate, priorityDateSource, orderCreatedAt, storedPosition: line.queue_position_start, manualPosition: hasAuditedManualPosition ? line.queue_position_override ?? null : null, excludedFromQueue: false };
  }
  const activeQueueLines = withoutDuplicateInvoiceRepresentations(canonicalLines.filter(line =>
    !otherSourceIdentities.has(demandLineIdentity(line)) && line.product_id && isOpenCustomerQueueLine(line)), productQueueKeyById);
  for (const line of activeQueueLines) {
    if (!line.product_id) continue;
    queueRows.push(toCustomerQueueRow(line));
    lineProductIdByLineId.set(line.id, line.product_id);
  }
  const projected = projectCanonicalCustomerQueuesByProductKey(queueRows, (row) => (
    productQueueKeyById.get(lineProductIdByLineId.get(row.lineId) ?? "") || lineProductIdByLineId.get(row.lineId) || row.lineId
  ));
  const projectedByLogicalDemandKey = new Map(projected.map((row) => [row.logicalDemandKey, row]));
  const queueEntryBySourceLineId = new Map<string, ProjectedCustomerQueueRow>(projected.map((row) => [row.lineId, row]));

  // The visible Customer List intentionally merges multiple lines from one invoice for the
  // same physical product into one customer demand row.  Keep every constituent line pointed
  // at that row as well.  Without this alias, only the first source line receives a position
  // and equally real companion lines misleadingly display as unassigned.  This is display and
  // position identity only: it does not add demand, allocate stock, or write any record.
  const projectedByInvoiceProductKey = new Map<string, ProjectedCustomerQueueRow>();
  for (const row of projected) {
    const productId = lineProductIdByLineId.get(row.lineId);
    const productKey = productQueueKeyById.get(productId ?? "") ?? productId;
    if (!productKey) continue;
    projectedByInvoiceProductKey.set(`${row.sourceInvoiceId ?? `ORDER:${row.orderId}`}|${productKey}`, row);
  }
  for (const line of canonicalLines) {
    if (otherSourceIdentities.has(demandLineIdentity(line))) continue;
    if (!line.product_id || !isOpenCustomerQueueLine(line)) continue;
    const productKey = productQueueKeyById.get(line.product_id) ?? line.product_id;
    const invoiceKey = line.shipping_orders?.source_invoice_id ?? `ORDER:${line.shipping_orders?.id ?? ""}`;
    const mergedInvoiceRow = projectedByInvoiceProductKey.get(`${invoiceKey}|${productKey}`);
    if (mergedInvoiceRow) queueEntryBySourceLineId.set(line.id, mergedInvoiceRow);
  }

  // The page may render a bridged historical line to preserve the exact QBO
  // invoice description.  Resolve that representation through its logical
  // QBO obligation, too.  This is deliberately an alias only: it does not
  // create demand or alter any physical inventory state.
  for (const line of bridged) {
    if (otherSourceIdentities.has(demandLineIdentity(line))) continue;
    if (!isOpenCustomerQueueLine(line)) continue;
    const canonicalRow = projectedByLogicalDemandKey.get(demandLineIdentity(line));
    if (canonicalRow) queueEntryBySourceLineId.set(line.id, canonicalRow);
  }
  return {
    queue: projected,
    canonicalLines,
    qboInvoiceLines: allQboLines,
    manualMappingSkus: [...manualMappingSkus],
    queueEntryBySourceLineId: [...queueEntryBySourceLineId.entries()],
    lineProductIdEntries: [...lineProductIdByLineId.entries()],
  };
}

// The same canonical projection powers the Inventory screen, order sidebars, and queue
// integrity views. Rebuilding it means reading every operational line and fulfillment event,
// which made ordinary navigation unnecessarily slow. This is deliberately a short-lived,
// read-only cache: it improves repeated page loads without becoming a source of inventory
// truth. Write paths below always ask for a fresh projection before persisting positions.
const getCachedCanonicalCustomerQueue = unstable_cache(
  async () => encodeQueueCache(await loadCanonicalCustomerQueueFromDatabase()),
  // Version this key when the read-model's identity rules change.  Vercel's
  // data cache can survive a deployment, so reusing the old key would keep
  // projecting a stale pre-fix queue for up to five minutes after a safe
  // identity-only correction ships.
  ["canonical-customer-queue-read-model-v20-batched-invoice-payloads"],
  { revalidate: 300, tags: [CANONICAL_CUSTOMER_QUEUE_CACHE_TAG] },
);

/** Loads the exact canonical Customer List population used for display. This function is read-only. */
export async function loadCanonicalCustomerQueue(options?: { fresh?: boolean }): Promise<CanonicalCustomerQueueLoaderResult> {
  const { queue, canonicalLines, qboInvoiceLines, manualMappingSkus, queueEntryBySourceLineId, lineProductIdEntries } = options?.fresh
    ? await loadCanonicalCustomerQueueFromDatabase()
    : await decodeQueueCache<CachedCanonicalCustomerQueue>(await getCachedCanonicalCustomerQueue());
  const lineProductIdByLineId = new Map(lineProductIdEntries);
  const queueByLineId = new Map(queueEntryBySourceLineId);
  const queueByLogicalDemandKey = new Map(queue.map((row) => [row.logicalDemandKey, row]));
  const queueByProductId = new Map<string, ProjectedCustomerQueueRow[]>();
  for (const row of queue) {
    const productId = lineProductIdByLineId.get(row.lineId);
    if (productId) queueByProductId.set(productId, [...(queueByProductId.get(productId) ?? []), row]);
  }
  return { queue, canonicalLines, qboInvoiceLines, manualMappingSkus, queueByLineId, queueByLogicalDemandKey, queueByProductId };
}
