import { describe, expect, it } from "vitest";
import { getCanonicalPhysicalOrderSummary, getPhysicalFulfillmentTotals, isNonInventoryPhysicalLine, matchesPhysicalLineToInvoiceDescription, matchesPhysicalLineToInvoiceSku, type PhysicalFulfillmentLine } from "./physical-fulfillment";
import { isRemainingPhysicalFulfillmentLine } from "./physical-fulfillment";

it("does not turn Dispatch airfare into an unshipped physical order or fulfillment selection", () => {
  const rawPayload = { Line: [{ Id: "1", DetailType: "SalesItemLineDetail",
    Description: "Alaska Airlines Roundtrip tickets from SEA - SFO",
    SalesItemLineDetail: { Qty: 1, ItemRef: { name: "Dispatch-1" } } }] };
  for (const lines of [[], [line({ legacy_item_code: "Dispatch-1" })]]) {
    const summary = getCanonicalPhysicalOrderSummary({ rawPayload, lines });
    expect(summary.ordered).toBe(0);
    expect(summary.remaining).toBe(0);
    expect(summary.items).toEqual([]);
  }
  expect(isRemainingPhysicalFulfillmentLine(line({ qbo_invoice_lines: { qbo_sku: "Dispatch-1" } }))).toBe(false);
});

it("does not identify an accessory as the host lift named in its compatibility description", () => {
  const accessory = { product_id: "jack", legacy_item_code: "YZRCJ-7", products: { sku: "000063", canonical_name: "YZRCJ-7 Rolling jack for 4PXL-10 / 4PHDA-11" } };
  expect(matchesPhysicalLineToInvoiceSku(accessory, "4PXL-10")).toBe(false);
  expect(matchesPhysicalLineToInvoiceDescription({ legacy_item_code: "4PXL-10" }, "YZRCJ-7 Rolling jack for 4PXL-10")).toBe(false);
  expect(matchesPhysicalLineToInvoiceDescription(accessory, "YZRCJ-7 Rolling jack for 4PXL-10")).toBe(true);
});

it("uses an approved exact product alias for historical invoice variants", () => {
  const motor = { product_id: "motor", legacy_item_code: "HPU2203", products: { sku: "HPU2203", canonical_name: "220V 3HP motor" } };
  expect(matchesPhysicalLineToInvoiceSku(motor, "HPU2203-SP (deleted)", new Map([["HPU2203-SP", "motor"]]))).toBe(true);
  expect(matchesPhysicalLineToInvoiceSku(motor, "HPU2203-SP (deleted)", new Map([["HPU2203-SP", "other-product"]]))).toBe(false);
});

function line(overrides: Partial<PhysicalFulfillmentLine> = {}): PhysicalFulfillmentLine {
  return {
    product_id: "product-1",
    ordered_qty: 1,
    approved_qty: 1,
    fulfilled_qty: 0,
    fulfillment_status: "PENDING",
    products: { sku: "SKU-1", canonical_name: "Inventory item" },
    ...overrides,
  };
}

describe("physical fulfillment totals", () => {
  it("excludes Misc items from physical totals even when previously mapped", () => {
    const misc = line({ legacy_item_code: "MISC ASSESSORIES", products: { sku: "000999", canonical_name: "Misc Accessories" } });
    expect(isNonInventoryPhysicalLine(misc)).toBe(true);
    expect(getPhysicalFulfillmentTotals([misc])).toEqual({ ordered: 0, fulfilled: 0, remaining: 0, lineCount: 0 });
    expect(getCanonicalPhysicalOrderSummary({ rawPayload: { Line: [
      { Id: "1", DetailType: "SalesItemLineDetail", SalesItemLineDetail: { Qty: 1, ItemRef: { name: "Misc Accessories" } } },
    ] }, lines: [] }).remaining).toBe(0);
  });
  it("counts real lifts whose descriptions advertise a bundle discount", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["4PXW-10", 6], ["Discount-1", 1]], {
        descriptions: { "4PXW-10": "Olympic 4PXW-10 lift\n*25% OFF BLACK FRIDAY + 5% OFF BUNDLE DISCOUNT*" },
      }),
      lines: [line({ id: "six-lifts", legacy_item_code: "4PXW-10", ordered_qty: 6, approved_qty: 6 })],
    });
    expect(summary).toMatchObject({ ordered: 6, fulfilled: 0, remaining: 6, lineCount: 1 });
  });

  it("counts the Little Buddy lift and motor despite the Free Shipping product description", () => {
    const lines = [
      line({ id: "lift", legacy_item_code: "4PC-6", products: { sku: "4PC-6", canonical_name: "Little Buddy Lift – Free Shipping" } }),
      line({ id: "motor", legacy_item_code: "HPU1103", products: { sku: "HPU1103", canonical_name: "110V motor" } }),
    ];
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["4PC-6", 1], ["HPU1103", 1], ["Shipping Charge", 1]], {
        descriptions: { "4PC-6": "Olympic 4PC-6 Little Buddy 6,000 lb Lift – Free Shipping" },
      }),
      lines,
    });
    expect(summary).toMatchObject({ ordered: 2, fulfilled: 0, remaining: 2, lineCount: 2, isComplete: false });
    expect(lines.map((item) => item.fulfilled_qty)).toEqual([0, 0]);
  });

  it("keeps every remaining mapped physical line eligible regardless of fulfillment source or assignment", () => {
    for (const fulfillmentSource of [null, "WAREHOUSE", "CONTAINER", "DROPSHIP", "OTHER", "CUSTOMER_NOT_READY"]) {
      expect(isRemainingPhysicalFulfillmentLine({
        id: `line-${fulfillmentSource ?? "unassigned"}`,
        product_id: "product-1",
        ordered_qty: 2,
        approved_qty: 2,
        fulfilled_qty: 0,
        fulfillment_status: "PENDING",
        products: { sku: "LIFT-1" },
        fulfillment_source: fulfillmentSource,
      })).toBe(true);
    }
  });

  it("excludes an already-fulfilled physical line from sibling or canonical selection", () => {
    expect(isRemainingPhysicalFulfillmentLine(line({
      id: "fulfilled-physical-line",
      approved_qty: 1,
      fulfilled_qty: 1,
      fulfillment_status: "FULFILLED",
    }))).toBe(false);
  });

  it("excludes note, service, freight, tax, and cancelled rows from physical demand", () => {
    const totals = getPhysicalFulfillmentTotals([
      line({ approved_qty: 2, fulfilled_qty: 2, fulfillment_status: "FULFILLED" }),
      line({ product_id: "note", legacy_item_code: "Note", approved_qty: 1, products: { sku: "Note" } }),
      line({ product_id: "service", legacy_item_code: "Install", approved_qty: 1 }),
      line({ product_id: "freight", legacy_item_code: "Freight", approved_qty: 1 }),
      line({ product_id: "tax", legacy_item_code: "Sales Tax", approved_qty: 1 }),
      line({ product_id: "cancelled", approved_qty: 1, fulfillment_status: "CANCELLED" }),
    ]);

    expect(totals).toEqual({ ordered: 2, fulfilled: 2, remaining: 0, lineCount: 1 });
  });

  it("caps fulfilled quantity at the physical ordered basis", () => {
    expect(getPhysicalFulfillmentTotals([
      line({ approved_qty: 1, ordered_qty: 1, fulfilled_qty: 3, fulfillment_status: "FULFILLED" }),
    ])).toEqual({ ordered: 1, fulfilled: 1, remaining: 0, lineCount: 1 });
  });

  it("detects note rows from sku, legacy code, or canonical name", () => {
    expect(isNonInventoryPhysicalLine(line({ legacy_item_code: "Note" }))).toBe(true);
    expect(isNonInventoryPhysicalLine(line({ products: { sku: "NOTE", canonical_name: "Memo" } }))).toBe(true);
    expect(isNonInventoryPhysicalLine(line({ products: { sku: "SKU-1", canonical_name: "Service call" } }))).toBe(true);
  });

  it("excludes Synchrony refund balance adjustments while preserving real misc-charge products", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([
        ["4PXL-10B", 1],
        ["HPU2203", 1],
        ["Misc Charge", 1],
      ], { descriptions: { "Misc Charge": "Synchrony Balance adjustment from refund error" } }),
      lines: [
        line({ id: "lift", legacy_item_code: "4PXL-10B", fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
        line({ id: "motor", legacy_item_code: "HPU2203", fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 2, ordered: 2, fulfilled: 2, remaining: 0, isComplete: true });
  });

  it("summarizes 12310 as 4 ordered, 3 fulfilled, 1 remaining despite orphan 4PHR row", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([
        ["AB1", 1],
        ["4PHR-9-1", 1],
        ["HPU1103", 1],
        ["HLCJ-6", 1],
      ]),
      lines: [
        line({ id: "ab1", legacy_item_code: "AB1", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
        line({ id: "4phr", legacy_item_code: "4PHR-9-1", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
        line({ id: "hpu", legacy_item_code: "HPU1103", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
        line({ id: "hlcj", legacy_item_code: "HLCJ-6", approved_qty: 1, fulfilled_qty: 0 }),
        line({ id: "orphan", legacy_item_code: "4PHR-9X", approved_qty: 1, fulfilled_qty: 0 }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 4, ordered: 4, fulfilled: 3, remaining: 1, isPartiallyFulfilled: true, isComplete: false });
    expectInvariant(summary);
  });

  it("summarizes 126111 as 4 ordered, 2 fulfilled, 2 remaining", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["A", 1], ["B", 1], ["C", 1], ["D", 1]]),
      lines: [
        line({ id: "a", legacy_item_code: "A", fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
        line({ id: "b", legacy_item_code: "B", fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
        line({ id: "c", legacy_item_code: "C", fulfilled_qty: 0 }),
        line({ id: "d", legacy_item_code: "D", fulfilled_qty: 0 }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 4, ordered: 4, fulfilled: 2, remaining: 2, isPartiallyFulfilled: true });
    expectInvariant(summary);
  });

  it("keeps a mapped physical line eligible despite a stale mapping-review row", () => {
    expect(isRemainingPhysicalFulfillmentLine(line({
      product_id: "real-product",
      legacy_item_code: "JVCJ-6",
      products: { sku: "YZRCJ-7", canonical_name: "Rolling jack" },
    }), { manualMappingSkus: new Set(["JVCJ-6", "YZRCJ-7"]) })).toBe(true);
  });

  it("uses the linked QuickBooks line when the internal product SKU differs", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["YZRCJ-35HP", 1], ["4PCA", 1]]),
      lines: [
        line({
          id: "bridge-jack",
          qbo_invoice_lines: { qbo_line_id: "1", qbo_sku: "YZRCJ-35HP" },
          products: { sku: "100000004", canonical_name: "3,500 Lb. Rolling Bridge Jack Hand pump" },
          fulfilled_qty: 1,
          fulfillment_status: "FULFILLED",
        }),
        line({
          id: "casters",
          qbo_invoice_lines: { qbo_line_id: "2", qbo_sku: "4PCA" },
          products: { sku: "000107", canonical_name: "HK-4PCA Caster Arm Set (4 pcs.)" },
          fulfilled_qty: 0,
        }),
      ],
    });

    expect(summary).toMatchObject({ ordered: 2, fulfilled: 1, remaining: 1, isPartiallyFulfilled: true });
    expect(summary.items.map((item) => item.line?.id)).toEqual(["bridge-jack", "casters"]);
    expectInvariant(summary);
  });

  it("counts fulfilled manufacturer-prefixed legacy identities against their QBO operational SKU", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["4PHR-9X", 1], ["HPU1103", 1], ["HLCJ-6", 2]]),
      lines: [
        line({ id: "cary-lift", products: { sku: "000012", canonical_name: "HK-4PHR-9X" }, approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
        line({ id: "cary-hpu", products: { sku: "HPU1103", canonical_name: "HPU-110" }, approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
        line({ id: "cary-jacks", products: { sku: "HLCJ-6", canonical_name: "HLCJ-6" }, approved_qty: 2, fulfilled_qty: 0 }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 3, ordered: 4, fulfilled: 2, remaining: 2, isPartiallyFulfilled: true });
    expect(summary.items.map((item) => item.line?.id)).toEqual(["cary-lift", "cary-hpu", "cary-jacks"]);
    expectInvariant(summary);
  });

  it("counts a fulfilled sibling motor against a deleted packaged invoice SKU", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([
        ["4PML-9-1", 1],
        ["HPU1103-PKG-1 (deleted)", 1],
        ["HLCJ-6-1 (deleted)", 1],
      ]),
      lines: [
        line({ id: "lift", legacy_item_code: "4PML-9", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
        line({ id: "sibling-motor", legacy_item_code: "HPU1103", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
        line({ id: "jack", legacy_item_code: "HLCJ-6", approved_qty: 1, fulfilled_qty: 0 }),
      ],
    });

    expect(summary).toMatchObject({ ordered: 3, fulfilled: 2, remaining: 1, isPartiallyFulfilled: true });
    expect(summary.items.map((item) => item.line?.id)).toEqual(["lift", "sibling-motor", "jack"]);
    expectInvariant(summary);
  });

  it("counts a fulfilled HPU2203 sibling against its deleted packaged invoice SKU", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["HPU2203-PKG (deleted)", 1]]),
      lines: [
        line({ id: "sibling-motor", legacy_item_code: "HPU2203", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
      ],
    });

    expect(summary).toMatchObject({ ordered: 1, fulfilled: 1, remaining: 0, isComplete: true });
    expect(summary.items[0]?.line?.id).toBe("sibling-motor");
    expectInvariant(summary);
  });

  it("summarizes 126163 as complete when physical lines are fulfilled and note is open", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["4PHR-9X", 2], ["HPU1103", 1], ["Note", 1]]),
      lines: [
        line({ id: "lift", legacy_item_code: "4PHR-9X", approved_qty: 2, fulfilled_qty: 2, fulfillment_status: "FULFILLED" }),
        line({ id: "hpu", legacy_item_code: "HPU1103", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
        line({ id: "note", legacy_item_code: "Note", product_id: "note-product", approved_qty: 1, fulfilled_qty: 0 }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 2, ordered: 3, fulfilled: 3, remaining: 0, isComplete: true });
    expectInvariant(summary);
  });

  it("counts a QBO note as physical only when it is explicitly linked to a mapped component", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["LIFT", 1], ["Note", 1]], { descriptions: { LIFT: "Lift", Note: "220V 3hp motor" } }),
      lines: [
        line({ id: "lift", legacy_item_code: "LIFT", fulfilled_qty: 1, fulfillment_status: "FULFILLED", qbo_invoice_lines: { qbo_line_id: "1", qbo_sku: "LIFT" } }),
        line({ id: "motor", legacy_item_code: "HPU2204", products: { sku: "HPU2204", canonical_name: "220V 3hp motor" }, fulfilled_qty: 1, fulfillment_status: "FULFILLED", qbo_invoice_lines: { qbo_line_id: "2", qbo_sku: "Note" } }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 2, ordered: 2, fulfilled: 2, remaining: 0, isComplete: true });
    expect(summary.items.map((item) => item.line?.id)).toEqual(["lift", "motor"]);
    expectInvariant(summary);
  });

  it("never treats a mapped QuickBooks discount as an unshipped product", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["LIFT", 1], ["Discount-1", 1]], { descriptions: { LIFT: "Lift", "Discount-1": "-- Discount Promotional Sale" } }),
      lines: [
        line({ id: "lift", legacy_item_code: "LIFT", fulfilled_qty: 1, fulfillment_status: "FULFILLED", qbo_invoice_lines: { qbo_line_id: "1", qbo_sku: "LIFT" } }),
        line({ id: "discount", legacy_item_code: "Discount-1", products: { sku: "Discount Product", canonical_name: "Discount Product" }, qbo_invoice_lines: { qbo_line_id: "2", qbo_sku: "Discount-1" } }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 1, ordered: 1, fulfilled: 1, remaining: 0, isComplete: true });
    expectInvariant(summary);
  });

  it("never treats an unmapped QuickBooks finance fee as an unshipped product", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["LIFT", 1], ["Misc Charge", 1]], { descriptions: { LIFT: "Lift", "Misc Charge": "In house finance fee" } }),
      lines: [
        line({ id: "lift", legacy_item_code: "LIFT", fulfilled_qty: 1, fulfillment_status: "FULFILLED", qbo_invoice_lines: { qbo_line_id: "1", qbo_sku: "LIFT" } }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 1, ordered: 1, fulfilled: 1, remaining: 0, isComplete: true });
    expectInvariant(summary);
  });

  it("keeps a mapped physical SKU when QuickBooks marks its row as non-sales detail", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: {
        Line: [
          {
            Id: "lift-row",
            DetailType: "DescriptionOnly",
            Qty: 1,
            Description: "Olympic 4PC-6 Little Buddy",
            SalesItemLineDetail: { Qty: 1, ItemRef: { name: "4PC-6" } },
          },
          {
            Id: "motor-row",
            DetailType: "SalesItemLineDetail",
            SalesItemLineDetail: { Qty: 1, ItemRef: { name: "HPU1103" } },
          },
        ],
      },
      lines: [
        line({ id: "lift", legacy_item_code: "4PC-6", product_id: "4pc", approved_qty: 1 }),
        line({ id: "motor", legacy_item_code: "HPU1103", product_id: "motor", approved_qty: 1 }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 2, ordered: 2, fulfilled: 0, remaining: 2 });
    expectInvariant(summary);
  });

  it("counts duplicate OLD_ERP/QBO representations once for 122285 Deana Bonetto", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["4PXL-10", 1], ["HPU2203", 1]]),
      lines: [
        line({ id: "qbo-lift", legacy_item_code: "4PXL-10", approved_qty: 1 }),
        line({ id: "old-lift", legacy_item_code: "4PXL-10", approved_qty: 1 }),
        line({ id: "qbo-hpu", legacy_item_code: "HPU2203", approved_qty: 1 }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 2, ordered: 2, fulfilled: 0, remaining: 2 });
    expectInvariant(summary);
  });

  it("counts duplicate representations once for 125957 Salvador Arias", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["2PBP-8", 1], ["HPU1103", 1]]),
      lines: [
        line({ id: "qbo-platform", legacy_item_code: "2PBP-8", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
        line({ id: "old-platform", legacy_item_code: "2PBP-8", approved_qty: 1, fulfilled_qty: 0 }),
        line({ id: "hpu", legacy_item_code: "HPU1103", approved_qty: 1, fulfilled_qty: 0 }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 2, ordered: 2, fulfilled: 1, remaining: 1, isPartiallyFulfilled: true });
    expectInvariant(summary);
  });

  it("uses fulfilled exact-SKU OLD_ERP evidence when the linked QBO counterpart is still pending", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["4032XL", 5], ["HPU2203-PKG (deleted)", 5]]),
      lines: [
        line({ id: "qbo-lift", legacy_item_code: "4032XL", qbo_invoice_lines: { qbo_line_id: "1", qbo_sku: "4032XL" }, approved_qty: 5, ordered_qty: 5, fulfilled_qty: 0 }),
        line({ id: "old-lift", legacy_item_code: "4032XL", approved_qty: 5, ordered_qty: 5, fulfilled_qty: 5, fulfillment_status: "FULFILLED" }),
        line({ id: "old-motor", legacy_item_code: "HPU2203", approved_qty: 5, ordered_qty: 5, fulfilled_qty: 5, fulfillment_status: "FULFILLED" }),
      ],
    });

    expect(summary).toMatchObject({ ordered: 10, fulfilled: 10, remaining: 0, isComplete: true });
    expect(summary.items.map((item) => item.line?.id)).toEqual(["old-lift", "old-motor"]);
    expectInvariant(summary);
  });

  it("ignores explicit zero-qty deleted QBO lines when computing canonical totals", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["4PXL-10B (deleted-1)", 0], ["4PXL-10B", 1]]),
      lines: [
        line({ id: "lift", legacy_item_code: "4PXL-10B", approved_qty: 1, fulfilled_qty: 0 }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 1, ordered: 1, fulfilled: 0, remaining: 1, isPartiallyFulfilled: false, isComplete: false });
    expectInvariant(summary);
  });

  it("matches a deleted SKU alias to its exact live physical SKU", () => {
    expect(matchesPhysicalLineToInvoiceSku(
      line({ legacy_item_code: "4PXL-10" }),
      "4PXL-10-1 (deleted)",
    )).toBe(true);
  });

  it("matches a plain duplicate-suffix QBO SKU to its base physical SKU", () => {
    expect(matchesPhysicalLineToInvoiceSku(
      line({ legacy_item_code: "4PML-9" }),
      "4PML-9-1",
    )).toBe(true);
  });

  it("counts a fulfilled per-order QBO correction when its historical source code differs", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["4P-4032XL (deleted)", 1]]),
      lines: [line({
        id: "chris-meehan-4032xl",
        legacy_item_code: "4032S",
        legacy_matched_item_code: "4P-4032XL",
        products: { sku: "000023", canonical_name: "HK-4032XL Three Car Storage lift" },
        fulfilled_qty: 1,
        fulfillment_status: "FULFILLED",
      })],
    });

    expect(summary).toMatchObject({ ordered: 1, fulfilled: 1, remaining: 0, isComplete: true });
    expect(summary.items[0]?.line?.id).toBe("chris-meehan-4032xl");
  });

  it("matches a deleted QBO item's explicit operational model code to its physical line", () => {
    expect(matchesPhysicalLineToInvoiceDescription(
      line({ legacy_item_code: "4032S", products: { sku: "000185", canonical_name: "Short triple stacker" } }),
      "Model: Olympic 4032S / Three Level 3-Car Stacking Lift",
    )).toBe(true);
    expect(matchesPhysicalLineToInvoiceDescription(
      line({ legacy_item_code: "4032S", products: { sku: "000185", canonical_name: "Short triple stacker" } }),
      "4 Post lift installation",
    )).toBe(false);
  });

  it("keeps 122332's fulfilled 4PXL-10B line separate from the open OLD_ERP 4PXL-10 line", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["4PXL-10B", 1]]),
      lines: [
        line({ id: "122332-old-erp-4pxl-10", legacy_item_code: "4PXL-10", approved_qty: 1, fulfilled_qty: 0 }),
        line({ id: "122332-qbo-4pxl-10b", legacy_item_code: "4PXL-10B", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
      ],
    });

    expect(summary).toMatchObject({ ordered: 1, fulfilled: 1, remaining: 0, isComplete: true });
    expect(summary.items[0]?.line?.id).toBe("122332-qbo-4pxl-10b");
    expect(summary.items[0]?.line?.legacy_item_code).toBe("4PXL-10B");
  });

  it("prefers the fulfilled mapped duplicate over a stale unmapped duplicate with the same legacy SKU", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["4PTA-6", 1]]),
      lines: [
        line({ id: "stale-4pta", legacy_item_code: "4PTA-6", product_id: "old-product", approved_qty: 1, fulfilled_qty: 0, fulfillment_status: "PENDING" }),
        line({ id: "mapped-4pta", legacy_item_code: "4PTA-6", product_id: "new-product", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 1, ordered: 1, fulfilled: 1, remaining: 0, isComplete: true });
    expect(summary.items[0].line?.product_id).toBe("new-product");
    expectInvariant(summary);
  });

  it("prefers a fulfilled active sibling over the canonical parent's stale matching line", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["URJT-45-1", 1]]),
      lines: [
        line({ id: "qbo-urjt", legacy_item_code: "URJT-45-1", approved_qty: 1, fulfilled_qty: 0, fulfillment_status: "PENDING" }),
        line({ id: "old-erp-urjt", legacy_item_code: "RJT-U", products: { sku: "000182", canonical_name: "URJT-45 UNIVERSAL EXPANDABLE WIDTH ROLLING JACK TRAY|URJT-45" }, approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
      ],
    });

    expect(summary).toMatchObject({ ordered: 1, fulfilled: 1, remaining: 0, isComplete: true });
    expect(summary.items[0].line?.id).toBe("old-erp-urjt");
  });

  it("keeps a compatible accessory description from consuming its host lift's fulfillment", () => {
    const summary = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["4PHDXLA-14", 1], ["HLCJ-14", 2]]),
      lines: [
        line({
          id: "center-jacks",
          legacy_item_code: "HLCJ-14",
          products: { sku: "000065", canonical_name: "HLCJ-14 (HL-4PHDXLA-14 Center Jack)" },
          approved_qty: 2,
          fulfilled_qty: 2,
          fulfillment_status: "FULFILLED",
        }),
        line({
          id: "alignment-lift",
          legacy_item_code: "4PHDXLA-14",
          products: { sku: "000021", canonical_name: "HL-4PHDXLA-14" },
          approved_qty: 1,
          fulfilled_qty: 1,
          fulfillment_status: "FULFILLED",
        }),
      ],
    });

    expect(summary).toMatchObject({ lineCount: 2, ordered: 3, fulfilled: 3, remaining: 0, isComplete: true });
    expect(summary.items.map((item) => item.line?.id)).toEqual(["alignment-lift", "center-jacks"]);
    expectInvariant(summary);
  });

  it("keeps same-number 11982 customer obligations separate for John Sweeney and Bryant Bray", () => {
    const john = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["Misc Charge", 1], ["Note", 1], ["Discount-1", 1]], { descriptions: { "Misc Charge": "4032-6 Three level lift", Note: "220 volt motor", "Discount-1": "-- Discount" } }),
      lines: [
        line({ id: "john-4032", legacy_item_code: "Misc Charge", product_id: "4032-6", approved_qty: 1, fulfilled_qty: 1, fulfillment_status: "FULFILLED" }),
      ],
    });
    const bryant = getCanonicalPhysicalOrderSummary({
      rawPayload: invoicePayload([["2PBP-10-1 (deleted)", 1], ["UHJS-750-1 (deleted)", 2], ["2PFC-1-1 (deleted)", 1], ["Note", 1], ["Discount-1", 1]], { descriptions: { Note: "220V motor", "Discount-1": "-- Discount" } }),
      lines: [
        line({ id: "stale-4032", legacy_item_code: "4032-6", product_id: "4032-6", approved_qty: 1, fulfilled_qty: 0 }),
        line({ id: "bryant-lift", legacy_item_code: "2PBP-10", product_id: "2PBP-10", approved_qty: 1, fulfilled_qty: 0 }),
        line({ id: "bryant-stand", legacy_item_code: "UHJS-750", product_id: "UHJS-750", approved_qty: 2, fulfilled_qty: 0 }),
        line({ id: "bryant-cradle", legacy_item_code: "2PFC-1", product_id: "2PFC-1", approved_qty: 1, fulfilled_qty: 0 }),
      ],
    });

    expect(john).toMatchObject({ lineCount: 0, ordered: 0, fulfilled: 0, remaining: 0 });
    expect(john.items).toEqual([]);
    expect(bryant).toMatchObject({ lineCount: 3, ordered: 4, fulfilled: 0, remaining: 4, isComplete: false });
    expect(bryant.items.map((item) => item.line?.product_id)).not.toContain("4032-6");
    expectInvariant(john);
    expectInvariant(bryant);
  });
});

function invoicePayload(items: Array<[string, number]>, options: { descriptions?: Record<string, string> } = {}) {
  return {
    Line: items.map(([sku, qty], index) => ({
      Id: String(index + 1),
      DetailType: "SalesItemLineDetail",
      Description: options.descriptions?.[sku] ?? (sku === "Note" ? "Please contact customer" : `Item ${sku}`),
      SalesItemLineDetail: { Qty: qty, ItemRef: { name: sku } },
    })),
  };
}

function expectInvariant(summary: ReturnType<typeof getCanonicalPhysicalOrderSummary>) {
  expect(summary.ordered).toBe(summary.fulfilled + summary.remaining);
  expect(summary.remaining).toBeGreaterThanOrEqual(0);
  expect(summary.fulfilled).toBeLessThanOrEqual(summary.ordered);
  if (summary.isPartiallyFulfilled) {
    expect(summary.fulfilled).toBeGreaterThan(0);
    expect(summary.remaining).toBeGreaterThan(0);
  }
  if (summary.isComplete) expect(summary.remaining).toBe(0);
}
