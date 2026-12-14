import { expect, it, vi } from "vitest";

vi.mock("next/cache", () => ({ unstable_cache: (fn: unknown) => fn }));
vi.mock("@/lib/supabase/admin", () => ({ getSupabaseAdmin: vi.fn() }));

import { projectInventoryDisplayModel } from "./inventory-display-model";
import { dashboardAvailabilitySummary } from "./dashboard-stock";

it("shows an existing accessory description while keeping its stock distinct from the lift", () => {
  const queue = { canonicalLines: [], qboInvoiceLines: [], queue: [], queueByLineId: new Map() } as unknown as Parameters<typeof projectInventoryDisplayModel>[2];
  const base = {
    products: [
      { id: "platform", sku: "000162", canonical_name: "AP-4PXL-10", description: "aluminum platform for 4pxl-10" },
      { id: "lift", sku: "4PXL-10", canonical_name: "4PXL-10 lift", description: "4PXL-10 lift" },
    ],
    aliases: [], oldErpProducts: [], displayGroupData: [], containerLines: [],
    transactions: [
      { product_id: "platform", bucket: "ON_FLOOR", delta: 9, source_type: "RECOUNT" },
      { product_id: "lift", bucket: "ON_FLOOR", delta: 6, source_type: "RECOUNT" },
    ],
  };
  const before = JSON.stringify(base);
  const model = projectInventoryDisplayModel(base, {}, queue);
  expect(model.displayRows).toHaveLength(2);
  expect(model.displayRows.find(row => row.productId === "platform")).toMatchObject({
    productName: "AP-4PXL-10", productDescription: "aluminum platform for 4pxl-10",
    onFloor: 9, availableNow: 9, openDemand: 0, incoming: 0,
  });
  expect(model.displayRows.find(row => row.productId === "lift")).toMatchObject({ productDescription: null, onFloor: 6, availableNow: 6 });
  expect(JSON.stringify(base)).toBe(before);
});

it("finds the same tire changer by alternate aliases and hyphen placement without changing stock", () => {
  const queue = { canonicalLines: [], qboInvoiceLines: [], queue: [], queueByLineId: new Map() } as unknown as Parameters<typeof projectInventoryDisplayModel>[2];
  const base = { products: [{ id: "tire", sku: "000047", canonical_name: "FB-T-999E Tire Changer" }],
    aliases: [{ product_id: "tire", alias: "T999-E" }, { product_id: "tire", alias: "RIM-LOCK-DELUXE" }], oldErpProducts: [], displayGroupData: [],
    transactions: [{ product_id: "tire", bucket: "ON_FLOOR", delta: 7, source_type: "RECOUNT" }], containerLines: [] };
  for (const query of ["t999", "T-999E", "t999-e", "rim-lock-deluxe"]) {
    const model = projectInventoryDisplayModel(base, {}, queue, query);
    expect(model.displayRows).toHaveLength(1);
    expect(model.displayRows[0]).toMatchObject({ productId: "tire", onFloor: 7, openDemand: 0, availableNow: 7, incoming: 0 });
  }
  expect(projectInventoryDisplayModel(base, {}, queue, "T650").displayRows).toEqual([]);
});

it("keeps Dashboard and Inventory availability aligned across complete stock, demand and incoming reservations", () => {
  const products = [
    { id: "lift", sku: "LIFT", canonical_name: "Lift" },
    { id: "shadow", sku: "000001", canonical_name: "Lift" },
    { id: "free", sku: "STAND", canonical_name: "Stand" },
  ];
  const allocations = [{ source_type: "CONTAINER", container_id: "incoming", quantity: 1, allocation_status: "ALLOCATED" }];
  const line = {
    id: "open", product_id: "lift", approved_qty: 3, ordered_qty: 3, fulfilled_qty: 0,
    approval_status: "APPROVED", fulfillment_status: "UNFULFILLED", warehouse_status: "WAITING",
    fulfillment_source: "WAREHOUSE", inventory_allocations: allocations,
    shipping_orders: { id: "order", legacy_customer_name: "Customer", created_at: "2026-11-01T00:00:00Z" },
  };
  const queue = {
    canonicalLines: [line], qboInvoiceLines: [],
    queue: [{ lineId: line.id, openQty: line.ordered_qty === 3 ? 3 : 2, position: "1" }],
    queueByLineId: new Map([[line.id, { lineId: line.id, openQty: 3, position: "1", firstPaymentAt: null, invoiceDate: null, priorityDate: null, priorityDateSource: "ORDER_CREATED" }]]),
  } as unknown as Parameters<typeof projectInventoryDisplayModel>[2];
  const base = {
    products, aliases: [{ product_id: "shadow", alias: "LIFT" }], oldErpProducts: [], displayGroupData: [],
    // The late deduction must be read even when it follows the first API page.
    transactions: [
      { product_id: "lift", bucket: "ON_FLOOR", delta: 4, source_type: "RECOUNT" },
      ...Array.from({ length: 999 }, () => ({ product_id: "shadow", bucket: "ON_FLOOR", delta: 0, source_type: "ADJUSTMENT" })),
      { product_id: "lift", bucket: "ON_FLOOR", delta: -1, source_type: "SHIPMENT" },
      { product_id: "shadow", bucket: "ON_FLOOR", delta: 94, source_type: "ADJUSTMENT" },
      { product_id: "free", bucket: "ON_FLOOR", delta: 6, source_type: "RECOUNT" },
    ],
    containerLines: [{ product_id: "lift", container_id: "incoming", on_order_qty: 40, received_qty: 0,
      containers: { container_number: "266", lifecycle_status: "PRODUCTION", eta_estimated_date: "2027-01-31", eta_confirmed_date: null, port_date: null, entered_date: null } }],
  };
  const before = JSON.stringify({ base, line });
  const { displayRows } = projectInventoryDisplayModel(base, {}, queue);
  const lift = displayRows.find(row => row.sku === "LIFT")!;
  expect(lift.onFloor).toBe(3);
  expect(lift.openDemand).toBe(3);
  expect(lift.incoming).toBe(40);
  // One obligation explicitly reserves incoming supply; the other two consume floor stock.
  expect(lift.availableNow).toBe(1);
  expect(dashboardAvailabilitySummary(displayRows)).toEqual({ availableInventory: 7, lowOutOfStock: 1 });
  expect(JSON.stringify({ base, line })).toBe(before);

  const unreserved = structuredClone(line);
  unreserved.inventory_allocations = [];
  const unreservedQueue = { ...queue, canonicalLines: [unreserved] } as unknown as typeof queue;
  const second = projectInventoryDisplayModel(base, {}, unreservedQueue);
  expect(second.displayRows.find(row => row.sku === "LIFT")?.availableNow).toBe(0);
  expect(dashboardAvailabilitySummary(second.displayRows).availableInventory).toBe(6);
});

it("covers the canonical remaining quantity when the surviving local invoice line understates the obligation", () => {
  const line = {
    id: "reconciled", product_id: "jack", approved_qty: 1, ordered_qty: 1, fulfilled_qty: 0,
    approval_status: "APPROVED", fulfillment_status: "UNFULFILLED", warehouse_status: "WAITING",
    fulfillment_source: "WAREHOUSE", inventory_allocations: [],
    shipping_orders: { id: "order", created_at: "2026-08-13T00:00:00Z" },
  };
  const queue = {
    canonicalLines: [line], qboInvoiceLines: [],
    queue: [{ lineId: line.id, openQty: line.ordered_qty === 3 ? 3 : 2, position: "1" }],
    queueByLineId: new Map([[line.id, { lineId: line.id, openQty: 2, position: "1-2", firstPaymentAt: null, invoiceDate: null, priorityDate: null, priorityDateSource: "ORDER_CREATED" }]]),
  } as unknown as Parameters<typeof projectInventoryDisplayModel>[2];
  const base = {
    products: [{ id: "jack", sku: "HLCJ-6", canonical_name: "HLCJ-6 Jack" }], aliases: [], oldErpProducts: [], displayGroupData: [],
    transactions: [{ product_id: "jack", bucket: "ON_FLOOR", delta: 0, source_type: "RECOUNT" }],
    containerLines: [{ product_id: "jack", container_id: "incoming", on_order_qty: 2, received_qty: 0,
      containers: { container_number: "260", lifecycle_status: "PRODUCTION", eta_estimated_date: "2027-01-15", eta_confirmed_date: null, port_date: null, entered_date: null } }],
  };
  const before = JSON.stringify({ base, line });
  const model = projectInventoryDisplayModel(base, {}, queue);
  expect(model.coverageByLineId.get(line.id)).toMatchObject({ warehouseQty: 0, incomingQty: 2, unassignedQty: 0 });
  expect(model.coverageByLineId.get(line.id)?.allocations).toEqual([expect.objectContaining({ sourceId: "incoming", quantity: 2 })]);
  expect(JSON.stringify({ base, line })).toBe(before);
});

it("consumes one merged customer obligation once across distinct constituent invoice-line aliases", () => {
  const parent = { id: "order", source_invoice_id: "invoice", legacy_customer_name: "Customer", created_at: "2026-11-01" };
  const first = { id: "one", product_id: "jack", ordered_qty: 1, approved_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "PENDING", warehouse_status: "WAITING", inventory_allocations: [], shipping_orders: parent };
  const second = { ...first, id: "two" };
  const merged = { lineId: "one", openQty: 2, position: "1-2" };
  const queue = { canonicalLines: [first, second], qboInvoiceLines: [], queue: [merged], queueByLineId: new Map([["one", merged], ["two", merged]]) } as unknown as Parameters<typeof projectInventoryDisplayModel>[2];
  const base = { products: [{ id: "jack", sku: "JACK", canonical_name: "Jack" }], aliases: [], oldErpProducts: [], displayGroupData: [], transactions: [{product_id:"jack",bucket:"ON_FLOOR",delta:1,source_type:"RECOUNT"}], containerLines: [{ product_id:"jack",container_id:"incoming",on_order_qty:1,received_qty:0,containers:{container_number:"260",lifecycle_status:"PRODUCTION",eta_confirmed_date:null,eta_estimated_date:null,port_date:null,entered_date:null} }] };
  const model = projectInventoryDisplayModel(base, {}, queue);
  expect(model.coverageByLineId.get("one")).toMatchObject({warehouseQty:1,incomingQty:1,unassignedQty:0});
  expect(model.coverageByLineId.get("two")).toBe(model.coverageByLineId.get("one"));
  expect(model.coverageByProduct.get("JACK")?.demand).toHaveLength(1);
  expect(model.displayRows[0].openDemand).toBe(2);
  expect(model.displayRows[0].customerQueue).toEqual([expect.objectContaining({ openQty: 2 })]);
});

it("keeps confirmed port arrival separate from ETA in incoming details and customer forecasts", () => {
  const line = { id: "open", product_id: "lift", approved_qty: 1, ordered_qty: 1, fulfilled_qty: 0, approval_status: "APPROVED", fulfillment_status: "UNFULFILLED", warehouse_status: "WAITING", fulfillment_source: "WAREHOUSE", inventory_allocations: [], shipping_orders: { id: "order", created_at: "2026-11-01" } };
  const entry = { lineId: "open", openQty: 1, position: "1" };
  const queue = { canonicalLines: [line], qboInvoiceLines: [], queue: [entry], queueByLineId: new Map([["open", entry]]) } as unknown as Parameters<typeof projectInventoryDisplayModel>[2];
  const base = { products: [{ id: "lift", sku: "LIFT", canonical_name: "Lift" }], aliases: [], oldErpProducts: [], displayGroupData: [], transactions: [], containerLines: [{ product_id: "lift", container_id: "incoming", on_order_qty: 1, received_qty: 0, containers: { container_number: "256", lifecycle_status: "INBOUND", eta_estimated_date: null, eta_confirmed_date: null, port_date: "2026-12-06", entered_date: null } }] };
  const model = projectInventoryDisplayModel(base, {}, queue);
  const incoming = model.displayRows.find(row => row.sku === "LIFT")!.incomingContainers[0];
  expect(incoming.eta).not.toContain("Dec 6");
  expect(model.coverageByLineId.get("open")?.allocations[0].etaDate).toBeNull();
});

it("does not resurrect shipped sibling quantities from a repeated invoice product total", () => {
  const parent = { id: "order", source_invoice_id: "invoice", legacy_customer_name: "Customer" };
  // Two of four units shipped on a separate QBO line, which is correctly absent
  // from the canonical open queue. The surviving line carries the other two.
  const line = { id: "remaining", product_id: "lift", qbo_invoice_line_id: "open-qbo",
    ordered_qty: 2, approved_qty: 2, canonical_obligation_qty: 2, fulfilled_qty: 0,
    approval_status: "APPROVED", fulfillment_status: "PENDING", warehouse_status: "WAITING",
    inventory_allocations: [], shipping_orders: parent };
  const entry = { lineId: line.id, openQty: 2, position: "1-2" };
  const queue = { canonicalLines: [line], queue: [entry], queueByLineId: new Map([[line.id, entry]]),
    qboInvoiceLines: ["shipped-qbo", "open-qbo"].map(id => ({ id, qbo_invoice_id: "invoice", product_id: "lift", ordered_qty: 2, qbo_sku: "LIFT" }))
  } as unknown as Parameters<typeof projectInventoryDisplayModel>[2];
  const base = { products: [{ id: "lift", sku: "LIFT", canonical_name: "Lift" }], aliases: [], oldErpProducts: [], displayGroupData: [],
    transactions: [{ product_id: "lift", bucket: "ON_FLOOR", delta: 3, source_type: "RECOUNT" }], containerLines: [] };
  const before = JSON.stringify({ base, line });
  const model = projectInventoryDisplayModel(base, {}, queue);
  expect(model.displayRows[0]).toMatchObject({ onFloor: 3, openDemand: 2, availableNow: 1, backorderedNow: 0 });
  expect(model.displayRows[0].customerQueue).toEqual([expect.objectContaining({ openQty: 2, invoiceOrderedQty: 4 })]);
  expect(model.coverageByLineId.get(line.id)).toMatchObject({ warehouseQty: 2, incomingQty: 0 });
  expect(JSON.stringify({ base, line })).toBe(before);
});
