import { describe, expect, it } from "vitest";
import { evaluateOrderHealth, shouldSurfaceOrderHealthIssue } from "./order-health";

const line = (overrides = {}) => ({ id: "line-1", product_id: "product-1", ordered_qty: 1, approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING", warehouse_status: "APPROVED", queue_position_start: 1, queue_position_count: 1, ...overrides });

describe("order health diagnostics", () => {
  it("does not report unmapped Misc accessories as a physical mapping failure", () => {
    expect(evaluateOrderHealth({ lines: [line({ product_id: null, legacy_item_code: "MISC ASSESSORIES" })] })).toEqual([]);
  });
  it("reports a clean mapped open line", () => {
    expect(evaluateOrderHealth({ lines: [line()] })).toEqual([]);
  });

  it("reports queue count mismatches without changing data", () => {
    const issues = evaluateOrderHealth({ lines: [line({ approved_qty: 2, queue_position_count: 1 })] });
    expect(issues.some((issue) => issue.code === "QUEUE_COUNT_MISMATCH")).toBe(true);
  });

  it("flags an open order line whose QBO mapping disagrees with its customer-list product", () => {
    const issues = evaluateOrderHealth({
      lines: [line({ qbo_invoice_lines: { product_id: "product-2" } })],
    });

    expect(issues.some((issue) => issue.code === "QBO_ORDER_PRODUCT_MISMATCH" && issue.severity === "ERROR")).toBe(true);
  });

  it("does not flag a completed historical line merely because the later QBO mapping changed", () => {
    const issues = evaluateOrderHealth({
      lines: [line({ fulfilled_qty: 1, fulfillment_status: "FULFILLED", qbo_invoice_lines: { product_id: "product-2" } })],
    });

    expect(issues.some((issue) => issue.code === "QBO_ORDER_PRODUCT_MISMATCH")).toBe(false);
  });

  it("reports an active voided invoice", () => {
    const issues = evaluateOrderHealth({ lines: [line()], qboVoided: true, cancelled: false });
    expect(issues.some((issue) => issue.code === "VOIDED_ACTIVE" && issue.severity === "ERROR")).toBe(true);
  });

  it("keeps historical fulfillment diagnostics out of the current operational view", () => {
    const fulfillmentIssue = { severity: "ERROR", code: "FULFILLMENT_TOTAL_MISMATCH", product: null, issue: "Mismatch", expected: "1", actual: "0", cause: "Missing evidence" } as const;
    const reservationIssue = { ...fulfillmentIssue, code: "RESERVATION_EXCEEDS_DEMAND" };

    expect(shouldSurfaceOrderHealthIssue(fulfillmentIssue, false)).toBe(false);
    expect(shouldSurfaceOrderHealthIssue(fulfillmentIssue, true)).toBe(true);
    expect(shouldSurfaceOrderHealthIssue(reservationIssue, false)).toBe(true);
  });

  it("accepts dropship fulfillment evidence without shipment history", () => {
    const issues = evaluateOrderHealth({
      lines: [line({ fulfilled_qty: 1, fulfillment_status: "FULFILLED", fulfillment_source: "DROPSHIP", fulfillment_supplier: "Vendor" })],
      fulfillments: [{ shipping_order_line_id: "line-1", fulfilled_qty: 1, fulfillment_type: "DROPSHIP" }],
    });

    expect(issues.some((issue) => issue.code === "FULFILLMENT_TOTAL_MISMATCH")).toBe(false);
  });

  it("accepts other fulfillment evidence without shipment history", () => {
    const issues = evaluateOrderHealth({
      lines: [line({ fulfilled_qty: 1, fulfillment_status: "FULFILLED", fulfillment_source: "OTHER", fulfillment_notes: "Legacy shipment verified" })],
      fulfillments: [{ shipping_order_line_id: "line-1", fulfilled_qty: 1, fulfillment_type: "OTHER" }],
    });

    expect(issues.some((issue) => issue.code === "FULFILLMENT_TOTAL_MISMATCH")).toBe(false);
  });

  it.each(["OTHER", "DROPSHIP", "PICKUP"])("counts a shipment-linked %s fulfillment once", (type) => {
    const issues = evaluateOrderHealth({
      lines: [line({ fulfilled_qty: 1, fulfillment_status: "FULFILLED", queue_position_count: null })],
      shipments: [{ id: "shipment-1", lines: [{ shipping_order_line_id: "line-1", quantity: 1 }] }],
      fulfillments: [{ shipping_order_line_id: "line-1", fulfilled_qty: 1, fulfillment_type: type, source_event_key: "ORDER_SHIPMENT:shipment-1:line-1" }],
    });
    expect(issues).toEqual([]);
  });

  it("retains independent external deliveries alongside a warehouse shipment", () => {
    const issues = evaluateOrderHealth({
      lines: [line({ ordered_qty: 2, approved_qty: 2, fulfilled_qty: 2, fulfillment_status: "FULFILLED", queue_position_count: null })],
      shipments: [{ id: "shipment-1", lines: [{ shipping_order_line_id: "line-1", quantity: 1 }] }],
      fulfillments: [{ shipping_order_line_id: "line-1", fulfilled_qty: 1, fulfillment_type: "OTHER", source_event_key: "OTHER_DELIVERY:delivery-2" }],
    });
    expect(issues).toEqual([]);
  });

  it.each([
    { event: "ORDER_SHIPMENT:missing-shipment:line-1", quantity: 1 },
    { event: "ORDER_SHIPMENT:shipment-1:other-line", quantity: 1 },
    { event: "ORDER_SHIPMENT:shipment-1:line-1", quantity: 2 },
  ])("preserves conflicting external evidence for review: $event / $quantity", ({ event, quantity }) => {
    const issues = evaluateOrderHealth({
      lines: [line({ fulfilled_qty: 1, fulfillment_status: "FULFILLED", queue_position_count: null })],
      shipments: [{ id: "shipment-1", lines: [{ shipping_order_line_id: "line-1", quantity: 1 }] }],
      fulfillments: [{ shipping_order_line_id: "line-1", fulfilled_qty: quantity, fulfillment_type: "OTHER", source_event_key: event }],
    });
    expect(issues.some((issue) => issue.code === "FULFILLMENT_TOTAL_MISMATCH")).toBe(true);
  });

  it("does not hide duplicate external fulfillment records for the same shipment", () => {
    const record = { shipping_order_line_id: "line-1", fulfilled_qty: 1, fulfillment_type: "OTHER", source_event_key: "ORDER_SHIPMENT:shipment-1:line-1" };
    const issues = evaluateOrderHealth({
      lines: [line({ fulfilled_qty: 1, fulfillment_status: "FULFILLED", queue_position_count: null })],
      shipments: [{ id: "shipment-1", lines: [{ shipping_order_line_id: "line-1", quantity: 1 }] }],
      fulfillments: [record, { ...record }],
    });
    expect(issues.some((issue) => issue.code === "FULFILLMENT_TOTAL_MISMATCH")).toBe(true);
  });
});
