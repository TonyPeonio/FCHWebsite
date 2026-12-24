// Runs in the background (a "web worker"), so shrinking photos never freezes the page. It is given
// a photo and a list of sizes and sends back a JPEG for each. Started by src/lib/photoPrep.ts.

export interface ResizeJob {
  id: number;
  file: Blob;
  /** Largest first: each size is made from the one before it. */
  sizes: { maxSide: number; quality: number }[];
}
export interface ResizeResult {
  id: number;
  blobs: Blob[] | null;
}

const scope = self as unknown as {
  onmessage: ((e: MessageEvent<ResizeJob>) => void) | null;
  postMessage(message: ResizeResult): void;
};

scope.onmessage = async ({ data }) => {
  let bitmap: ImageBitmap | null = null;
  try {
    // "from-image" turns the photo the way the phone was held.
    bitmap = await createImageBitmap(data.file, { imageOrientation: "from-image" });
    let source: ImageBitmap | OffscreenCanvas = bitmap;
    let width = bitmap.width;
    let height = bitmap.height;
    const blobs: Blob[] = [];
    for (const { maxSide, quality } of data.sizes) {
      const scale = Math.min(1, maxSide / Math.max(width, height));
      const targetWidth = Math.max(1, Math.round(width * scale));
      const targetHeight = Math.max(1, Math.round(height * scale));
      // Halve repeatedly on the way down: one big jump (e.g. to a thumbnail) looks jagged.
      for (;;) {
        const last = width / 2 <= targetWidth || height / 2 <= targetHeight;
        width = last ? targetWidth : Math.round(width / 2);
        height = last ? targetHeight : Math.round(height / 2);
        const canvas = new OffscreenCanvas(width, height);
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("no canvas");
        // White behind see-through areas, which JPEG would otherwise turn black.
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, width, height);
        ctx.imageSmoothingQuality = "high";
        ctx.drawImage(source, 0, 0, width, height);
        source = canvas;
        if (last) break;
      }
      blobs.push(await (source as OffscreenCanvas).convertToBlob({ type: "image/jpeg", quality }));
    }
    scope.postMessage({ id: data.id, blobs });
  } catch {
    // A photo this browser can't read; the page falls back to another way or reports it.
    scope.postMessage({ id: data.id, blobs: null });
  } finally {
    bitmap?.close();
  }
};
