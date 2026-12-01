"use client";

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { attachmentBatchError, prepareAttachment } from "@/lib/uploads/prepare-photo";

type SelectedFile = { id: string; file: File; previewUrl: string | null };
const formatBytes = (n: number) => n < 1024 * 1024 ? (n / 1024).toFixed(0) + " KB" : (n / 1024 / 1024).toFixed(1) + " MB";

export function AttachmentDropzone({ uploadedBy }: { uploadedBy: string }) {
  const input = useRef<HTMLInputElement>(null);
  const camera = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const selectedRef = useRef<SelectedFile[]>([]);
  const busyRef = useRef(false);
  const errorRef = useRef<string | null>(null);
  const [selected, setSelected] = useState<SelectedFile[]>([]);
  const [preparing, setPreparing] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);

  function showError(message: string | null) {
    errorRef.current = message;
    setSelectionError(message);
  }
  function commit(next: SelectedFile[]) {
    selectedRef.current = next;
    setSelected(next);
  }

  // FormData is authoritative: camera files must not depend on assigning a
  // synthetic FileList, which can fail on mobile browsers.
  useEffect(() => {
    const form = root.current?.closest("form");
    if (!form) return;
    const attach = (event: FormDataEvent) => {
      event.formData.delete("attachments");
      for (const item of selectedRef.current) event.formData.append("attachments", item.file, item.file.name);
    };
    const guard = (event: SubmitEvent) => {
      if (busyRef.current || errorRef.current) {
        event.preventDefault();
        root.current?.querySelector<HTMLElement>('[role="alert"], [role="status"]')?.focus();
      }
    };
    const reset = () => {
      selectedRef.current.forEach(item => { if (item.previewUrl) URL.revokeObjectURL(item.previewUrl); });
      commit([]);
      showError(null);
    };
    form.addEventListener("formdata", attach);
    form.addEventListener("submit", guard, true);
    form.addEventListener("reset", reset);
    return () => {
      form.removeEventListener("formdata", attach);
      form.removeEventListener("submit", guard, true);
      form.removeEventListener("reset", reset);
      selectedRef.current.forEach(item => { if (item.previewUrl) URL.revokeObjectURL(item.previewUrl); });
    };
  }, []);

  async function addFiles(files: File[]) {
    if (!files.length || busyRef.current) return;
    busyRef.current = true;
    setPreparing(true);
    showError(null);
    try {
      const prepared: File[] = [];
      for (const file of files) prepared.push(await prepareAttachment(file));
      const nextFiles = [...selectedRef.current.map(item => item.file), ...prepared];
      const error = attachmentBatchError(nextFiles);
      if (error) throw new Error(error);
      const incoming = prepared.map(file => ({
        id: crypto.randomUUID(),
        file,
        previewUrl: /^image\/(jpeg|png|webp|gif)$/i.test(file.type) ? URL.createObjectURL(file) : null,
      }));
      commit([...selectedRef.current, ...incoming]);
    } catch (error) {
      showError(error instanceof Error ? error.message : "The photo could not be prepared. Please try again.");
    } finally {
      busyRef.current = false;
      setPreparing(false);
    }
  }
  function onInputChange(event: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value = "";
    void addFiles(files);
  }
  function remove(id: string) {
    const item = selectedRef.current.find(item => item.id === id);
    if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
    commit(selectedRef.current.filter(item => item.id !== id));
    showError(null);
  }

  return <div ref={root} className="space-y-3">
    <input ref={input} type="file" name="attachments" className="sr-only" aria-label="Choose attachments" accept="image/*,.heic,.pdf,video/mp4" multiple onChange={onInputChange} />
    <input ref={camera} type="file" className="sr-only" aria-label="Take a photo" accept="image/*" capture="environment" onChange={onInputChange} />
    <div className={"rounded-xl border border-dashed p-4 text-center " + (dragActive ? "border-red-500 bg-red-50" : "border-slate-300 bg-slate-50")}
      onDragOver={event => { event.preventDefault(); setDragActive(true); }}
      onDragLeave={() => setDragActive(false)}
      onDrop={event => { event.preventDefault(); setDragActive(false); void addFiles(Array.from(event.dataTransfer.files)); }}>
      <p className="mb-3 text-sm font-semibold text-slate-700">Add photos or documents</p>
      <div className="flex flex-wrap justify-center gap-2">
        <button type="button" className="btn-secondary min-h-11" disabled={preparing} onClick={() => camera.current?.click()}>Take photo</button>
        <button type="button" className="btn-secondary min-h-11" disabled={preparing} onClick={() => input.current?.click()}>Choose files</button>
      </div>
      <p className="mt-3 text-xs text-slate-600">Large photos are resized for upload. JPG, PNG, HEIC, PDF or MP4 · 3.8 MB per batch.</p>
    </div>
    {preparing ? <p role="status" tabIndex={-1} className="rounded-lg bg-blue-50 p-3 text-sm text-blue-900">Preparing photo… Please wait before uploading.</p> : null}
    {selectionError ? <div role="alert" tabIndex={-1} className="rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-900">
      <p>{selectionError}</p>
      <button type="button" className="mt-2 min-h-11 font-semibold underline" onClick={() => showError(null)}>Dismiss and keep previous selection</button>
    </div> : null}
    {selected.length ? <div className="space-y-3 rounded-lg border border-slate-200 p-3">
      <p role="status" className="text-sm font-semibold">{selected.length} file(s) ready. Tap Upload Files below to save.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        {selected.map(item => <div key={item.id} className="min-w-0 rounded-lg border border-slate-200 p-2">
          {item.previewUrl ? <img src={item.previewUrl} alt={item.file.name} className="mb-2 h-28 w-full rounded object-contain" /> : null}
          <p className="break-all text-sm font-medium">{item.file.name}</p>
          <p className="text-xs text-slate-600">{formatBytes(item.file.size)} · {uploadedBy}</p>
          <button type="button" disabled={preparing} className="mt-1 min-h-11 text-sm font-semibold text-red-800" onClick={() => remove(item.id)}>Remove file</button>
        </div>)}
      </div>
    </div> : null}
  </div>;
}
