export const MAX_UPLOAD_BATCH_BYTES = 3_800_000;
const PHOTO_TARGET_BYTES = 1_200_000;

/** Prepare camera images before they cross the server action request limit. */
export async function prepareAttachment(file: File): Promise<File> {
  const isPhoto = file.type.startsWith("image/") || /\.(jpe?g|png|webp|heic|heif)$/i.test(file.name);
  const needsConversion = isPhoto && !/\.(jpe?g|png)$/i.test(file.name);
  if (!isPhoto || (file.size <= PHOTO_TARGET_BYTES && !needsConversion)) return file;
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("This photo could not be opened. Choose a JPG photo or use Take photo again."));
      img.src = url;
    });
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("This photo is empty. Please take it again.");
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Photo preparation is unavailable. Choose a smaller JPG photo.");
    for (const edge of [2048, 1600, 1200, 800]) {
      const scale = Math.min(1, edge / Math.max(image.naturalWidth, image.naturalHeight));
      canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
      context.fillStyle = "#ffffff";
      context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/jpeg", 0.82));
      if (blob && blob.size <= PHOTO_TARGET_BYTES) {
        const name = (file.name || "photo").replace(/\.[^.]+$/, "") + ".jpg";
        return new File([blob], name, { type: "image/jpeg", lastModified: file.lastModified });
      }
    }
    throw new Error("This photo is too large to prepare. Try a smaller photo.");
  } catch (error) {
    // A browser may not decode HEIC for preview even though storage supports it.
    if (/\.heic$/i.test(file.name) && file.size <= PHOTO_TARGET_BYTES) return file;
    throw error;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function attachmentBatchError(files: File[]) {
  return files.reduce((total, file) => total + file.size, 0) > MAX_UPLOAD_BATCH_BYTES
    ? "These files exceed 3.8 MB together. Remove a file and upload it in a separate batch."
    : null;
}
