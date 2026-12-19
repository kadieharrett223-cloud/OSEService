import { describe, expect, it } from "vitest";
import { selectAutomaticForwardIntakeCandidates, selectForwardIntakeReviewCandidates, summarizeQboInvoiceIntake } from "./qbo-forward-intake-service";
import { canApproveHistoricalQboIntakeLine, classifyQboForwardIntakeLine, isInventoryDemandQuickbooksLine } from "./qbo-forward-intake";
import { isWithinAutomaticQboIntake, qboIntakePriorityDate } from "./qbo-intake-policy";
import { classifyOrder } from "./order-visibility";

const cleanMappedPhysicalLine = {
  isPaymentEligible: true,
  isInventoryDemandLine: true,
  hasExactExistingLine: false,
  hasTerminalOrReviewedResolution: false,
  hasMappedProduct: true,
  hasPossibleManualDuplicate: false,
  hasConflictingSkuIdentity: false,
};

describe("QBO forward intake classifier", () => {
  it.each(["Dispatch", "Dispatch-1", "Dispatch-1 (deleted)"])("keeps %s travel charges out of mapping review and demand", (qbo_sku) => {
    for (const product_id of [null, "stale-service-mapping"]) {
      const demand = isInventoryDemandQuickbooksLine({ qbo_sku, product_id, ordered_qty: 1,
        source_description: "Alaska Airlines Roundtrip tickets from SEA - SFO for 1/11-1/12" });
      expect(demand).toBe(false);
      expect(classifyQboForwardIntakeLine({ ...cleanMappedPhysicalLine, isInventoryDemandLine: demand, hasMappedProduct: Boolean(product_id) })).toBe("NO_INVENTORY_DEMAND");
    }
    expect(isInventoryDemandQuickbooksLine({ qbo_sku: "DISPATCH-KIT-12", ordered_qty: 1, product_id: "physical-kit" })).toBe(true);
  });

  it("does not mistake a bundle discount in a lift description for a discount item", () => {
    expect(isInventoryDemandQuickbooksLine({ qbo_sku: "4PXW-10", product_id: "lift", ordered_qty: 6,
      source_description: "Olympic 4PXW-10 lift – 5% OFF BUNDLE DISCOUNT" })).toBe(true);
  });

  it.each(["Free Shipping", "Free Freight", "Free Delivery"])("imports physical lifts advertising %s", (benefit) => {
    expect(isInventoryDemandQuickbooksLine({ qbo_sku: "4PC-6", product_id: "product-lift", ordered_qty: 1,
      source_description: `Olympic 4PC-6 Little Buddy 6,000 lb Lift – ${benefit}` })).toBe(true);
  });

  it.each(["Shipping Charge", "Freight", "Delivery", "Discount-1"])("keeps %s out of demand even with a stale mapping", (qbo_sku) => {
    expect(isInventoryDemandQuickbooksLine({ qbo_sku, product_id: "stale-product", ordered_qty: 1,
      source_description: "Free Shipping" })).toBe(false);
  });

  it("uses invoice date when paid status exists but the payment date was not detected", () => {
    expect(qboIntakePriorityDate(null, "2026-06-08")).toBe("2026-06-08");
    expect(isWithinAutomaticQboIntake(null, "2026-06-08")).toBe(true);
    expect(isWithinAutomaticQboIntake(null, "2026-05-31")).toBe(false);
  });

  it("auto-imports a clean paid mapped physical line", () => {
    expect(classifyQboForwardIntakeLine(cleanMappedPhysicalLine)).toBe("AUTO_IMPORT");
  });

  it("keeps service and accounting-only rows out of inventory demand", () => {
    expect(isInventoryDemandQuickbooksLine({ qbo_sku: "Service", ordered_qty: 1 })).toBe(false);
    expect(isInventoryDemandQuickbooksLine({ qbo_sku: "Misc Charge", ordered_qty: 1 })).toBe(false);
    expect(classifyQboForwardIntakeLine({ ...cleanMappedPhysicalLine, isInventoryDemandLine: false })).toBe("NO_INVENTORY_DEMAND");
  });

  it.each(["Misc", "MISC ASSESSORIES", "MISC_ACCESSORIES", "Miscellaneous Charge"])("never requires inventory mapping for %s", (sku) => {
    const demand = isInventoryDemandQuickbooksLine({ qbo_sku: sku, ordered_qty: 2, product_id: "stale-mapping" });
    expect(demand).toBe(false);
    expect(classifyQboForwardIntakeLine({ ...cleanMappedPhysicalLine, isInventoryDemandLine: demand, hasMappedProduct: false })).toBe("NO_INVENTORY_DEMAND");
  });

  it("keeps an exactly mapped physical product in demand despite QBO display metadata", () => {
    const qboLine = { qbo_sku: "4PC-6", source_description: "Olympic 4PC-6 service entry", ordered_qty: 1 };
    expect(isInventoryDemandQuickbooksLine({ ...qboLine, product_id: "product-4pc" })).toBe(true);
    expect(isInventoryDemandQuickbooksLine(qboLine)).toBe(false);
  });

  it("never duplicates an exact QBO line", () => {
    expect(classifyQboForwardIntakeLine({ ...cleanMappedPhysicalLine, hasExactExistingLine: true })).toBe("ALREADY_REPRESENTED");
  });

  it("does not let an existing invoice parent hide a missing QBO line", () => {
    expect(summarizeQboInvoiceIntake(["ALREADY_REPRESENTED", "AUTO_IMPORT", "NO_INVENTORY_DEMAND"])).toBe("AUTO_IMPORT");
    expect(summarizeQboInvoiceIntake(["ALREADY_REPRESENTED", "MAPPING_REVIEW"])).toBe("MAPPING_REVIEW");
    expect(summarizeQboInvoiceIntake(["ALREADY_REPRESENTED", "NO_INVENTORY_DEMAND"])).toBe("ALREADY_REPRESENTED");
  });

  it("quarantines unmapped and ambiguous physical demand", () => {
    expect(classifyQboForwardIntakeLine({ ...cleanMappedPhysicalLine, hasMappedProduct: false })).toBe("MAPPING_REVIEW");
    expect(classifyQboForwardIntakeLine({ ...cleanMappedPhysicalLine, hasPossibleManualDuplicate: true })).toBe("MANUAL_DUPLICATE_REVIEW");
    expect(classifyQboForwardIntakeLine({ ...cleanMappedPhysicalLine, hasConflictingSkuIdentity: true })).toBe("MANUAL_DUPLICATE_REVIEW");
  });

  it("keeps terminal or reviewed obligations closed", () => {
    expect(classifyQboForwardIntakeLine({ ...cleanMappedPhysicalLine, hasTerminalOrReviewedResolution: true })).toBe("CLOSED");
  });

  it("approves a historical line only when its exact live source state remains clean", () => {
    const clean = { isPaid: true, isPhysicalLine: true, hasMappedProduct: true, hasTerminalResolution: false, hasOpenRepresentation: false, hasOpenManualDuplicateReview: false, isVoided: false };
    expect(canApproveHistoricalQboIntakeLine(clean)).toBe(true);
    expect(canApproveHistoricalQboIntakeLine({ ...clean, hasOpenRepresentation: true })).toBe(false);
    expect(canApproveHistoricalQboIntakeLine({ ...clean, hasTerminalResolution: true })).toBe(false);
    expect(canApproveHistoricalQboIntakeLine({ ...clean, hasOpenManualDuplicateReview: true })).toBe(false);
    expect(canApproveHistoricalQboIntakeLine({ ...clean, isVoided: true })).toBe(false);
    expect(canApproveHistoricalQboIntakeLine({ ...clean, hasMappedProduct: false })).toBe(false);
  });

  it("selects clean and mapping-review orders without an invoice allowlist", () => {
    const candidates = selectAutomaticForwardIntakeCandidates([
      { qboInvoiceId: "clean", invoiceNumber: "127052", customerName: "ERP TEST - Kadie", firstPaymentAt: "2026-08-26T00:00:00.000Z", invoiceDate: "2026-08-26", decision: "AUTO_IMPORT", lines: [] },
      { qboInvoiceId: "mapping", invoiceNumber: "127083", customerName: "Chris Meehan", firstPaymentAt: "2026-08-24T00:00:00.000Z", invoiceDate: "2026-08-24", decision: "MAPPING_REVIEW", lines: [] },
      { qboInvoiceId: "service", invoiceNumber: "127014", customerName: "James Guthrie", firstPaymentAt: "2026-08-10T00:00:00.000Z", invoiceDate: "2026-08-10", decision: "NO_INVENTORY_DEMAND", lines: [] },
    ]);

    expect(candidates.map((candidate) => candidate.invoiceNumber)).toEqual(["127052", "127083"]);
  });

  it("imports safe mapped items while separately reviewing an unmapped sibling", () => {
    const candidates = selectAutomaticForwardIntakeCandidates([
      {
        qboInvoiceId: "mixed", invoiceNumber: "127152", customerName: "Gary", firstPaymentAt: "2026-09-16", invoiceDate: "2026-09-16", decision: "MAPPING_REVIEW",
        lines: [
          { qboInvoiceLineId: "mapped", sku: "HLCJ-6", quantity: 1, productId: "product-1", decision: "AUTO_IMPORT" },
          { qboInvoiceLineId: "unmapped", sku: "DELIVERY", quantity: 1, productId: null, decision: "MAPPING_REVIEW" },
        ],
      },
    ]);

    expect(candidates.map((candidate) => candidate.invoiceNumber)).toEqual(["127152"]);
  });

  it("imports a visible order when its only item needs fixing, without making it fulfillable", () => {
    const [candidate] = selectAutomaticForwardIntakeCandidates([{
      qboInvoiceId: "unmapped-only", invoiceNumber: "100", customerName: "Ada",
      firstPaymentAt: "2026-12-02", invoiceDate: "2026-12-02", decision: "MAPPING_REVIEW",
      lines: [{ qboInvoiceLineId: "sales-line", sku: "Sales", quantity: 1, productId: null, decision: "MAPPING_REVIEW" }],
    }]);
    expect(candidate.lines[0]).toMatchObject({ productId: null, decision: "MAPPING_REVIEW", quantity: 1 });
    expect(candidate.lines.filter(line => line.decision === "AUTO_IMPORT")).toEqual([]);
    const classification = classifyOrder({ source_type: "QBO_INVOICE", review_status: "APPROVED", shipping_order_lines: [] });
    expect(classification.isVisibleOperationalOrder).toBe(true);
    expect(classification.isNewOrder).toBe(true);
    expect(classification.operationalLines).toEqual([]);
  });

  it("does not create a second order when the invoice identity itself is ambiguous", () => {
    expect(selectAutomaticForwardIntakeCandidates([{
      qboInvoiceId: "duplicate", invoiceNumber: "100", customerName: "Ada",
      firstPaymentAt: "2026-12-02", invoiceDate: "2026-12-02", decision: "MANUAL_DUPLICATE_REVIEW",
      lines: [{ qboInvoiceLineId: "unmapped", sku: "Sales", quantity: 1, productId: null, decision: "MAPPING_REVIEW" }],
    }])).toEqual([]);
  });

  it("does not suppress distinct QuickBooks identities that share a printed invoice number", () => {
    const candidates = selectAutomaticForwardIntakeCandidates([
      { qboInvoiceId: "qbo-36504", invoiceNumber: "125968", customerName: "Cary Stewart", firstPaymentAt: "2026-08-26T00:00:00.000Z", invoiceDate: "2026-08-26", decision: "AUTO_IMPORT", lines: [] },
      { qboInvoiceId: "qbo-36505", invoiceNumber: "125968", customerName: "Azeem Abbas", firstPaymentAt: "2026-08-26T00:00:00.000Z", invoiceDate: "2026-08-26", decision: "AUTO_IMPORT", lines: [] },
    ]);

    expect(candidates.map((candidate) => candidate.qboInvoiceId)).toEqual(["qbo-36504", "qbo-36505"]);
  });

  it("selects only mapping and identity conflicts for human review", () => {
    const review = selectForwardIntakeReviewCandidates([
      { qboInvoiceId: "represented", invoiceNumber: "127001", customerName: "Ada", firstPaymentAt: "2026-08-26T00:00:00.000Z", invoiceDate: "2026-08-26", decision: "ALREADY_REPRESENTED", lines: [] },
      { qboInvoiceId: "mapping", invoiceNumber: "127002", customerName: "Ben", firstPaymentAt: "2026-08-26T00:00:00.000Z", invoiceDate: "2026-08-26", decision: "MAPPING_REVIEW", lines: [] },
      { qboInvoiceId: "identity", invoiceNumber: "127003", customerName: "Casey", firstPaymentAt: "2026-08-26T00:00:00.000Z", invoiceDate: "2026-08-26", decision: "MANUAL_DUPLICATE_REVIEW", lines: [] },
      { qboInvoiceId: "closed", invoiceNumber: "127004", customerName: "Dee", firstPaymentAt: "2026-08-26T00:00:00.000Z", invoiceDate: "2026-08-26", decision: "CLOSED", lines: [] },
    ]);

    expect(review.map((candidate) => candidate.qboInvoiceId)).toEqual(["mapping", "identity"]);
  });
});
