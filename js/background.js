/**
 * js/background.js — In-browser background removal, solid multi-colour output,
 * edge softening, and Restore/Erase brush.
 *
 * Step 5 module.
 * - Uses MediaPipe Image Segmenter (lazy-loaded from CDN on first click).
 * - Solid colours only (no transparency, because JPG cannot store it).
 * - Multi-select colours: each selected colour creates its own JPG on export.
 * - Pointer-based Restore & Erase brush with Undo and Reset for hair edges.
 */

import { applyEnhanceToCanvas, hasActiveEnhance } from "./enhance.js";

const MEDIAPIPE_BUNDLE_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/vision_bundle.mjs";
const MEDIAPIPE_WASM_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm";
const SELFIE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite";

const MAX_UNDO_STEPS = 10;

// Built-in studio colour definitions (names used for labels & export filenames)
export const BG_PRESET_COLORS = [
  { key: "white", hex: "#FFFFFF", en: "White", bn: "সাদা" },
  { key: "blue", hex: "#1D5CC9", en: "Blue", bn: "নীল" },
  { key: "sky", hex: "#7CC4F2", en: "Sky Blue", bn: "আকাশী" },
];

let segmenterPromise = null;

/**
 * Convert a hex colour into a clean filename slug (e.g. white, blue, custom_e5e9f0).
 */
export function getColorLabelSlug(hex) {
  const upper = (hex || "#FFFFFF").toUpperCase();
  if (upper === "#FFFFFF") return "white";
  if (upper === "#1D5CC9") return "blue";
  if (upper === "#7CC4F2") return "sky_blue";
  return `custom_${upper.replace("#", "").toLowerCase()}`;
}

/**
 * Friendly bilingual colour name for summary text.
 */
function getColorDisplayName(hex) {
  const upper = (hex || "#FFFFFF").toUpperCase();
  const preset = BG_PRESET_COLORS.find((c) => c.hex === upper);
  return preset ? `${preset.en} (${preset.bn})` : `Custom ${upper}`;
}

/**
 * Smooth S-curve to turn soft MediaPipe confidence values into crisp hair edges
 * while clearing faint wall haze.
 */
function smoothstep(edge0, edge1, x) {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Lazy-load MediaPipe Image Segmenter only when the user clicks Remove Background.
 */
async function getSegmenter() {
  if (segmenterPromise) return segmenterPromise;

  segmenterPromise = (async () => {
    const vision = await import(/* @vite-ignore */ MEDIAPIPE_BUNDLE_URL);
    const { FilesetResolver, ImageSegmenter } = vision;
    const fileset = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);

    // Prefer GPU for speed; gracefully fall back to CPU on older shop laptops
    try {
      return await ImageSegmenter.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: SELFIE_MODEL_URL,
          delegate: "GPU",
        },
        runningMode: "IMAGE",
        outputConfidenceMasks: true,
        outputCategoryMask: false,
      });
    } catch {
      return await ImageSegmenter.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: SELFIE_MODEL_URL,
          delegate: "CPU",
        },
        runningMode: "IMAGE",
        outputConfidenceMasks: true,
        outputCategoryMask: false,
      });
    }
  })();

  // Allow retry if network failed on first attempt
  segmenterPromise.catch(() => {
    segmenterPromise = null;
  });

  return segmenterPromise;
}

/**
 * Create a clean alpha mask canvas (RGBA where alpha = foreground opacity)
 * from a MediaPipe ImageSegmenterResult.
 */
function buildMaskCanvasFromResult(result, targetW, targetH) {
  const masks = result.confidenceMasks || [];
  if (masks.length === 0) {
    throw new Error("No segmentation mask returned");
  }

  // Binary selfie_segmenter returns 1 mask (index 0 = person confidence).
  // If a multi-class model returns >= 2 masks, index 1 is person.
  const personMask = masks.length >= 2 ? masks[1] : masks[0];
  const maskW = personMask.width;
  const maskH = personMask.height;
  const floatData = personMask.getAsFloat32Array();

  const rawCanvas = document.createElement("canvas");
  rawCanvas.width = maskW;
  rawCanvas.height = maskH;
  const rawCtx = rawCanvas.getContext("2d");
  const imgData = rawCtx.createImageData(maskW, maskH);
  const px = imgData.data;

  for (let i = 0; i < floatData.length; i += 1) {
    // Softly refine edge transition so hair strands blend cleanly
    const alpha = Math.round(smoothstep(0.22, 0.82, floatData[i]) * 255);
    const o = i * 4;
    px[o] = 255;
    px[o + 1] = 255;
    px[o + 2] = 255;
    px[o + 3] = alpha;
  }
  rawCtx.putImageData(imgData, 0, 0);

  // Upscale smoothly to match working photo dimensions
  const outCanvas = document.createElement("canvas");
  outCanvas.width = targetW;
  outCanvas.height = targetH;
  const outCtx = outCanvas.getContext("2d");
  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = "high";
  outCtx.drawImage(rawCanvas, 0, 0, targetW, targetH);

  // Release MediaPipe mask buffers promptly
  masks.forEach((m) => {
    if (typeof m.close === "function") m.close();
  });

  return outCanvas;
}

/**
 * Clone a mask canvas (used for undo snapshots and reset).
 */
function cloneCanvas(source) {
  const copy = document.createElement("canvas");
  copy.width = source.width;
  copy.height = source.height;
  const ctx = copy.getContext("2d");
  ctx.drawImage(source, 0, 0);
  return copy;
}

/**
 * Shared cover-fit rectangle helper matching export.js exactly.
 */
function computeCoverRect(srcW, srcH, targetW, targetH) {
  const srcRatio = srcW / srcH;
  const targetRatio = targetW / targetH;
  if (srcRatio > targetRatio) {
    const cropW = srcH * targetRatio;
    return { sx: (srcW - cropW) / 2, sy: 0, sw: cropW, sh: srcH };
  }
  const cropH = srcW / targetRatio;
  return {
    sx: 0,
    sy: Math.max(0, (srcH - cropH) * 0.28),
    sw: srcW,
    sh: cropH,
  };
}

/**
 * Generate (or reuse) a MediaPipe cutout mask for a photo.
 * Used by both single-photo Remove Background button and Step 6 batch mode.
 */
export async function ensureMaskForPhoto(photo) {
  if (photo.bgMaskCanvas) return photo.bgMaskCanvas;
  const segmenter = await getSegmenter();
  const img = new Image();
  img.src = photo.originalUrl;
  await img.decode();

  const result = segmenter.segment(img);
  const maskCanvas = buildMaskCanvasFromResult(result, img.naturalWidth, img.naturalHeight);
  photo.bgMaskCanvas = maskCanvas;
  photo.bgOriginalMask = cloneCanvas(maskCanvas);
  photo.bgHistory = [];
  if (photo.settings.bgFeatherPx === undefined) {
    photo.settings.bgFeatherPx = 2;
  }
  return maskCanvas;
}

/**
 * Resolve which source crop rectangle to use (face auto-crop if ratio still matches,
 * else clean cover fit).
 */
export function resolveCropRect(photo, srcW, srcH, targetW, targetH) {
  const custom = photo?.settings?.cropRect;
  const targetRatio = targetW / targetH;
  if (
    custom &&
    custom.sw > 1 &&
    custom.sh > 1 &&
    custom.sx >= 0 &&
    custom.sy >= 0
  ) {
    const rectRatio = custom.targetRatio || custom.sw / custom.sh;
    const ratioMismatch = Math.abs(rectRatio - targetRatio) / targetRatio;
    // Ignore stale cropRect when the operator switched to a different aspect ratio
    if (ratioMismatch <= 0.02) {
      return custom;
    }
  }
  return computeCoverRect(srcW, srcH, targetW, targetH);
}

/**
 * Render a photo onto a target canvas with its solid background colour,
 * optional face auto-crop, gentle enhance, and softened foreground mask.
 * Used by BOTH live preview and 300 DPI export.
 */
export function drawPhotoWithBackground({
  ctx,
  img,
  photo,
  targetW,
  targetH,
  bgColor,
  bypassEdits = false,
}) {
  // 1. Always paint a solid background colour first (never transparent)
  ctx.save();
  ctx.globalCompositeOperation = "source-over";
  ctx.fillStyle = bgColor || "#FFFFFF";
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.restore();

  const srcW = img.naturalWidth || img.width;
  const srcH = img.naturalHeight || img.height;
  if (!srcW || !srcH) return;

  // "Hold to see original" always computes cover-fit on the displayed raw image directly
  if (bypassEdits) {
    const rawCrop = computeCoverRect(srcW, srcH, targetW, targetH);
    ctx.drawImage(img, rawCrop.sx, rawCrop.sy, rawCrop.sw, rawCrop.sh, 0, 0, targetW, targetH);
    return;
  }

  const crop = resolveCropRect(photo, srcW, srcH, targetW, targetH);

  const maskCanvas = photo?.bgMaskCanvas;
  const enhance = photo?.settings?.enhance;

  // 2. If no mask exists yet, draw photo directly and apply gentle lighting
  if (!maskCanvas) {
    ctx.drawImage(img, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, targetW, targetH);
    if (hasActiveEnhance(enhance)) {
      applyEnhanceToCanvas(ctx, targetW, targetH, enhance);
    }
    return;
  }

  // 3. Build foreground layer, enhance ONLY the person (keeps solid bg exact!)
  const fgCanvas = document.createElement("canvas");
  fgCanvas.width = targetW;
  fgCanvas.height = targetH;
  const fgCtx = fgCanvas.getContext("2d");

  fgCtx.drawImage(img, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, targetW, targetH);
  if (hasActiveEnhance(enhance)) {
    applyEnhanceToCanvas(fgCtx, targetW, targetH, enhance);
  }

  // Soften mask edges around hair without blurring the face itself
  const featherPx = Math.max(0, Number(photo.settings?.bgFeatherPx ?? 2));
  fgCtx.save();
  fgCtx.globalCompositeOperation = "destination-in";
  if (featherPx > 0 && "filter" in fgCtx) {
    const scaleFactor = targetW / 450;
    fgCtx.filter = `blur(${(featherPx * scaleFactor).toFixed(2)}px)`;
  }
  fgCtx.drawImage(
    maskCanvas,
    crop.sx,
    crop.sy,
    crop.sw,
    crop.sh,
    0,
    0,
    targetW,
    targetH
  );
  fgCtx.restore();

  // 4. Composite clean foreground onto solid background
  ctx.drawImage(fgCanvas, 0, 0);
}

/**
 * Initialize Step 5 background removal, multi-colour selection, edge soften,
 * and Restore/Erase brush interactions.
 */
export function initBackgroundControls({
  getActivePhoto,
  getEditableSettings,
  getOutputDims,
  requestPreviewRender,
  showNotice,
}) {
  const removeBtn = document.getElementById("btn-remove-bg");
  const swatchButtons = Array.from(document.querySelectorAll(".swatch-btn"));
  const customColorInput = document.getElementById("bg-custom-color");
  const customSwatchBtn = document.getElementById("swatch-custom-btn");
  const customChip = document.getElementById("swatch-custom-chip");
  const selectedSummary = document.getElementById("bg-selected-summary");

  const editToolsBox = document.getElementById("bg-edit-tools");
  const featherSlider = document.getElementById("bg-feather-slider");
  const featherValue = document.getElementById("bg-feather-value");
  const brushModeButtons = Array.from(document.querySelectorAll("[data-brush-mode]"));
  const brushSizeWrap = document.getElementById("bg-brush-size-wrap");
  const brushSizeSlider = document.getElementById("bg-brush-size-slider");
  const brushSizeValue = document.getElementById("bg-brush-size-value");
  const undoBtn = document.getElementById("btn-bg-undo");
  const resetBtn = document.getElementById("btn-bg-reset");

  const previewFrame = document.getElementById("preview-frame");
  const previewCanvas = document.getElementById("preview-canvas");
  const brushCursor = document.getElementById("brush-cursor");

  // Transient UI state for brush painting
  let brushMode = "none"; // "none" | "restore" | "erase"
  let brushSizePx = 28;   // Size in preview CSS pixels
  let isDrawing = false;
  let lastPoint = null;
  let isBusy = false;

  /**
   * Deduplicate hex colours case-insensitively while preserving order.
   */
  function dedupeColors(list) {
    const seen = new Set();
    const out = [];
    for (const item of list || []) {
      const hex = String(item || "").toUpperCase();
      if (/^#[0-9A-F]{6}$/.test(hex) && !seen.has(hex)) {
        seen.add(hex);
        out.push(hex);
      }
    }
    return out;
  }

  /**
   * Ensure settings.selectedBgColors always has at least 1 unique solid colour.
   */
  function normalizeColors(settings) {
    const cleaned = dedupeColors(settings.selectedBgColors);
    settings.selectedBgColors =
      cleaned.length > 0 ? cleaned : [(settings.backgroundColor || "#FFFFFF").toUpperCase()];
    if (!settings.backgroundColor) {
      settings.backgroundColor = settings.selectedBgColors[0];
    }
    if (!settings.bgCustomColor) {
      settings.bgCustomColor = "#D8E4F2";
    }
  }

  /**
   * Sync background tab UI with the active photo's settings and mask state.
   */
  function sync() {
    const photo = getActivePhoto();
    const settings = getEditableSettings();
    normalizeColors(settings);

    const selectedSet = new Set(
      settings.selectedBgColors.map((hex) => hex.toUpperCase())
    );
    const customHex = (settings.bgCustomColor || "#D8E4F2").toUpperCase();

    if (customColorInput) {
      customColorInput.value = customHex;
    }
    if (customSwatchBtn) {
      customSwatchBtn.dataset.bgColor = customHex;
    }
    if (customChip) {
      customChip.style.background = customHex;
    }

    swatchButtons.forEach((btn) => {
      const btnHex = (btn.dataset.bgColor || "").toUpperCase();
      const isSelected = selectedSet.has(btnHex);
      btn.classList.toggle("is-selected", isSelected);
      btn.setAttribute("aria-pressed", String(isSelected));
    });

    if (selectedSummary) {
      const names = settings.selectedBgColors.map(getColorDisplayName).join(", ");
      const count = settings.selectedBgColors.length;
      selectedSummary.textContent = `Selected (${count} JPG): ${names}`;
    }

    // Show edge soften + brush tools only when current photo has a mask
    const hasMask = Boolean(photo && photo.bgMaskCanvas);
    if (editToolsBox) {
      editToolsBox.hidden = !hasMask;
    }

    if (!hasMask && brushMode !== "none") {
      setBrushMode("none");
    }

    const feather = settings.bgFeatherPx ?? 2;
    if (featherSlider) featherSlider.value = String(feather);
    if (featherValue) featherValue.textContent = `${feather} px`;

    if (undoBtn) {
      undoBtn.disabled = !(photo && photo.bgHistory && photo.bgHistory.length > 0);
    }
    if (resetBtn) {
      resetBtn.disabled = !(photo && photo.bgOriginalMask);
    }
  }

  /**
   * Switch active brush mode ("none", "restore", "erase").
   */
  function setBrushMode(mode) {
    brushMode = mode;
    brushModeButtons.forEach((btn) => {
      const isActive = btn.dataset.brushMode === mode;
      btn.classList.toggle("is-active", isActive);
      btn.setAttribute("aria-pressed", String(isActive));
    });

    if (brushSizeWrap) {
      brushSizeWrap.hidden = mode === "none";
    }
    if (previewFrame) {
      previewFrame.classList.toggle("is-brush-active", mode !== "none");
    }
    if (mode === "none" && brushCursor) {
      brushCursor.hidden = true;
    }
  }

  /**
   * Toggle a colour in the photo's multi-select list (and preview it immediately).
   * Always keeps at least 1 solid colour selected.
   */
  function toggleBgColor(hex) {
    const cleanHex = (hex || "#FFFFFF").toUpperCase();
    const settings = getEditableSettings();
    normalizeColors(settings);

    const existingIndex = settings.selectedBgColors.findIndex(
      (c) => c.toUpperCase() === cleanHex
    );

    if (existingIndex >= 0) {
      if (settings.selectedBgColors.length === 1) {
        // Already the only selected colour — keep it selected and preview it
        settings.backgroundColor = cleanHex;
      } else {
        settings.selectedBgColors.splice(existingIndex, 1);
        if (settings.backgroundColor.toUpperCase() === cleanHex) {
          settings.backgroundColor = settings.selectedBgColors[0];
        }
      }
    } else {
      settings.selectedBgColors.push(cleanHex);
      settings.backgroundColor = cleanHex;
    }

    sync();
    requestPreviewRender();
  }

  /**
   * Run MediaPipe Image Segmenter on the active photo.
   */
  async function runRemoveBackground() {
    const photo = getActivePhoto();
    if (!photo) {
      showNotice(
        "Upload a photo first before removing the background.",
        "ব্যাকগ্রাউন্ড রিমুভের আগে একটি ছবি আপলোড করুন।"
      );
      return;
    }
    if (isBusy) return;

    isBusy = true;
    if (removeBtn) {
      removeBtn.disabled = true;
      removeBtn.textContent = "Loading model... / অপেক্ষা করুন";
    }
    showNotice(
      "Loading MediaPipe model in your browser (first time takes a few seconds)...",
      "ব্রাউজারে ব্যাকগ্রাউন্ড রিমুভ মডেল লোড হচ্ছে..."
    );

    try {
      await ensureMaskForPhoto(photo);

      sync();
      requestPreviewRender();
      showNotice(
        "Background removed! Use Soften or Restore/Erase brush to clean hair edges.",
        "ব্যাকগ্রাউন্ড সরানো হয়েছে! চুলের ধার ঠিক করতে ব্রাশ বা সফটেন ব্যবহার করুন।"
      );
    } catch (error) {
      showNotice(
        `Background removal failed: ${error.message || "check internet connection"}`,
        "ব্যাকগ্রাউন্ড রিমুভ করা যায়নি। ইন্টারনেট সংযোগ পরীক্ষা করুন।"
      );
    } finally {
      isBusy = false;
      if (removeBtn) {
        removeBtn.disabled = false;
        removeBtn.textContent = "Remove Background / রিমুভ করুন";
      }
    }
  }

  /**
   * Map a pointer event inside #preview-canvas to exact mask canvas coordinates.
   */
  function pointerToMaskCoords(event, photo) {
    const rect = previewCanvas.getBoundingClientRect();
    const normX = (event.clientX - rect.left) / rect.width;
    const normY = (event.clientY - rect.top) / rect.height;

    const dims = getOutputDims(photo.settings);
    const crop = resolveCropRect(
      photo,
      photo.bgMaskCanvas.width,
      photo.bgMaskCanvas.height,
      dims.widthPx,
      dims.heightPx
    );

    const scaleToMask = crop.sw / rect.width;
    return {
      x: crop.sx + normX * crop.sw,
      y: crop.sy + normY * crop.sh,
      radius: Math.max(2, (brushSizePx / 2) * scaleToMask),
    };
  }

  /**
   * Paint a soft circular dab or line segment onto the active photo's mask canvas.
   */
  function paintMaskStroke(from, to, mode) {
    const photo = getActivePhoto();
    if (!photo || !photo.bgMaskCanvas) return;

    const ctx = photo.bgMaskCanvas.getContext("2d");
    ctx.save();
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.lineWidth = to.radius * 2;
    ctx.strokeStyle = "#FFFFFF";
    ctx.fillStyle = "#FFFFFF";

    // Restore adds white alpha back; Erase punches alpha out
    ctx.globalCompositeOperation =
      mode === "restore" ? "source-over" : "destination-out";

    ctx.beginPath();
    if (from && (from.x !== to.x || from.y !== to.y)) {
      ctx.moveTo(from.x, from.y);
      ctx.lineTo(to.x, to.y);
      ctx.stroke();
    } else {
      ctx.arc(to.x, to.y, to.radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  /**
   * Position the visual brush ring cursor over the preview frame.
   */
  function updateBrushCursor(event) {
    if (!brushCursor || !previewCanvas || brushMode === "none") return;
    const rect = previewCanvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    brushCursor.style.width = `${brushSizePx}px`;
    brushCursor.style.height = `${brushSizePx}px`;
    brushCursor.style.transform = `translate(${x - brushSizePx / 2}px, ${y - brushSizePx / 2}px)`;
    brushCursor.hidden = false;
  }

  /**
   * Bind pointer handlers for Restore/Erase painting directly on #preview-canvas.
   */
  function bindBrushEvents() {
    if (!previewCanvas) return;

    previewCanvas.addEventListener("pointerdown", (event) => {
      if (brushMode === "none") return;
      const photo = getActivePhoto();
      if (!photo || !photo.bgMaskCanvas) return;

      event.preventDefault();
      previewCanvas.setPointerCapture(event.pointerId);

      // Save undo snapshot before modifying the mask
      if (!photo.bgHistory) photo.bgHistory = [];
      photo.bgHistory.push(cloneCanvas(photo.bgMaskCanvas));
      if (photo.bgHistory.length > MAX_UNDO_STEPS) {
        photo.bgHistory.shift();
      }

      isDrawing = true;
      const pt = pointerToMaskCoords(event, photo);
      lastPoint = pt;
      paintMaskStroke(null, pt, brushMode);
      updateBrushCursor(event);
      requestPreviewRender();
      sync();
    });

    previewCanvas.addEventListener("pointermove", (event) => {
      if (brushMode === "none") return;
      updateBrushCursor(event);
      if (!isDrawing) return;

      const photo = getActivePhoto();
      if (!photo || !photo.bgMaskCanvas) return;
      event.preventDefault();

      const pt = pointerToMaskCoords(event, photo);
      paintMaskStroke(lastPoint, pt, brushMode);
      lastPoint = pt;
      requestPreviewRender();
    });

    const stopDrawing = (event) => {
      isDrawing = false;
      lastPoint = null;
      // Hide brush ring on touch lift/cancel so it never lingers on phones/tablets
      if (brushCursor && (!event || event.pointerType !== "mouse")) {
        brushCursor.hidden = true;
      }
    };

    previewCanvas.addEventListener("pointerup", stopDrawing);
    previewCanvas.addEventListener("pointercancel", () => stopDrawing(null));
    previewCanvas.addEventListener("pointerleave", () => {
      isDrawing = false;
      lastPoint = null;
      if (brushCursor) brushCursor.hidden = true;
    });
  }

  // Bind UI controls
  if (removeBtn) {
    removeBtn.addEventListener("click", runRemoveBackground);
  }

  swatchButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      toggleBgColor(btn.dataset.bgColor);
    });
  });

  if (customColorInput) {
    customColorInput.addEventListener("input", () => {
      const hex = customColorInput.value.toUpperCase();
      const settings = getEditableSettings();
      normalizeColors(settings);
      const prevCustom = (settings.bgCustomColor || "").toUpperCase();
      settings.bgCustomColor = hex;

      // Update previous custom colour without creating duplicate entries
      const idx = settings.selectedBgColors.findIndex(
        (c) => c.toUpperCase() === prevCustom
      );
      if (idx >= 0) {
        settings.selectedBgColors[idx] = hex;
      } else {
        settings.selectedBgColors.push(hex);
      }
      settings.selectedBgColors = dedupeColors(settings.selectedBgColors);
      settings.backgroundColor = hex;
      sync();
      requestPreviewRender();
    });
  }

  if (featherSlider) {
    featherSlider.addEventListener("input", () => {
      const settings = getEditableSettings();
      const val = Number(featherSlider.value);
      settings.bgFeatherPx = val;
      if (featherValue) featherValue.textContent = `${val} px`;
      requestPreviewRender();
    });
  }

  brushModeButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      setBrushMode(btn.dataset.brushMode || "none");
    });
  });

  if (brushSizeSlider) {
    brushSizeSlider.addEventListener("input", () => {
      brushSizePx = Number(brushSizeSlider.value) || 28;
      if (brushSizeValue) brushSizeValue.textContent = `${brushSizePx} px`;
    });
  }

  if (undoBtn) {
    undoBtn.addEventListener("click", () => {
      const photo = getActivePhoto();
      if (!photo || !photo.bgHistory || photo.bgHistory.length === 0) return;
      photo.bgMaskCanvas = photo.bgHistory.pop();
      sync();
      requestPreviewRender();
    });
  }

  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      const photo = getActivePhoto();
      if (!photo || !photo.bgOriginalMask) return;
      if (!photo.bgHistory) photo.bgHistory = [];
      photo.bgHistory.push(cloneCanvas(photo.bgMaskCanvas));
      photo.bgMaskCanvas = cloneCanvas(photo.bgOriginalMask);
      sync();
      requestPreviewRender();
      showNotice("Mask reset to original cutout.", "মাস্ক আগের অবস্থায় ফিরে গেছে।");
    });
  }

  bindBrushEvents();
  sync();

  return { sync };
}
