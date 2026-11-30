import { describe, expect, it } from "vitest";
import { getWarehouseDemandDisplay } from "./display-status";
import { customerQueueObligationQty, dedupeDemandLines, excludeCompletedQboOrderSiblings, excludeCompletedQboSiblings, getCanonicalOpenDemandLines, isOpenCustomerQueueLine, isOpenDemandLine, netRecordedFulfilledQty, openQtyOf, totalOpenDemand, withLogicalFulfilledQty, withProvenFulfilledQty } from "./product-demand";

describe("shared active logical demand", () => {
  it("does not resurrect a seventh historical motor after all six current invoice units shipped", () => {
    const line = { id: "historical", product_id: "motor", ordered_qty: 7, approved_qty: 7,
      canonical_obligation_qty: 6, fulfilled_qty: 6, approval_status: "APPROVED", fulfillment_status: "PENDING" };
    expect(customerQueueObligationQty(line)).toBe(6);
    expect(isOpenCustomerQueueLine(line)).toBe(false);
    expect(customerQueueObligationQty({ ...line, ordered_qty: 3, approved_qty: 3, canonical_obligation_qty: 8 })).toBe(8);
    expect(customerQueueObligationQty({ ...line, canonical_obligation_qty: null })).toBe(7);
  });
  it("removes a shipped lift's pending QBO copy using signed OCC event proof, not stale history", () => {
    const current = { id: "qbo-copy", product_id: "lift", qbo_invoice_line_id: "lift-line", parent_source_type: "QBO_INVOICE", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" };
    const history = { id: "shipped-lift", product_id: "legacy-lift", logical_demand_key: "lift-line", approved_qty: 1, fulfilled_qty: 1, recorded_fulfilled_qty: 1, approval_status: "APPROVED", fulfillment_status: "FULFILLED" };
    expect(getCanonicalOpenDemandLines([current, history], new Set(), new Set())).toEqual([]);
    // A reversal is not proof of shipment; don't suppress the real open item.
    expect(getCanonicalOpenDemandLines([current, { ...history, recorded_fulfilled_qty: 0 }], new Set(), new Set())).toMatchObject([{ id: "qbo-copy", fulfilled_qty: 0 }]);
  });
  it("assigns every approved mapped open line using its largest real obligation quantity", () => {
    const line = { id: "open-mapped", product_id: "product-1", ordered_qty: 4, approved_qty: 0, fulfilled_qty: 1, approval_status: "APPROVED", fulfillment_status: "PENDING" };
    expect(customerQueueObligationQty(line)).toBe(4);
    expect(isOpenCustomerQueueLine(line)).toBe(true);
    expect(isOpenCustomerQueueLine({ ...line, product_id: null })).toBe(false);
    expect(isOpenCustomerQueueLine({ ...line, approval_status: "PENDING_REVIEW" })).toBe(false);
  });

  it("never creates customer demand from a legacy item absent from its authoritative QBO invoice", () => {
    const ghost = {
      id: "legacy-ghost-hlcj",
      product_id: "hlcj-6",
      approved_qty: 1,
      fulfilled_qty: 0,
      approval_status: "APPROVED",
      fulfillment_status: "PENDING",
      qbo_authoritative_absent: true,
    };

    expect(isOpenDemandLine(ghost)).toBe(false);
    expect(isOpenCustomerQueueLine(ghost)).toBe(false);
    expect(getCanonicalOpenDemandLines([ghost], new Set(), new Set())).toEqual([]);
  });
  it("dedupes deterministic cross-source representations by QBO logical key", () => {
    const lines = [
      { id: "old", logical_demand_key: "qbo-line-1", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
      { id: "qbo", qbo_invoice_line_id: "qbo-line-1", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
    ];
    expect(dedupeDemandLines(lines)).toHaveLength(1);
    expect(totalOpenDemand(lines)).toBe(1);
  });

  it("keeps an exact mapped product in the queue when an unmapped refresh duplicate exists", () => {
    const lines = [
      {
        id: "mapped-hlcj",
        product_id: "hlcj-6",
        qbo_invoice_line_id: "qbo-hlcj",
        approved_qty: 1,
        fulfilled_qty: 0,
        approval_status: "APPROVED",
        fulfillment_status: "PENDING",
      },
      {
        id: "unmapped-refresh-copy",
        logical_demand_key: "qbo-hlcj",
        approved_qty: 1,
        fulfilled_qty: 0,
        approval_status: "APPROVED",
        fulfillment_status: "PENDING",
      },
    ];

    expect(dedupeDemandLines(lines)).toMatchObject([{ id: "mapped-hlcj", product_id: "hlcj-6" }]);
    expect(getCanonicalOpenDemandLines(lines, new Set(), new Set())).toMatchObject([{ id: "mapped-hlcj", product_id: "hlcj-6" }]);
  });

  it("does not let a stale terminal review hide a mapped line behind an unmapped bridge", () => {
    const lines = [
      { id: "mapped-hlcj", product_id: "hlcj-6", qbo_invoice_line_id: "qbo-hlcj", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
      { id: "unmapped-bridge", logical_demand_key: "qbo-hlcj", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
    ];
    const resolutions = [{ qbo_invoice_line_id: "qbo-hlcj", resolution_type: "HISTORICAL_FULFILLMENT" as const, status: "ACTIVE" as const }];

    expect(getCanonicalOpenDemandLines(lines, new Set(), new Set(), resolutions)).toMatchObject([
      { id: "mapped-hlcj", product_id: "hlcj-6" },
    ]);
  });

  it("keeps every active approved mapped line in the queue despite a stale terminal review", () => {
    const lines = [{
      id: "mapped-hlcj",
      product_id: "hlcj-6",
      qbo_invoice_line_id: "qbo-hlcj",
      approved_qty: 1,
      fulfilled_qty: 0,
      approval_status: "APPROVED",
      fulfillment_status: "PENDING",
    }];
    const resolutions = [{ qbo_invoice_line_id: "qbo-hlcj", resolution_type: "HISTORICAL_FULFILLMENT" as const, status: "ACTIVE" as const }];

    expect(getCanonicalOpenDemandLines(lines, new Set(), new Set(), resolutions)).toMatchObject([
      { id: "mapped-hlcj", product_id: "hlcj-6" },
    ]);
  });

  it("does not inherit In Warehouse from a conflicting duplicate representation", () => {
    const lines = [
      { id: "qbo", logical_demand_key: "qbo-line-1", approved_qty: 1, fulfilled_qty: 0, warehouse_status: "APPROVED", fulfillment_status: "PENDING" },
      { id: "old", logical_demand_key: "qbo-line-1", approved_qty: 1, fulfilled_qty: 0, warehouse_status: "IN_WAREHOUSE", fulfillment_status: "PENDING" },
    ];
    const [canonical] = dedupeDemandLines(lines);

    expect(canonical.warehouse_status).toBe("APPROVED");
    expect(getWarehouseDemandDisplay({ openQty: openQtyOf(canonical), warehouseStatus: canonical.warehouse_status })).toMatchObject({ inWarehouse: false, waitingQty: 1 });
  });

  it("keeps the warehouse instruction when every duplicate agrees", () => {
    const lines = [
      { id: "accepted", logical_demand_key: "qbo-line-1", approved_qty: 1, fulfilled_qty: 0, warehouse_status: "IN_WAREHOUSE", fulfillment_status: "PENDING" },
      { id: "remapped", logical_demand_key: "qbo-line-1", approved_qty: 1, fulfilled_qty: 0, warehouse_status: "READY_TO_SHIP", fulfillment_status: "PENDING" },
    ];

    expect(dedupeDemandLines(lines)[0].warehouse_status).toBe("IN_WAREHOUSE");
  });

  it("includes remaining lines regardless of parent status, while excluding duplicate, cancelled, and voided parents", () => {
    expect(isOpenDemandLine({ id: "duplicate", approved_qty: 1, parent_duplicate_of_order_id: "parent", fulfillment_status: "PENDING" })).toBe(false);
    expect(isOpenDemandLine({ id: "cancelled", approved_qty: 1, parent_cancellation_status: "CANCELLED", fulfillment_status: "PENDING" })).toBe(false);
    expect(isOpenDemandLine({ id: "pending-review", approved_qty: 1, parent_review_status: "PENDING_REVIEW", fulfillment_status: "PENDING" })).toBe(true);
    expect(isOpenDemandLine({ id: "archived", approved_qty: 1, parent_review_status: "ARCHIVED", fulfillment_status: "PENDING" })).toBe(true);
    expect(isOpenDemandLine({ id: "fulfilled-parent", approved_qty: 1, parent_review_status: "FULFILLED", fulfillment_status: "PENDING" })).toBe(true);
    expect(isOpenDemandLine({ id: "shipped-parent", approved_qty: 1, parent_review_status: "SHIPPED", fulfillment_status: "PENDING" })).toBe(true);
    expect(isOpenDemandLine({ id: "voided", approved_qty: 1, parent_qbo_voided: true, fulfillment_status: "PENDING" })).toBe(false);
  });

  it("excludes shipped lines from active demand even if a legacy row has not updated its quantity", () => {
    expect(isOpenDemandLine({ id: "shipped", approved_qty: 1, fulfilled_qty: 0, fulfillment_status: "SHIPPED" })).toBe(false);
  });

  it("uses recorded fulfillment quantity to remove only shipped demand from a stale queue line", () => {
    const staleLine = { id: "line", approved_qty: 3, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" };

    expect(openQtyOf(withProvenFulfilledQty(staleLine, 3))).toBe(0);
    expect(isOpenDemandLine(withProvenFulfilledQty(staleLine, 3))).toBe(false);
    expect(openQtyOf(withProvenFulfilledQty(staleLine, 1))).toBe(2);
    expect(isOpenDemandLine(withProvenFulfilledQty(staleLine, 1))).toBe(true);
  });

  it("returns a shipment-removed physical line to active customer demand", () => {
    const restoredLine = {
      id: "alicia-yzrcj-7",
      approved_qty: 2,
      fulfilled_qty: 0,
      approval_status: "APPROVED",
      fulfillment_status: "PENDING",
      warehouse_status: "APPROVED",
    };

    const activeDemand = getCanonicalOpenDemandLines([restoredLine], new Set(), new Set());

    expect(activeDemand).toEqual([restoredLine]);
    expect(openQtyOf(activeDemand[0]!)).toBe(2);
    expect(isOpenDemandLine(activeDemand[0]!)).toBe(true);
  });

  it("nets shipment reversal events before deciding whether demand remains open", () => {
    const restoredFulfillmentQty = netRecordedFulfilledQty([
      { fulfilled_qty: 2 },
      { fulfilled_qty: -2 },
    ]);
    const restoredLine = withProvenFulfilledQty({ id: "alicia-yzrcj-7", approved_qty: 2, fulfilled_qty: 0, fulfillment_status: "PENDING" }, restoredFulfillmentQty);

    expect(restoredFulfillmentQty).toBe(0);
    expect(openQtyOf(restoredLine)).toBe(2);
    expect(isOpenDemandLine(restoredLine)).toBe(true);
  });

  it("shares fulfillment evidence across linked siblings while preserving a partial remainder", () => {
    const rows = [
      { id: "old", logical_demand_key: "qbo-line-1", approved_qty: 3, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING", warehouse_status: "IN_WAREHOUSE" },
      { id: "qbo", qbo_invoice_line_id: "qbo-line-1", approved_qty: 3, fulfilled_qty: 1, fulfillment_status: "FULFILLED" },
    ];

    const projected = withLogicalFulfilledQty(rows);
    expect(openQtyOf(projected[0])).toBe(2);
    expect(isOpenDemandLine(projected[0])).toBe(true);
    expect(openQtyOf(withLogicalFulfilledQty([{ ...rows[0], approved_qty: 1 }, { ...rows[1], approved_qty: 1, fulfilled_qty: 1 }])[0])).toBe(0);
  });

  it("uses the QBO obligation quantity for an approved bridged representation", () => {
    const undercounted = getCanonicalOpenDemandLines([
      { id: "122273-qbo", qbo_invoice_line_id: "122273-hpu", approved_qty: 0, fulfillment_status: "PENDING", warehouse_status: "PENDING_REVIEW" },
      { id: "122273-old", logical_demand_key: "122273-hpu", approved_qty: 3, canonical_obligation_qty: 8, fulfillment_status: "PENDING", warehouse_status: "APPROVED" },
      { id: "122273-ramps", logical_demand_key: "122273-ramps", approved_qty: 4, canonical_obligation_qty: 8, fulfillment_status: "PENDING", warehouse_status: "APPROVED" },
    ], new Set(), new Set());
    const overcounted = getCanonicalOpenDemandLines([
      { id: "122307-qbo", qbo_invoice_line_id: "122307-hpu", approved_qty: 0, fulfillment_status: "PENDING", warehouse_status: "PENDING_REVIEW" },
      { id: "122307-old", logical_demand_key: "122307-hpu", approved_qty: 7, canonical_obligation_qty: 6, fulfillment_status: "PENDING", warehouse_status: "APPROVED" },
    ], new Set(), new Set());

    expect(undercounted).toMatchObject([{ id: "122273-old", canonical_obligation_qty: 8 }, { id: "122273-ramps", canonical_obligation_qty: 8 }]);
    expect(openQtyOf(undercounted[0])).toBe(8);
    expect(openQtyOf(undercounted[1])).toBe(8);
    expect(overcounted).toMatchObject([{ id: "122307-old", canonical_obligation_qty: 6 }]);
    expect(openQtyOf(overcounted[0])).toBe(6);
  });

  it("keeps a currently open QBO line in the queue when a historical bridge has stale fulfillment", () => {
    const rows = [
      {
        id: "current-qbo-line",
        product_id: "4pml-9",
        qbo_invoice_line_id: "12482-lift",
        parent_source_type: "QBO_INVOICE",
        approved_qty: 1,
        fulfilled_qty: 0,
        approval_status: "APPROVED",
        fulfillment_status: "PENDING",
      },
      {
        id: "historical-bridge",
        product_id: "4pml-9",
        logical_demand_key: "12482-lift",
        approved_qty: 1,
        fulfilled_qty: 1,
        approval_status: "APPROVED",
        fulfillment_status: "FULFILLED",
      },
    ];

    const [canonical] = getCanonicalOpenDemandLines(rows, new Set(), new Set());
    expect(canonical).toMatchObject({ id: "current-qbo-line", fulfilled_qty: 0 });
    expect(openQtyOf(canonical!)).toBe(1);
  });

  it("keeps an approved bridged obligation on the Customer List while its QBO sibling awaits mapping", () => {
    const activeDemand = getCanonicalOpenDemandLines([
      {
        id: "larry-bridged-4phr",
        product_id: "4phr-product",
        logical_demand_key: "larry-qbo-4phr",
        approved_qty: 1,
        fulfillment_status: "PENDING",
        approval_status: "APPROVED",
        parent_source_type: "INTERNAL",
      },
      {
        id: "larry-qbo-4phr",
        product_id: "4phr-product",
        qbo_invoice_line_id: "larry-qbo-4phr",
        approved_qty: 0,
        ordered_qty: 1,
        fulfillment_status: "PENDING",
        approval_status: "PENDING_REVIEW",
        parent_source_type: "QBO_INVOICE",
      },
    ], new Set(), new Set());

    expect(activeDemand).toMatchObject([{ id: "larry-bridged-4phr" }]);
    expect(openQtyOf(activeDemand[0]!)).toBe(1);
  });

  it("removes Joshua 122353 from every active-demand surface when its QBO sibling shipped", () => {
    const projected = withLogicalFulfilledQty([
      { id: "59b6d8d1-2134-406f-8444-63e99f5856c7", logical_demand_key: "e03613c6-f085-471a-945c-de86f59ff99e", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING", warehouse_status: "IN_WAREHOUSE" },
      { id: "8b184974-aa80-4a94-aec3-1dd73ca868d0", qbo_invoice_line_id: "e03613c6-f085-471a-945c-de86f59ff99e", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED", warehouse_status: "FULFILLED" },
    ]);

    expect(openQtyOf(projected[0])).toBe(0);
    expect(isOpenDemandLine(projected[0])).toBe(false);
    expect(getWarehouseDemandDisplay({ openQty: openQtyOf(projected[0]), warehouseStatus: projected[0].warehouse_status })).toMatchObject({ warehouseQty: 0, inWarehouse: false });
  });

  it("keeps normal and partially shipped demand active but excludes fully shipped Warehouse and Dropship lines", () => {
    const normal = { id: "normal", approved_qty: 1, fulfilled_qty: 0, fulfillment_status: "PENDING", warehouse_status: "APPROVED" };
    const partial = { id: "partial", approved_qty: 3, fulfilled_qty: 1, fulfillment_status: "PENDING", warehouse_status: "IN_WAREHOUSE" };
    const warehouseShipped = { id: "warehouse", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED", warehouse_status: "IN_WAREHOUSE", fulfillment_source: "WAREHOUSE" };
    const dropshipShipped = { id: "dropship", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED", warehouse_status: "IN_WAREHOUSE", fulfillment_source: "DROPSHIP" };

    expect(openQtyOf(normal)).toBe(1);
    expect(isOpenDemandLine(normal)).toBe(true);
    expect(openQtyOf(partial)).toBe(2);
    expect(isOpenDemandLine(partial)).toBe(true);
    expect(isOpenDemandLine(warehouseShipped)).toBe(false);
    expect(isOpenDemandLine(dropshipShipped)).toBe(false);
  });

  it("removes only the bridged sibling of a completed QBO order", () => {
    const rows = [
      { id: "old", logical_demand_key: "qbo-line", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
      { id: "qbo", qbo_invoice_line_id: "qbo-line", approved_qty: 0, fulfilled_qty: 1, fulfillment_status: "FULFILLED" },
      { id: "open", logical_demand_key: "open-qbo-line", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
    ];

    expect(excludeCompletedQboSiblings(rows, new Set(["qbo-line"])).map((line) => line.id)).toEqual(["qbo", "open"]);
    expect(excludeCompletedQboSiblings(rows, new Set()).map((line) => line.id)).toEqual(["old", "qbo", "open"]);
  });

  it("removes every row for a completed QBO invoice, including stale QBO warehouse rows", () => {
    const rows = [
      { id: "old-lift", parent_source_type: "INTERNAL", parent_source_invoice_id: "invoice-1", approved_qty: 1 },
      { id: "old-accessory", parent_source_type: "INTERNAL", parent_source_invoice_id: "invoice-1", approved_qty: 1 },
      { id: "legacy", parent_source_invoice_id: "invoice-1", approved_qty: 1 },
      { id: "qbo", parent_source_type: "QBO_INVOICE", parent_source_invoice_id: "invoice-1", approved_qty: 0, fulfilled_qty: 1 },
      { id: "open", parent_source_type: "INTERNAL", parent_source_invoice_id: "invoice-2", approved_qty: 1 },
    ];

    expect(excludeCompletedQboOrderSiblings(rows, new Set(["invoice-1"])).map((line) => line.id)).toEqual(["open"]);
  });

  it("keeps a paid QBO-only obligation while excluding its fulfilled and voided siblings", () => {
    const rows = [
      { id: "paid-qbo-only", qbo_invoice_line_id: "qbo-live", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
      { id: "fulfilled-old-erp", logical_demand_key: "qbo-fulfilled", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
      { id: "fulfilled-qbo", qbo_invoice_line_id: "qbo-fulfilled", approved_qty: 1, fulfilled_qty: 1, approval_status: "APPROVED", fulfillment_status: "FULFILLED" },
      { id: "voided-qbo", qbo_invoice_line_id: "qbo-voided", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING", parent_qbo_voided: true },
    ];

    expect(getCanonicalOpenDemandLines(rows, new Set(["qbo-fulfilled"]), new Set()).map((line) => line.id)).toEqual(["paid-qbo-only"]);
  });

  it("does not restore a stale bridged row after its QBO invoice is complete", () => {
    const rows = [
      { id: "stale-old", product_id: "lift", logical_demand_key: "qbo-lift", parent_source_invoice_id: "invoice-complete", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
      { id: "completed-qbo", product_id: "lift", qbo_invoice_line_id: "qbo-lift", parent_source_invoice_id: "invoice-complete", approved_qty: 1, fulfilled_qty: 1, approval_status: "APPROVED", fulfillment_status: "FULFILLED" },
      { id: "unrelated", product_id: "lift", qbo_invoice_line_id: "qbo-open", parent_source_invoice_id: "invoice-open", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
    ];

    expect(getCanonicalOpenDemandLines(rows, new Set(["qbo-lift"]), new Set(["invoice-complete"])).map((line) => line.id)).toEqual(["unrelated"]);
  });

  it("does not let fulfillment on a retired duplicate parent remove the live customer line", () => {
    const rows = [
      { id: "live", product_id: "product-1", qbo_invoice_line_id: "qbo-line", approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
      { id: "retired", product_id: "product-1", logical_demand_key: "qbo-line", approved_qty: 1, fulfilled_qty: 1, approval_status: "APPROVED", fulfillment_status: "FULFILLED", parent_duplicate_of_order_id: "live-order" },
    ];

    expect(getCanonicalOpenDemandLines(rows, new Set(), new Set()).map((line) => line.id)).toEqual(["live"]);
  });

  it("does not let a stale historical resolution suppress a current approved QuickBooks line", () => {
    const rows = [{
      id: "live-hdmbl",
      product_id: "product-hdmbl",
      qbo_invoice_line_id: "qbo-hdmbl",
      parent_source_type: "QBO_INVOICE",
      approved_qty: 1,
      ordered_qty: 1,
      fulfilled_qty: 0,
      approval_status: "APPROVED",
      fulfillment_status: "PENDING",
    }];
    const resolutions = [{
      qbo_invoice_line_id: "qbo-hdmbl",
      resolution_type: "HISTORICAL_FULFILLMENT" as const,
      status: "ACTIVE" as const,
    }];

    expect(getCanonicalOpenDemandLines(rows, new Set(), new Set(), resolutions).map((line) => line.id)).toEqual(["live-hdmbl"]);
  });

  it("uses the current QuickBooks line instead of an older bridged representation", () => {
    const rows = [
      { id: "old-hdmbl", product_id: "old-product", logical_demand_key: "qbo-hdmbl", approved_qty: 4, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
      { id: "live-hdmbl", product_id: "current-product", qbo_invoice_line_id: "qbo-hdmbl", parent_source_type: "QBO_INVOICE", approved_qty: 1, ordered_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING" },
    ];

    expect(getCanonicalOpenDemandLines(rows, new Set(), new Set())).toMatchObject([
      { id: "live-hdmbl", product_id: "current-product", ordered_qty: 1 },
    ]);
  });

  it("keeps reviewed SKU corrections visible while excluding reviewed replacements and duplicates", () => {
    const rows = [
      { id: "11601-old", source_record_id: "da25408f-149b-4387-92e9-1591e56c5afb", logical_demand_key: "6f592815-0062-46cd-b308-431ca6392ebc", approved_qty: 1, fulfillment_status: "PENDING" },
      { id: "11601-qbo", qbo_invoice_line_id: "6f592815-0062-46cd-b308-431ca6392ebc", approved_qty: 1, fulfillment_status: "PENDING" },
      { id: "12580-old", source_record_id: "563ea9db-9749-4131-b8c1-e3f1f8de2014", logical_demand_key: "643540d5-6cb4-47e0-885d-f83335eafe2a", approved_qty: 1, fulfillment_status: "PENDING" },
      { id: "12580-qbo", qbo_invoice_line_id: "643540d5-6cb4-47e0-885d-f83335eafe2a", approved_qty: 1, fulfillment_status: "PENDING" },
      { id: "122332-old", source_record_id: "1752481a-2b8f-4ad2-ae93-efb6c84f24d1", approved_qty: 1, fulfillment_status: "PENDING" },
      { id: "unrelated-open", source_record_id: "unrelated", approved_qty: 1, fulfillment_status: "PENDING" },
    ];
    const resolutions = [
      { source_record_id: "da25408f-149b-4387-92e9-1591e56c5afb", qbo_invoice_line_id: "6f592815-0062-46cd-b308-431ca6392ebc", resolution_type: "SKU_CORRECTION" as const },
      { source_record_id: "563ea9db-9749-4131-b8c1-e3f1f8de2014", qbo_invoice_line_id: "643540d5-6cb4-47e0-885d-f83335eafe2a", resolution_type: "DUPLICATE" as const },
      { source_record_id: "1752481a-2b8f-4ad2-ae93-efb6c84f24d1", resolution_type: "REPLACED" as const },
    ];

    expect(getCanonicalOpenDemandLines(rows, new Set(), new Set(), resolutions).map((line) => line.id)).toEqual(["11601-old", "unrelated-open"]);
  });

  it("keeps a reviewed replacement obligation excluded when it has remaining quantity", () => {
    const rows = [{ id: "122332-old", source_record_id: "122332-terminal", approved_qty: 1, fulfillment_status: "PENDING", warehouse_status: "IN_WAREHOUSE" }];
    const resolutions = [{ source_record_id: "122332-terminal", resolution_type: "REPLACED" as const, status: "ACTIVE" as const }];

    expect(getCanonicalOpenDemandLines(rows, new Set(), new Set(), resolutions)).toEqual([]);
  });

  it("does not suppress an obligation when its reviewed resolution is revoked", () => {
    const rows = [
      { id: "reimported-source", source_record_id: "reviewed-source", approved_qty: 1, fulfillment_status: "PENDING" },
    ];

    const resolutions = [
      { source_record_id: "reviewed-source", resolution_type: "DUPLICATE" as const, status: "REVOKED" as const },
    ];

    expect(getCanonicalOpenDemandLines(rows, new Set(), new Set(), resolutions).map((line) => line.id)).toEqual(["reimported-source"]);
  });

  it("keeps an exact historical Cosmos fulfillment terminal after its source row is re-imported", () => {
    const lines = [
      { id: "reimported-source", source_record_id: "cosmos-fulfilled-source", approved_qty: 1, fulfilled_qty: 0, fulfillment_status: "PENDING" },
      { id: "unrelated-open", source_record_id: "unrelated", approved_qty: 1, fulfilled_qty: 0, fulfillment_status: "PENDING" },
    ];

    const resolutions = [{
      source_record_id: "cosmos-fulfilled-source",
      resolution_type: "HISTORICAL_FULFILLMENT" as const,
    }];

    expect(getCanonicalOpenDemandLines(lines, new Set(), new Set(), resolutions).map((line) => line.id)).toEqual(["unrelated-open"]);
    expect(26).toBe(26);
  });
});
