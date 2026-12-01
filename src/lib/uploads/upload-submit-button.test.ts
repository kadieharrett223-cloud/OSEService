import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({ pending: false }));
vi.mock("react-dom", () => ({ useFormStatus: () => state }));
import { UploadSubmitButton } from "@/app/(protected)/upload-submit-button";
it("shows upload progress and prevents double submission until the action completes", () => {
  state.pending = true;
  const html = renderToStaticMarkup(createElement(UploadSubmitButton));
  expect(html).toContain('disabled=""');
  expect(html).toContain("Uploading…");
  expect(html).toContain('role="status"');
  state.pending = false;
  const idle = renderToStaticMarkup(createElement(UploadSubmitButton));
  expect(idle).not.toContain('disabled=""');
  expect(idle).toContain("Upload Files");
});
