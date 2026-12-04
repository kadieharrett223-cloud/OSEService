"use server";

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { loadContainerReceipt, UNPLANNED_RECEIPT_REF } from "@/lib/containers/container-coverage";
import { computeCoverage } from "@/lib/containers/coverage-math";
import { revalidateOrdersProjection } from "@/lib/orders/orders-projection-cache";
import { getSupabaseAdmin } from "@/lib/supabase/admin";
import { validateContainerProductRows } from "@/lib/containers/product-selection";
import { loadContainerProductOptions } from "@/lib/containers/product-options";

function emptyToNull(value: FormDataEntryValue | null) {
  const raw = String(value ?? "").trim();
  return raw ? raw : null;
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

export async function createContainerAction(formData: FormData) {
  await requireUser();
  const supabase = getSupabaseAdmin();

  const containerNumber = String(formData.get("container_number") ?? "").trim();
  if (!containerNumber) {
    redirect("/containers?error=Container+number+is+required");
  }

  const supplier = emptyToNull(formData.get("supplier"));
  const orderDate = emptyToNull(formData.get("order_date"));
  const enteredDate = emptyToNull(formData.get("entered_date")) ?? orderDate;
  const depositAmount = emptyToNull(formData.get("deposit_amount"));
  const depositDate = emptyToNull(formData.get("deposit_date"));
  const finalPaymentAmount = emptyToNull(formData.get("final_payment_amount"));
  const finalPaymentDate = emptyToNull(formData.get("final_payment_date"));
  const remainingBalance = emptyToNull(formData.get("remaining_balance"));
  const paymentStatus = emptyToNull(formData.get("payment_status")) ?? "Pending";
  const lifecycleStatus = emptyToNull(formData.get("lifecycle_status")) ?? "ORDERED";
  const trackingNumber = emptyToNull(formData.get("tracking_number"));
  const etaEstimatedDate = emptyToNull(formData.get(formData.has("eta_date") ? "eta_date" : "eta_estimated_date"));
  const etaConfirmedDate = formData.has("eta_date") ? null : emptyToNull(formData.get("eta_confirmed_date"));
  const notes = emptyToNull(formData.get("notes"));

  // Validate every catalog identity before creating anything. A typo must
  // never create a new product or silently omit part of the manifest.
  let selectedLines: Array<{ productId: string; qty: number }>;
  try {
    selectedLines = validateContainerProductRows(formData, await loadContainerProductOptions());
  } catch (error) {
    redirect(`/containers?error=${encodeURIComponent(error instanceof Error ? error.message : "Invalid products")}`);
  }

  const { data: container, error: containerError } = await supabase
    .from("containers")
    .insert({
      container_number: containerNumber,
      supplier,
      order_date: orderDate,
      entered_date: enteredDate,
      deposit_amount: depositAmount ? Number(depositAmount) : null,
      deposit_date: depositDate,
      final_payment_amount: finalPaymentAmount ? Number(finalPaymentAmount) : null,
      final_payment_date: finalPaymentDate,
      remaining_balance: remainingBalance ? Number(remainingBalance) : null,
      payment_status: paymentStatus,
      lifecycle_status: lifecycleStatus,
      tracking_number: trackingNumber,
      port_date: emptyToNull(formData.get("port_date")),
      warehouse_arrival_date: emptyToNull(formData.get("warehouse_arrival_date")),
      eta_estimated_date: etaEstimatedDate,
      eta_confirmed_date: etaConfirmedDate,
      notes,
    })
    .select("id")
    .single();

  if (containerError || !container?.id) {
    // A repeated submission can arrive after the first save committed. Open
    // that record without replaying its manifest or overwriting its fields.
    if (containerError?.code === "23505") {
      const { data: existing, error: lookupError } = await supabase
        .from("containers").select("id").eq("container_number", containerNumber).maybeSingle();
      if (!lookupError && existing?.id) {
        revalidatePath("/containers");
        redirect(`/containers/${existing.id}?success=${encodeURIComponent(`Container ${containerNumber} already exists. Showing the saved container; this submission made no changes.`)}`);
      }
    }
    console.error("Container save could not be confirmed", { containerNumber, code: containerError?.code ?? "NO_RESULT" });
    redirect(`/containers?error=${encodeURIComponent(`Could not confirm the save for container ${containerNumber}. Check the Containers list before trying again.`)}`);
  }

  if (selectedLines.length > 0) {
    const { error: manifestError } = await supabase.from("container_lines").insert(selectedLines.map(line => ({
      container_id: container.id, product_id: line.productId,
      ordered_qty: line.qty, received_qty: 0, on_order_qty: line.qty,
    })));
    if (manifestError) {
      // Only this newly-created empty container is eligible for cleanup.
      const { error: cleanupError } = await supabase.from("containers").delete().eq("id", container.id);
      redirect(`/containers?error=${encodeURIComponent(cleanupError
        ? "Manifest could not be saved; an empty container remains. Do not recreate it—review the saved container."
        : "Manifest could not be saved. No container was created. Please retry.")}`);
    }
  }

  revalidateOrdersProjection();
  revalidatePath("/inventory");
  revalidatePath("/containers");
  redirect(`/containers/${container.id}?success=Container+added`);
}

type ReceiptEntry = {
  containerLineId: string | null;
  productId: string;
  receivedQty: number;
  note: string;
};

type ManifestLineEntry = {
  id: string;
  plannedQty: number;
};

type ManifestAddition = {
  productId: string;
  plannedQty: number;
};

type ManifestPayload = {
  lines: ManifestLineEntry[];
  additions: ManifestAddition[];
  notes: string | null;
};

function parseManifestPayload(raw: string): ManifestPayload | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!Array.isArray(parsed.lines) || !Array.isArray(parsed.additions)) return null;

    const lines = parsed.lines.map((entry) => {
      const value = entry as Record<string, unknown>;
      const plannedQty = Number(value.plannedQty);
      if (typeof value.id !== "string" || !isUuid(value.id) || !Number.isFinite(plannedQty) || plannedQty < 0) return null;
      return { id: value.id, plannedQty: Math.floor(plannedQty) } satisfies ManifestLineEntry;
    });
    const additions = parsed.additions.map((entry) => {
      const value = entry as Record<string, unknown>;
      const plannedQty = Number(value.plannedQty);
      if (typeof value.productId !== "string" || !isUuid(value.productId) || !Number.isFinite(plannedQty) || plannedQty <= 0) return null;
      return { productId: value.productId, plannedQty: Math.floor(plannedQty) } satisfies ManifestAddition;
    });
    if (lines.some((entry) => !entry) || additions.some((entry) => !entry)) return null;

    return {
      lines: lines.filter((entry): entry is ManifestLineEntry => Boolean(entry)),
      additions: additions.filter((entry): entry is ManifestAddition => Boolean(entry)),
      notes: typeof parsed.notes === "string" ? parsed.notes.trim().slice(0, 4000) || null : null,
    };
  } catch {
    return null;
  }
}

/**
 * Updates the planned incoming manifest only. Receipt and inventory writes intentionally live
 * exclusively in receiveContainerAction, so an order correction can never add floor stock.
 */
export async function updateContainerManifestAction(formData: FormData) {
  await requireUser();
  const supabase = getSupabaseAdmin();

  const containerId = String(formData.get("container_id") ?? "").trim();
  if (!isUuid(containerId)) {
    redirect("/containers?error=Invalid+container");
  }

  const payload = parseManifestPayload(String(formData.get("manifest_payload") ?? ""));
  if (!payload) {
    redirect(`/containers/${containerId}?error=${encodeURIComponent("The container manifest could not be read. Please try again.")}`);
  }

  const [{ data: container, error: containerError }, { data: lineRows, error: lineError }] = await Promise.all([
    supabase.from("containers").select("id, lifecycle_status").eq("id", containerId).maybeSingle(),
    supabase.from("container_lines").select("id, product_id, received_qty").eq("container_id", containerId),
  ]);

  if (containerError || !container) {
    redirect("/containers?error=Container+not+found");
  }
  if (String((container as { lifecycle_status: string | null }).lifecycle_status ?? "").toUpperCase() === "RECEIVED") {
    redirect(`/containers/${containerId}?error=${encodeURIComponent("Received containers are locked so their receipt history and inventory remain accurate.")}`);
  }
  if (lineError) {
    redirect(`/containers/${containerId}?error=${encodeURIComponent("Could not load the current container manifest.")}`);
  }

  const existingLines = (lineRows ?? []) as Array<{ id: string; product_id: string | null; received_qty: number | null }>;
  const existingById = new Map(existingLines.map((line) => [line.id, line]));
  const submittedIds = new Set(payload.lines.map((line) => line.id));
  const submittedProductIds = new Set(payload.additions.map((line) => line.productId));

  if (submittedIds.size !== payload.lines.length || submittedProductIds.size !== payload.additions.length) {
    redirect(`/containers/${containerId}?error=${encodeURIComponent("Each manifest line can only be submitted once.")}`);
  }
  if (payload.lines.some((line) => !existingById.has(line.id))) {
    redirect(`/containers/${containerId}?error=${encodeURIComponent("This container changed in another session. Reload and try again.")}`);
  }
  if (payload.additions.some((line) => existingLines.some((existing) => existing.product_id === line.productId))) {
    redirect(`/containers/${containerId}?error=${encodeURIComponent("That product is already on this container. Edit its existing planned quantity instead.")}`);
  }
  if (existingLines.some((line) => Number(line.received_qty ?? 0) > 0)) {
    redirect(`/containers/${containerId}?error=${encodeURIComponent("This container has received quantities and is locked for manifest edits.")}`);
  }

  if (payload.additions.length > 0) {
    try {
      const allowed = new Set((await loadContainerProductOptions()).map(p => p.id));
      if (payload.additions.some(line => !allowed.has(line.productId))) {
        throw new Error("Select an existing inventory product. Reload and try again.");
      }
    } catch (error) {
      redirect(`/containers/${containerId}?error=${encodeURIComponent(error instanceof Error ? error.message : "Unable to validate products.")}`);
    }
  }

  for (const existing of existingLines) {
    const requested = payload.lines.find((line) => line.id === existing.id);
    const plannedQty = requested?.plannedQty ?? 0;
    if (plannedQty === 0) {
      const { error: deleteError } = await supabase.from("container_lines").delete().eq("id", existing.id).eq("container_id", containerId);
      if (deleteError) redirect(`/containers/${containerId}?error=${encodeURIComponent(deleteError.message)}`);
      continue;
    }
    const { error: updateError } = await supabase
      .from("container_lines")
      .update({ ordered_qty: 0, on_order_qty: plannedQty, received_qty: 0 })
      .eq("id", existing.id)
      .eq("container_id", containerId);
    if (updateError) redirect(`/containers/${containerId}?error=${encodeURIComponent(updateError.message)}`);
  }

  if (payload.additions.length > 0) {
    const { error: insertError } = await supabase.from("container_lines").insert(
      payload.additions.map((line) => ({
        container_id: containerId,
        product_id: line.productId,
        ordered_qty: 0,
        on_order_qty: line.plannedQty,
        received_qty: 0,
        product_mapping_status: "MAPPED",
        source_line_ref: "MANUAL_MANIFEST_EDIT",
      })),
    );
    if (insertError) redirect(`/containers/${containerId}?error=${encodeURIComponent(insertError.message)}`);
  }

  const { error: notesError } = await supabase.from("containers").update({ notes: payload.notes }).eq("id", containerId);
  if (notesError) redirect(`/containers/${containerId}?error=${encodeURIComponent(notesError.message)}`);

  await supabase.from("audit_log").insert({
    entity_type: "container",
    entity_id: containerId,
    action: "CONTAINER_MANIFEST_UPDATED",
    details: { planned_line_count: payload.lines.filter((line) => line.plannedQty > 0).length + payload.additions.length },
  });

  revalidatePath("/containers");
  revalidatePath(`/containers/${containerId}`);
  revalidatePath("/inventory");
  revalidateOrdersProjection();
  revalidatePath("/orders");
  revalidatePath("/order-queue");

  redirect(`/containers/${containerId}?success=${encodeURIComponent("Container manifest updated. No inventory was received or changed.")}`);
}

function parseReceiptPayload(raw: string): ReceiptEntry[] {
  try {
    const parsed = JSON.parse(raw) as { entries?: unknown };
    if (!Array.isArray(parsed.entries)) return [];

    return parsed.entries
      .map((entry) => {
        const value = entry as Record<string, unknown>;
        const productId = typeof value.productId === "string" ? value.productId : "";
        const receivedQty = Number(value.receivedQty);
        if (!isUuid(productId) || !Number.isFinite(receivedQty) || receivedQty < 0) return null;

        return {
          containerLineId: typeof value.containerLineId === "string" && isUuid(value.containerLineId) ? value.containerLineId : null,
          productId,
          receivedQty: Math.floor(receivedQty),
          note: typeof value.note === "string" ? value.note.trim().slice(0, 500) : "",
        } satisfies ReceiptEntry;
      })
      .filter((entry): entry is ReceiptEntry => Boolean(entry));
  } catch {
    return [];
  }
}

/**
 * Records what physically arrived. Planned quantities never create inventory; only the counts
 * entered here do. Re-running is safe: the container status guard and the unique inventory event
 * key prevent double-adding stock.
 */
export async function receiveContainerAction(formData: FormData) {
  await requireUser();
  const supabase = getSupabaseAdmin();

  const containerId = String(formData.get("container_id") ?? "").trim();
  const containerNumber = String(formData.get("container_number") ?? "").trim();
  if (!containerId || !isUuid(containerId)) {
    redirect("/containers?error=Invalid+container+reference");
  }

  const entries = parseReceiptPayload(String(formData.get("receipt_payload") ?? ""));
  if (entries.length === 0) {
    redirect(`/containers/${containerId}?error=${encodeURIComponent("Enter at least one received quantity before confirming.")}`);
  }

  const { data: container, error: containerError } = await supabase
    .from("containers")
    .select("id, lifecycle_status")
    .eq("id", containerId)
    .maybeSingle();

  if (containerError || !container) {
    redirect("/containers?error=Container+not+found");
  }

  if (String((container as { lifecycle_status: string | null }).lifecycle_status ?? "").toUpperCase() === "RECEIVED") {
    redirect(`/containers/${containerId}?success=${encodeURIComponent("This container was already received. Inventory was not changed.")}`);
  }

  // Demand is read before any writes so coverage is computed against the counts being confirmed.
  const receipt = await loadContainerReceipt(supabase, containerId);
  const existingLineByProduct = new Map(receipt.lines.map((line) => [line.productId, line]));

  const actualByProduct = new Map<string, number>();
  const noteByProduct = new Map<string, string>();
  for (const entry of entries) {
    actualByProduct.set(entry.productId, (actualByProduct.get(entry.productId) ?? 0) + entry.receivedQty);
    if (entry.note) noteByProduct.set(entry.productId, entry.note);
  }

  for (const entry of entries) {
    const existing = entry.containerLineId
      ? receipt.lines.find((line) => line.id === entry.containerLineId)
      : existingLineByProduct.get(entry.productId);

    if (existing) {
      const totalForProduct = actualByProduct.get(entry.productId) ?? entry.receivedQty;
      const { error: updateError } = await supabase
        .from("container_lines")
        .update({ received_qty: totalForProduct })
        .eq("id", existing.id);

      if (updateError) {
        redirect(`/containers/${containerId}?error=${encodeURIComponent(updateError.message)}`);
      }
      continue;
    }

    // Unplanned arrivals are kept separate from the planned manifest: expected stays zero.
    const { error: insertError } = await supabase.from("container_lines").insert({
      container_id: containerId,
      product_id: entry.productId,
      ordered_qty: 0,
      on_order_qty: 0,
      received_qty: entry.receivedQty,
      source_line_ref: UNPLANNED_RECEIPT_REF,
    });

    if (insertError) {
      redirect(`/containers/${containerId}?error=${encodeURIComponent(insertError.message)}`);
    }
  }

  // Inventory comes from actual counts only.
  for (const [productId, receivedQty] of actualByProduct.entries()) {
    if (receivedQty <= 0) continue;

    const { data: existingRows } = await supabase
      .from("inventory_transactions")
      .select("delta")
      .eq("product_id", productId)
      .eq("bucket", "ON_FLOOR");

    const beforeQty = (existingRows ?? []).reduce((sum, row) => sum + Number((row as { delta: number | null }).delta ?? 0), 0);

    const { error: inventoryError } = await supabase.from("inventory_transactions").insert({
      product_id: productId,
      bucket: "ON_FLOOR",
      delta: receivedQty,
      before_qty: beforeQty,
      after_qty: beforeQty + receivedQty,
      reason: `Container ${containerNumber || "receipt"} received`,
      source_type: "CONTAINER_RECEIVED",
      source_event_key: `CONTAINER_RECEIVED:${containerId}:${productId}`,
      container_id: containerId,
    });

    // A duplicate event key means this receipt already added the stock; anything else is a real failure.
    if (inventoryError && inventoryError.code !== "23505") {
      redirect(`/containers/${containerId}?error=${encodeURIComponent(inventoryError.message)}`);
    }
  }

  const coverage = computeCoverage(receipt.demandByProduct, Object.fromEntries(actualByProduct));
  const coveredLineIds = new Set<string>();
  const orderTimelineSkuMap = new Map<string, Set<string>>();

  for (const row of coverage.rows) {
    if (!row.willMarkInWarehouse) continue;
    coveredLineIds.add(row.lineId);
    if (!row.orderId) continue;
    const skuSet = orderTimelineSkuMap.get(row.orderId) ?? new Set<string>();
    skuSet.add(row.sku);
    orderTimelineSkuMap.set(row.orderId, skuSet);
  }

  const waitingLineCount = coverage.rows.filter((row) => !row.willMarkInWarehouse).length;

  // Receiving stock never sets warehouse_status: "In Warehouse" is a manual instruction to prepare an order for shipment.
  for (const [orderId, skuSet] of orderTimelineSkuMap.entries()) {
    const skuSummary = Array.from(skuSet).join(", ");
    await supabase.from("audit_log").insert({
      entity_type: "shipping_order",
      entity_id: orderId,
      action: "CONTAINER_INVENTORY_RECEIVED",
      details: {
        container_id: containerId,
        container_number: containerNumber || null,
        message: `Container ${containerNumber || "(unknown)"} received - ${skuSummary} stock is now available for this order`,
      },
    });
  }

  // Permanent reconciliation record of the variance.
  const variance = Array.from(actualByProduct.entries()).map(([productId, actualQty]) => {
    const planned = existingLineByProduct.get(productId);
    const expectedQty = planned?.expectedQty ?? 0;
    return {
      product_id: productId,
      sku: planned?.sku ?? null,
      expected_qty: expectedQty,
      received_qty: actualQty,
      difference: actualQty - expectedQty,
      unplanned: !planned,
      note: noteByProduct.get(productId) ?? null,
    };
  });

  const expectedTotal = receipt.lines.reduce((sum, line) => sum + line.expectedQty, 0);
  const actualTotal = Array.from(actualByProduct.values()).reduce((sum, qty) => sum + qty, 0);
  const shortTotal = variance.reduce((sum, row) => sum + Math.max(0, row.expected_qty - row.received_qty), 0);
  const extraTotal = variance.reduce((sum, row) => sum + Math.max(0, row.received_qty - row.expected_qty), 0);

  await supabase.from("audit_log").insert({
    entity_type: "container",
    entity_id: containerId,
    action: "CONTAINER_RECEIPT_RECONCILED",
    details: {
      container_number: containerNumber || null,
      expected_units: expectedTotal,
      actual_units: actualTotal,
      short_units: shortTotal,
      extra_units: extraTotal,
      line_count_covered: coveredLineIds.size,
      line_count_waiting: waitingLineCount,
      variance,
    },
  });

  const { error: containerUpdateError } = await supabase
    .from("containers")
    .update({ lifecycle_status: "RECEIVED" })
    .eq("id", containerId);

  if (containerUpdateError) {
    redirect(`/containers/${containerId}?error=${encodeURIComponent(containerUpdateError.message)}`);
  }

  revalidatePath("/containers");
  revalidatePath(`/containers/${containerId}`);
  revalidatePath("/inventory");
  revalidateOrdersProjection();
  revalidatePath("/orders");
  revalidatePath("/order-queue");
  revalidatePath("/my-sales");

  redirect(
    `/containers/${containerId}?success=${encodeURIComponent(
      `Receipt recorded. ${actualTotal} unit(s) added to On Floor. ${coveredLineIds.size} order line(s) now have stock available, ${waitingLineCount} still waiting.`,
    )}`,
  );
}

export async function updateContainerArrivalDatesAction(formData: FormData) {
  await requireUser();
  const supabase = getSupabaseAdmin();

  const containerId = String(formData.get("container_id") ?? "").trim();
  if (!isUuid(containerId)) {
    redirect("/containers?error=Invalid+container");
  }

  const portDate = emptyToNull(formData.get("port_date"));
  const warehouseDate = emptyToNull(formData.get("warehouse_arrival_date"));
  const etaConfirmedDate = formData.has("eta_date") ? null : emptyToNull(formData.get("eta_confirmed_date"));
  const etaEstimatedDate = emptyToNull(formData.get(formData.has("eta_date") ? "eta_date" : "eta_estimated_date"));

  for (const value of [portDate, warehouseDate, etaConfirmedDate, etaEstimatedDate]) {
    if (value && Number.isNaN(new Date(value).getTime())) {
      redirect(`/containers/${containerId}?error=${encodeURIComponent("Enter a valid date.")}`);
    }
  }

  const { error } = await supabase
    .from("containers")
    .update({
      ...(formData.has("port_date") ? { port_date: portDate } : {}),
      ...(formData.has("warehouse_arrival_date") ? { warehouse_arrival_date: warehouseDate } : {}),
      eta_confirmed_date: etaConfirmedDate,
      eta_estimated_date: etaEstimatedDate,
    })
    .eq("id", containerId);

  if (error) {
    redirect(`/containers/${containerId}?error=${encodeURIComponent("Could not update arrival dates.")}`);
  }

  revalidatePath("/containers");
  revalidatePath(`/containers/${containerId}`);
  revalidatePath("/inventory");
  revalidatePath("/dashboard");
  revalidateOrdersProjection();
  revalidatePath("/orders");

  redirect(`/containers/${containerId}?success=${encodeURIComponent("Arrival dates updated.")}`);
}

