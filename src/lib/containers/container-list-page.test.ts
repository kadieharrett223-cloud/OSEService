import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>> }));
vi.mock("@/lib/auth", () => ({ requireUser: async () => ({ id: "user" }) }));
vi.mock("@/app/(protected)/containers/actions", () => ({ createContainerAction: vi.fn() }));
vi.mock("@/app/(protected)/containers/add-container-modal", () => ({ AddContainerModal: () => null }));
vi.mock("@/lib/containers/product-options", () => ({ loadContainerProductOptions: async () => [] }));
vi.mock("@/lib/supabase/admin", () => ({
  getSupabaseAdmin: () => ({ from: () => ({ select: () => ({ in: () => ({
    order: async () => ({ data: state.rows, error: null }),
  }) }) }) }),
}));
import ContainersPage from "@/app/(protected)/containers/page";

function container(number: string, lifecycle: string) {
  return { id: `container-${number}`, container_number: number, lifecycle_status: lifecycle,
    supplier: "Supplier", entered_date: "2026-08-01", eta_confirmed_date: null,
    eta_estimated_date: null, container_lines: [] };
}

afterEach(() => vi.unstubAllGlobals());

it("shows incoming containers only in Active and every received container once at the bottom", async () => {
  vi.stubGlobal("React", React);
  const received = Array.from({ length: 8 }, (_, index) => container(String(230 + index), "RECEIVED"));
  state.rows = [container("260", "PRODUCTION"), ...received, container("267", "ORDERED"), container("256", "INBOUND")];
  const html = renderToStaticMarkup(await ContainersPage({ searchParams: Promise.resolve({}) }));
  const active = html.slice(html.indexOf("Active Containers"), html.indexOf("Received Containers"));
  const history = html.slice(html.indexOf("Received Containers"));
  for (const row of received) {
    expect(active).not.toContain(`/containers/${row.id}`);
    expect(history.split(`/containers/${row.id}`)).toHaveLength(2);
  }
  for (const number of ["260", "267", "256"]) {
    expect(active).toContain(`/containers/container-${number}`);
    expect(history).not.toContain(`/containers/container-${number}`);
  }
});

it("shows the empty active state when all containers have been received", async () => {
  vi.stubGlobal("React", React);
  state.rows = [container("230", "RECEIVED")];
  const html = renderToStaticMarkup(await ContainersPage({ searchParams: Promise.resolve({}) }));
  expect(html).toContain("No active containers are available yet");
  expect(html).toContain('/containers/container-230');
});
