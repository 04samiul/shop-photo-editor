/**
 * js/export.js — Individual 300 DPI JPG export.
 *
 * Step 4 module.
 * - Renders each photo onto an exact-size canvas (e.g. 450×570 px for 1.5×1.9 in).
 * - Always fills a solid background colour first (JPG cannot store transparency).
 * - Writes 300 DPI into the JPG JFIF APP0 header, because canvas omits DPI.
 * - Downloads one separate JPG per selected background colour (no ZIP, no PDF).
 */

import { EXPORT_DPI, getOutputDimensions } from "./size.js";
import { getColorLabelSlug, drawPhotoWithBackground } from "./background.js";

/**
 * Patch (or insert) the JFIF APP0 segment in a JPEG Uint8Array
 * so print shops and Photoshop read the file as 300 DPI.
 */
export function writeJpegDpi(jpegBytes, dpi = EXPORT_DPI) {
  if (
    jpegBytes.length < 4 ||
    jpegBytes[0] !== 0xff ||
    jpegBytes[1] !== 0xd8
  ) {
    return jpegBytes;
  }

  const hi = (dpi >> 8) & 0xff;
  const lo = dpi & 0xff;

  // Case 1: Standard JFIF APP0 marker sits immediately after SOI (offset 2)
  const hasApp0 =
    jpegBytes.length >= 18 &&
    jpegBytes[2] === 0xff &&
    jpegBytes[3] === 0xe0 &&
    jpegBytes[6] === 0x4a && // 'J'
    jpegBytes[7] === 0x46 && // 'F'
    jpegBytes[8] === 0x49 && // 'I'
    jpegBytes[9] === 0x46 && // 'F'
    jpegBytes[10] === 0x00;

  if (hasApp0) {
    const out = new Uint8Array(jpegBytes);
    out[13] = 1; // units: 1 = dots per inch (DPI)
    out[14] = hi; // Xdensity high byte
    out[15] = lo; // Xdensity low byte
    out[16] = hi; // Ydensity high byte
    out[17] = lo; // Ydensity low byte
    return out;
  }

  // Case 2: No JFIF APP0 segment found — insert a valid 18-byte APP0 header after SOI
  const app0 = new Uint8Array([
    0xff, 0xe0, 0x00, 0x10,
    0x4a, 0x46, 0x49, 0x46, 0x00, // "JFIF\0"
    0x01, 0x02,                   // version 1.02
    0x01,                         // units: DPI
    hi, lo,                       // Xdensity = 300
    hi, lo,                       // Ydensity = 300
    0x00, 0x00,                   // no embedded thumbnail
  ]);

  const combined = new Uint8Array(jpegBytes.length + app0.length);
  combined.set(jpegBytes.subarray(0, 2), 0);
  combined.set(app0, 2);
  combined.set(jpegBytes.subarray(2), 2 + app0.length);
  return combined;
}

/**
 * Compute the cover-fit source rectangle inside an image of (srcW, srcH)
 * to fill a target aspect ratio without stretching.
 * Anchors slightly above center (0.28 vertical) to keep heads inside frame.
 */
export function computeCoverRect(srcW, srcH, targetW, targetH) {
  const srcRatio = srcW / srcH;
  const targetRatio = targetW / targetH;

  if (srcRatio > targetRatio) {
    // Source is wider than frame — crop left/right equally
    const cropW = srcH * targetRatio;
    return {
      sx: (srcW - cropW) / 2,
      sy: 0,
      sw: cropW,
      sh: srcH,
    };
  }

  // Source is taller than frame — favor upper area so head isn't clipped
  const cropH = srcW / targetRatio;
  return {
    sx: 0,
    sy: Math.max(0, (srcH - cropH) * 0.28),
    sw: srcW,
    sh: cropH,
  };
}

/**
 * Load an HTMLImageElement from an object URL.
 */
export function loadImageElement(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not load photo image"));
    img.src = url;
  });
}

/**
 * Build a clean output filename like photo01_passport_white.jpg.
 */
export function buildExportFilename(photoIndex, sizeSlug, colorHex) {
  const num = String(photoIndex + 1).padStart(2, "0");
  const colorSlug = getColorLabelSlug(colorHex);
  return `photo${num}_${sizeSlug}_${colorSlug}.jpg`;
}

/**
 * Render one photo + solid background colour to a 300 DPI JPG Blob.
 */
export async function renderPhotoToJpgBlob(photo, bgColor) {
  const dims = getOutputDimensions(photo.settings);
  const canvas = document.createElement("canvas");
  canvas.width = dims.widthPx;
  canvas.height = dims.heightPx;
  const ctx = canvas.getContext("2d");

  const img = await loadImageElement(photo.originalUrl);

  drawPhotoWithBackground({
    ctx,
    img,
    photo,
    targetW: dims.widthPx,
    targetH: dims.heightPx,
    bgColor,
  });

  const rawBlob = await new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error("JPG export failed"))),
      "image/jpeg",
      0.95
    );
  });

  const bytes = new Uint8Array(await rawBlob.arrayBuffer());
  const dpiBytes = writeJpegDpi(bytes, EXPORT_DPI);
  return new Blob([dpiBytes], { type: "image/jpeg" });
}

/**
 * Trigger a browser download for a Blob without opening a popup.
 */
function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  // Delay revocation slightly so browsers start saving cleanly
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/**
 * Export the currently active photo as one JPG file per selected background colour.
 */
export async function downloadActivePhoto({ photo, photoIndex, showNotice }) {
  if (!photo) {
    showNotice(
      "Upload a photo first before downloading.",
      "ডাউনলোডের আগে একটি ছবি আপলোড করুন।"
    );
    return;
  }

  const dims = getOutputDimensions(photo.settings);
  const colors =
    Array.isArray(photo.settings.selectedBgColors) &&
    photo.settings.selectedBgColors.length > 0
      ? photo.settings.selectedBgColors
      : [photo.settings.backgroundColor || "#FFFFFF"];

  try {
    for (let i = 0; i < colors.length; i += 1) {
      const color = colors[i];
      const blob = await renderPhotoToJpgBlob(photo, color);
      const filename = buildExportFilename(photoIndex, dims.slug, color);
      triggerDownload(blob, filename);

      // Tiny pause helps Chrome/Edge keep multiple separate downloads from collapsing
      if (i + 1 < colors.length) {
        await new Promise((r) => window.setTimeout(r, 220));
      }
    }

    const fileWord = colors.length === 1 ? "1 JPG file" : `${colors.length} JPG files`;
    showNotice(
      `Downloaded ${fileWord} (${dims.widthPx}×${dims.heightPx} px, 300 DPI)`,
      `${colors.length}টি JPG ডাউনলোড হয়েছে (৩০০ DPI)`
    );
  } catch (error) {
    showNotice(
      `Could not export JPG: ${error.message}`,
      "JPG তৈরি করা যায়নি।"
    );
  }
}
