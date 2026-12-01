import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { attachmentBatchError, prepareAttachment } from "./prepare-photo";

let canvas: { width: number; height: number; getContext: ReturnType<typeof vi.fn>; toBlob: ReturnType<typeof vi.fn> };
beforeEach(() => {
  canvas = { width: 0, height: 0, getContext: vi.fn(() => ({ fillStyle: "", fillRect: vi.fn(), drawImage: vi.fn() })), toBlob: vi.fn((done: (b: Blob) => void) => done(new Blob([new Uint8Array(400_000)]))) };
  vi.stubGlobal("document", { createElement: () => canvas });
  vi.stubGlobal("Image", class {
    naturalWidth = 6000; naturalHeight = 4000;
    onload: (() => void) | null = null;
    set src(_: string) { queueMicrotask(() => this.onload?.()); }
  });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:photo-test");
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it("resizes a full-resolution camera photo below the action limit and releases its source URL", async () => {
  const photo = new File([new Uint8Array(8_000_000)], "camera.JPG", { type: "image/jpeg" });
  const result = await prepareAttachment(photo);
  expect(result.name).toBe("camera.jpg");
  expect(result.type).toBe("image/jpeg");
  expect(result.size).toBe(400_000);
  expect([canvas.width, canvas.height]).toEqual([2048, 1365]);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:photo-test");
});
it("leaves a small photo or document intact", async () => {
  for (const file of [new File(["image"], "small.jpg", { type: "image/jpeg" }), new File(["pdf"], "bol.pdf", { type: "application/pdf" })]) {
    expect(await prepareAttachment(file)).toBe(file);
  }
  expect(URL.createObjectURL).not.toHaveBeenCalled();
});
it("tries smaller dimensions when a detailed photo still encodes too large", async () => {
  canvas.toBlob.mockImplementationOnce(done => done(new Blob([new Uint8Array(1_400_000)])));
  await prepareAttachment(new File([new Uint8Array(4_000_000)], "photo.png", { type: "image/png" }));
  expect(canvas.width).toBe(1600);
  expect(canvas.toBlob).toHaveBeenCalledTimes(2);
});
it("turns a photo decode failure into an actionable error and still releases resources", async () => {
  vi.stubGlobal("Image", class { onerror: (() => void) | null = null; set src(_: string) { queueMicrotask(() => this.onerror?.()); } });
  await expect(prepareAttachment(new File([new Uint8Array(5_000_000)], "camera.jpg", { type: "image/jpeg" }))).rejects.toThrow("could not be opened");
  expect(URL.revokeObjectURL).toHaveBeenCalled();
});
it("keeps a small HEIC upload when the browser cannot preview HEIC", async () => {
  vi.stubGlobal("Image", class { onerror: (() => void) | null = null; set src(_: string) { queueMicrotask(() => this.onerror?.()); } });
  const file = new File(["heic"], "camera.heic", { type: "image/heic" });
  expect(await prepareAttachment(file)).toBe(file);
});
it("checks the whole batch, not just each file", () => {
  const file = () => new File([new Uint8Array(2_000_000)], "document.pdf");
  expect(attachmentBatchError([file()])).toBeNull();
  expect(attachmentBatchError([file(), file()])).toContain("separate batch");
});
