/**
 * js/batch.js — Apply-to-all, Start batch processing with progress,
 * MediaPipe Face Landmarker auto-crop, no-face/multi-face flags,
 * and separate JPG saving (folder picker in Chrome/Edge/Brave, no ZIP).
 *
 * Step 6 module.
 */

import { getOutputDimensions } from "./size.js";
import { ensureMaskForPhoto } from "./background.js";
import { buildExportFilename, renderPhotoToJpgBlob } from "./export.js";

const MEDIAPIPE_BUNDLE_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/vision_bundle.mjs";
const MEDIAPIPE_WASM_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm";
const FACE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

let faceLandmarkerPromise = null;

/**
 * Lazy-load MediaPipe Face Landmarker only when the operator clicks Start.
 */
async function getFaceLandmarker() {
  if (faceLandmarkerPromise) return faceLandmarkerPromise;

  faceLandmarkerPromise = (async () => {
    const vision = await import(/* @vite-ignore */ MEDIAPIPE_BUNDLE_URL);
    const { FilesetResolver, FaceLandmarker } = vision;
    const fileset = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);

    try {
      return await FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate: "GPU" },
        runningMode: "IMAGE",
        numFaces: 5,
      });
    } catch {
      return await FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate: "CPU" },
        runningMode: "IMAGE",
        numFaces: 5,
      });
    }
  })();

  faceLandmarkerPromise.catch(() => {
    faceLandmarkerPromise = null;
  });

  return faceLandmarkerPromise;
}

/**
 * Compute a passport-friendly crop rectangle around a detected face bounding box,
 * strictly preserving the chosen output aspect ratio.
 */
function buildPassportCropFromLandmarks(landmarks, imgW, imgH, targetRatio) {
  let minX = 1;
  let maxX = 0;
  let minY = 1;
  let maxY = 0;

  for (const pt of landmarks) {
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
    if (pt.y < minY) minY = pt.y;
    if (pt.y > maxY) maxY = pt.y;
  }

  const faceTop = minY * imgH;
  const faceBottom = maxY * imgH;
  const faceHeight = Math.max(20, faceBottom - faceTop);
  const faceCenterX = ((minX + maxX) / 2) * imgW;

  // Classic passport framing: face height fills ~52% of frame with headroom & shoulders
  let cropH = faceHeight / 0.52;
  let cropW = cropH * targetRatio;

  // Clamp inside image bounds while maintaining exact target aspect ratio
  if (cropW > imgW) {
    cropW = imgW;
    cropH = cropW / targetRatio;
  }
  if (cropH > imgH) {
    cropH = imgH;
    cropW = cropH * targetRatio;
  }

  // Place top of face around 20% down from top edge (leaves room for hair)
  let sy = faceTop - cropH * 0.2;
  let sx = faceCenterX - cropW / 2;

  sx = Math.max(0, Math.min(imgW - cropW, sx));
  sy = Math.max(0, Math.min(imgH - cropH, sy));

  return { sx, sy, sw: cropW, sh: cropH, targetRatio };
}

/**
 * Pick the largest face when multiple faces are present.
 */
function pickLargestFace(faceLandmarks) {
  let best = faceLandmarks[0];
  let bestArea = -1;

  for (const face of faceLandmarks) {
    let minX = 1;
    let maxX = 0;
    let minY = 1;
    let maxY = 0;
    for (const p of face) {
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    const area = (maxX - minX) * (maxY - minY);
    if (area > bestArea) {
      bestArea = area;
      best = face;
    }
  }
  return best;
}

/**
 * Deep-copy the shareable studio settings from one photo to all others.
 * Keeps each photo's own geometry (`cropRect`) separate.
 */
export function applySettingsToAll({ state, sourcePhoto, onDone, showNotice }) {
  if (state.photos.length === 0) {
    showNotice(
      "Upload photos first before applying settings.",
      "সবগুলোতে প্রয়োগ করতে আগে ছবি আপলোড করুন।"
    );
    return;
  }

  const source = sourcePhoto ? sourcePhoto.settings : state.defaultSettings;
  const enhanceCopy = source.enhance
    ? { ...source.enhance }
    : { preset: "none", brightness: 0, contrast: 0, warmth: 0 };

  state.photos.forEach((photo) => {
    photo.settings.sizePreset = source.sizePreset;
    photo.settings.cm4WidthMm = source.cm4WidthMm;
    photo.settings.cm4HeightMm = source.cm4HeightMm;
    photo.settings.customWidthMm = source.customWidthMm;
    photo.settings.customHeightMm = source.customHeightMm;
    photo.settings.customUnit = source.customUnit;
    photo.settings.backgroundColor = source.backgroundColor;
    photo.settings.selectedBgColors = [...(source.selectedBgColors || ["#FFFFFF"])];
    photo.settings.bgCustomColor = source.bgCustomColor;
    photo.settings.bgFeatherPx = source.bgFeatherPx ?? 2;
    photo.settings.enhance = { ...enhanceCopy };
  });

  onDone();
  showNotice(
    `Applied settings to all ${state.photos.length} photos.`,
    `${state.photos.length}টি ছবিতে একই সেটিংস প্রয়োগ হয়েছে।`
  );
}

/**
 * Count total individual JPG files that will be exported across all photos.
 */
export function countTotalOutputFiles(photos) {
  return photos.reduce((sum, photo) => {
    const colors =
      Array.isArray(photo.settings.selectedBgColors) &&
      photo.settings.selectedBgColors.length > 0
        ? photo.settings.selectedBgColors
        : [photo.settings.backgroundColor || "#FFFFFF"];
    return sum + colors.length;
  }, 0);
}

/**
 * Save a Blob into a picked folder (File System Access API).
 */
async function saveBlobToFolder(dirHandle, filename, blob) {
  const fileHandle = await dirHandle.getFileHandle(filename, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(blob);
  await writable.close();
}

/**
 * Trigger a normal browser file download without opening popups.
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
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

/**
 * Process every photo:
 * 1) Auto-crop around the face using MediaPipe Face Landmarker.
 * 2) Flag photos with no face or multiple faces.
 * 3) Remove background if needed so multiple solid colours render cleanly.
 */
export async function runBatchProcess({
  state,
  setProgress,
  onPhotoProcessed,
  showNotice,
}) {
  if (state.photos.length === 0) {
    showNotice(
      "Upload photos first before clicking Start.",
      "শুরু করার আগে ছবি আপলোড করুন।"
    );
    return;
  }

  const total = state.photos.length;
  let noFaceCount = 0;
  let multiFaceCount = 0;
  let faceModelFailed = false;
  let faceLandmarker = null;

  // Honor explicit "Auto remove background on Start" checkbox if present
  const autoBgCheckbox = document.getElementById("bg-auto-on-start");
  const shouldAutoRemoveBg = autoBgCheckbox
    ? autoBgCheckbox.checked
    : state.photos.some((p) => {
        const colors = p.settings.selectedBgColors || [];
        const hasNonWhite = colors.some((c) => c.toUpperCase() !== "#FFFFFF");
        return Boolean(p.bgMaskCanvas) || colors.length > 1 || hasNonWhite;
      });

  setProgress(true, 0, total, "Loading AI models... / মডেল লোড হচ্ছে...");

  try {
    faceLandmarker = await getFaceLandmarker();
  } catch {
    faceModelFailed = true;
  }

  for (let i = 0; i < total; i += 1) {
    const photo = state.photos[i];
    const dims = getOutputDimensions(photo.settings);
    const targetRatio = dims.widthPx / dims.heightPx;

    setProgress(
      true,
      i,
      total,
      `Processing ${i + 1}/${total}: ${photo.name}`
    );

    // 1. Auto-crop around face
    if (faceLandmarker) {
      try {
        const img = new Image();
        img.src = photo.originalUrl;
        await img.decode();

        const detection = faceLandmarker.detect(img);
        const faces = detection.faceLandmarks || [];

        if (faces.length === 0) {
          photo.flag = "no-face";
          photo.settings.cropRect = null;
          noFaceCount += 1;
        } else {
          if (faces.length > 1) {
            photo.flag = "multi-face";
            multiFaceCount += 1;
          } else {
            photo.flag = "ok";
          }
          const chosenFace = pickLargestFace(faces);
          photo.settings.cropRect = buildPassportCropFromLandmarks(
            chosenFace,
            img.naturalWidth,
            img.naturalHeight,
            targetRatio
          );
        }
      } catch {
        photo.flag = "error";
      }
    }

    // 2. Remove background automatically when multiple/non-white colours are selected
    if (shouldAutoRemoveBg && !photo.bgMaskCanvas) {
      try {
        await ensureMaskForPhoto(photo);
      } catch {
        // Keep processing remaining photos even if one fails offline
      }
    }

    photo.processed = true;
    setProgress(true, i + 1, total, `Done ${i + 1}/${total}: ${photo.name}`);
    onPhotoProcessed();

    // Yield one macrotask so progress UI paints smoothly on 30+ photo batches
    await new Promise((r) => window.setTimeout(r, 0));
  }

  setProgress(false, total, total, "");

  // Build concise bilingual summary including face flags
  const enParts = [`Processed ${total} photo(s)`];
  const bnParts = [`${total}টি ছবি প্রস্তুত হয়েছে`];
  if (noFaceCount > 0) {
    enParts.push(`${noFaceCount} with no face`);
    bnParts.push(`${noFaceCount}টিতে মুখ পাওয়া যায়নি`);
  }
  if (multiFaceCount > 0) {
    enParts.push(`${multiFaceCount} with multiple faces`);
    bnParts.push(`${multiFaceCount}টিতে একাধিক মুখ`);
  }
  if (faceModelFailed) {
    enParts.push("face model offline (used default framing)");
    bnParts.push("ফেস মডেল লোড হয়নি");
  }

  showNotice(enParts.join(" · "), bnParts.join(" · "));
}

/**
 * Download all photos × selected background colours as individual 300 DPI JPGs (NO ZIP).
 * Uses File System Access folder picker in Chrome, Edge, or Brave when available.
 */
export async function downloadAllAsSeparateJpgs({
  state,
  setProgress,
  showNotice,
}) {
  if (state.photos.length === 0) {
    showNotice(
      "Upload a photo first before downloading.",
      "ডাউনলোডের আগে একটি ছবি আপলোড করুন।"
    );
    return;
  }

  const totalFiles = countTotalOutputFiles(state.photos);
  let dirHandle = null;

  // Chrome, Edge, Brave: let operator pick a folder once and write all JPG files there
  if (typeof window.showDirectoryPicker === "function") {
    try {
      dirHandle = await window.showDirectoryPicker({ mode: "readwrite" });
    } catch (error) {
      if (error && error.name === "AbortError") {
        // Operator clicked Cancel in folder dialog — do not spam downloads
        return;
      }
      dirHandle = null;
    }
  }

  let savedCount = 0;
  setProgress(true, 0, totalFiles, "Exporting 300 DPI JPGs...");

  try {
    for (let i = 0; i < state.photos.length; i += 1) {
      const photo = state.photos[i];
      const dims = getOutputDimensions(photo.settings);
      const colors =
        Array.isArray(photo.settings.selectedBgColors) &&
        photo.settings.selectedBgColors.length > 0
          ? photo.settings.selectedBgColors
          : [photo.settings.backgroundColor || "#FFFFFF"];

      for (const color of colors) {
        const blob = await renderPhotoToJpgBlob(photo, color);
        const filename = buildExportFilename(i, dims.slug, color);

        if (dirHandle) {
          await saveBlobToFolder(dirHandle, filename, blob);
        } else {
          triggerDownload(blob, filename);
          await new Promise((r) => window.setTimeout(r, 220));
        }

        savedCount += 1;
        setProgress(true, savedCount, totalFiles, `Saving ${savedCount}/${totalFiles}: ${filename}`);
      }
    }

    const extraTip =
      !dirHandle && savedCount > 10
        ? " (Tip: use Chrome/Edge/Brave to save all into one folder cleanly.)"
        : "";
    showNotice(
      dirHandle
        ? `Saved ${savedCount} JPG file(s) to folder (300 DPI)`
        : `Downloaded ${savedCount} separate JPG file(s) (300 DPI)${extraTip}`,
      `${savedCount}টি JPG ফাইল সংরক্ষিত হয়েছে (৩০০ DPI)`
    );
  } catch (error) {
    showNotice(`Export failed: ${error.message}`, "ডাউনলোড ব্যর্থ হয়েছে।");
  } finally {
    setProgress(false, totalFiles, totalFiles, "");
  }
}
