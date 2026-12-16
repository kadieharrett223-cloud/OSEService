import { describe, expect, it, vi } from "vitest";
import { priorityDateLabel, sortCustomerQueue } from "./customer-demand-dropdown";

describe("Customer List display order", () => {
  it("keeps the QBO payment calendar date in every browser time zone", () => {
    try {
      for (const timezone of ["America/Los_Angeles", "Pacific/Honolulu", "Asia/Tokyo"]) {
        vi.stubEnv("TZ", timezone);
        expect(priorityDateLabel({ firstPaymentAt: "2026-11-12T00:00:00+00:00", priorityDate: "2026-11-12", priorityDateSource: "FIRST_PAYMENT" }))
          .toBe("First Paid: Nov 12, 2026");
        expect(priorityDateLabel({ firstPaymentAt: null, priorityDate: "2026-11-12", priorityDateSource: "INVOICE_DATE" }))
          .toBe("Invoice created: Nov 12, 2026");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it("sorts rows by their canonical queue position rather than input order", () => {
    const queue = [
      { position: "3", invoice: "127042", lineId: "kc" },
      { position: "4", invoice: "127082", lineId: "rich" },
      { position: "2", invoice: "125933", lineId: "kelly" },
      { position: "1", invoice: "11725", lineId: "john" },
    ];

    expect(sortCustomerQueue(queue as Parameters<typeof sortCustomerQueue>[0]).map((item) => item.lineId))
      .toEqual(["john", "kelly", "kc", "rich"]);
  });

  it("shows the invoice creation date when first payment evidence is unavailable", () => {
    expect(priorityDateLabel({
      firstPaymentAt: null,
      priorityDate: "2026-06-01",
      priorityDateSource: "INVOICE_DATE",
    })).toBe("Invoice created: Jun 1, 2026");
  });
});
