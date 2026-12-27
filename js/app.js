/**
 * js/app.js — Shared app state and module wiring (Steps 1 to 7).
 *
 * Connected modules:
 * - Step 1: Layout, tool tabs, keyboard navigation
 * - Step 2: upload.js     (single/batch upload, drag-and-drop, EXIF rotation, thumbnails)
 * - Step 3: crop.js       (Cropper.js 1.6.2 crop/rotate + lazy OpenCV.js 4-corner fix)
 * - Step 4: size.js       (Passport, Stamp, 4 cm, Custom presets at 300 DPI)
 *           export.js     (300 DPI JFIF JPG export, separate files per colour)
 * - Step 5: background.js (MediaPipe segmentation, multi-colour solid bg, soften, brush)
 * - Step 6: batch.js      (Apply to all, Start w/ progress, Face Landmarker crop, folder save)
 * - Step 7: enhance.js    (Light, Studio, brightness/contrast/warmth, Reset, Hold original)
 */

import { initUpload } from "./upload.js";
import { initCropControls } from "./crop.js";
import { getOutputDimensions, initSizeControls } from "./size.js";
import {
  drawPhotoWithBackground,
  initBackgroundControls,
} from "./background.js";
import { initEnhanceControls } from "./enhance.js";
import { initAiControls } from "./ai.js";
import {
  applySettingsToAll,
  countTotalOutputFiles,
  downloadAllAsSeparateJpgs,
  runBatchProcess,
} from "./batch.js";
import { downloadActivePhoto, loadImageElement } from "./export.js";

// Shared application state
export const state = {
  photos: [],
  activePhotoId: null,
  activeTool: "crop",
  defaultSettings: {
    sizePreset: "passport",
    cm4WidthMm: 40,
    cm4HeightMm: 40,
    customWidthMm: 38.1,
    customHeightMm: 48.26,
    customUnit: "in",
    backgroundColor: "#FFFFFF",
    selectedBgColors: ["#FFFFFF"],
    bgCustomColor: "#D8E4F2",
    bgFeatherPx: 2,
    cropRect: null,
    enhance: { preset: "none", brightness: 0, contrast: 0, warmth: 0 },
  },
};

// Cached DOM elements
const tabButtons = Array.from(document.querySelectorAll(".tool-tab"));
const tabPanels = Array.from(document.querySelectorAll(".tool-pane"));

const previewFrame = document.getElementById("preview-frame");
const previewCanvas = document.getElementById("preview-canvas");
const previewPhotoName = document.getElementById("preview-photo-name");
const previewSpec = document.getElementById("preview-spec");
const frameSizeLabel = document.getElementById("frame-size-label");
const holdToolbarBtn = document.getElementById("btn-hold-toolbar");
const downloadOneBtn = document.getElementById("btn-download-one");
const statusBanner = document.getElementById("status-banner");

const progressBox = document.getElementById("batch-progress");
const progressText = document.getElementById("batch-progress-text");
const progressFill = document.getElementById("batch-progress-fill");

const applyAllBtn = document.getElementById("btn-apply-all");
const startBtn = document.getElementById("btn-start");
const downloadBtn = document.getElementById("btn-download");

let noticeTimer = null;
let holdOriginal = false;
let isBatchBusy = false;

let uploadController = null;
let cropController = null;
let sizeController = null;
let bgController = null;
let enhanceController = null;

// Cache decoded Image elements by URL for instant slider & brush redraws
const imageCache = new Map();

/**
 * Create a fresh, independent settings copy for each uploaded photo.
 */
export function createDefaultSettings() {
  const d = state.defaultSettings;
  return {
    sizePreset: d.sizePreset,
    cm4WidthMm: d.cm4WidthMm,
    cm4HeightMm: d.cm4HeightMm,
    customWidthMm: d.customWidthMm,
    customHeightMm: d.customHeightMm,
    customUnit: d.customUnit,
    backgroundColor: d.backgroundColor,
    selectedBgColors: [...d.selectedBgColors],
    bgCustomColor: d.bgCustomColor,
    bgFeatherPx: d.bgFeatherPx,
    cropRect: null,
    enhance: { preset: "none", brightness: 0, contrast: 0, warmth: 0 },
  };
}

/**
 * Return the currently selected photo object (or null if none).
 */
export function getActivePhoto() {
  if (!state.activePhotoId) return null;
  return state.photos.find((p) => p.id === state.activePhotoId) || null;
}

/**
 * Return the settings object that controls currently edit.
 */
function getEditableSettings() {
  const active = getActivePhoto();
  return active ? active.settings : state.defaultSettings;
}

/**
 * Show a quiet bilingual message below the preview (never uses alert()).
 */
export function showNotice(englishText, banglaText) {
  if (!statusBanner) return;

  statusBanner.replaceChildren();
  const text = document.createElement("span");
  text.textContent = banglaText ? `${englishText} — ${banglaText}` : englishText;
  statusBanner.appendChild(text);
  statusBanner.hidden = false;

  if (noticeTimer) {
    window.clearTimeout(noticeTimer);
  }
  noticeTimer = window.setTimeout(() => {
    statusBanner.hidden = true;
  }, 5500);
}

/**
 * Show an inline Undo option when a single photo is removed (8-second window).
 */
function showUndoNotice(photoName, onUndo) {
  if (!statusBanner) return;
  statusBanner.replaceChildren();

  const text = document.createElement("span");
  text.textContent = `Removed ${photoName} — ছবিটি বাদ দেওয়া হয়েছে`;

  const undoBtn = document.createElement("button");
  undoBtn.type = "button";
  undoBtn.className = "btn btn-secondary btn-notice-undo";
  undoBtn.textContent = "Undo · ফিরিয়ে আনুন";
  undoBtn.addEventListener("click", () => {
    if (noticeTimer) window.clearTimeout(noticeTimer);
    onUndo();
  });

  statusBanner.append(text, undoBtn);
  statusBanner.hidden = false;

  if (noticeTimer) window.clearTimeout(noticeTimer);
  noticeTimer = window.setTimeout(() => {
    statusBanner.hidden = true;
  }, 8000);
}

/**
 * Show or update the inline batch progress bar.
 */
function setBatchProgress(visible, current, total, message) {
  if (!progressBox) return;
  progressBox.hidden = !visible;
  if (!visible) return;
  const pct = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;
  if (progressText) progressText.textContent = message || `${current}/${total}`;
  if (progressFill) progressFill.style.width = `${pct}%`;
}

/**
 * Update the Download JPG button label with the exact individual JPG count.
 */
function updateDownloadButtonLabel() {
  if (!downloadBtn) return;
  if (state.photos.length === 0) {
    downloadBtn.textContent = "Download JPG / ডাউনলোড";
    return;
  }
  const count = countTotalOutputFiles(state.photos);
  downloadBtn.textContent = `Download ${count} JPG / ডাউনলোড`;
}

/**
 * Switch the active tab in the right-hand tool panel.
 */
function setActiveTool(toolName) {
  state.activeTool = toolName;

  tabButtons.forEach((btn) => {
    const isSelected = btn.dataset.tool === toolName;
    btn.classList.toggle("is-active", isSelected);
    btn.setAttribute("aria-selected", String(isSelected));
    btn.tabIndex = isSelected ? 0 : -1;
  });

  tabPanels.forEach((panel) => {
    const isMatch = panel.id === `panel-${toolName}`;
    panel.classList.toggle("is-active", isMatch);
    panel.hidden = !isMatch;
  });
}

/**
 * Fetch and cache an HTMLImageElement for instant canvas repaints.
 */
async function getCachedImage(url) {
  if (imageCache.has(url)) {
    return imageCache.get(url);
  }
  const img = await loadImageElement(url);
  imageCache.set(url, img);
  return img;
}

/**
 * Render the active photo onto #preview-canvas using exact output ratio,
 * face auto-crop, gentle lighting enhance, softened mask, and solid bg colour.
 */
async function renderPreviewCanvas() {
  const activePhoto = getActivePhoto();
  if (!previewCanvas) return;

  if (!activePhoto) {
    previewCanvas.hidden = true;
    return;
  }

  const dims = getOutputDimensions(activePhoto.settings);
  const bgColor = activePhoto.settings.backgroundColor || "#FFFFFF";

  const maxPreviewEdge = 640;
  const scale = Math.min(1, maxPreviewEdge / Math.max(dims.widthPx, dims.heightPx));
  const canvasW = Math.max(1, Math.round(dims.widthPx * scale));
  const canvasH = Math.max(1, Math.round(dims.heightPx * scale));

  if (previewCanvas.width !== canvasW || previewCanvas.height !== canvasH) {
    previewCanvas.width = canvasW;
    previewCanvas.height = canvasH;
  }

  previewCanvas.hidden = false;

  try {
    const url =
      holdOriginal && activePhoto.rawUrl
        ? activePhoto.rawUrl
        : activePhoto.originalUrl;
    const img = await getCachedImage(url);
    if (getActivePhoto()?.id !== activePhoto.id) return;

    const ctx = previewCanvas.getContext("2d");
    drawPhotoWithBackground({
      ctx,
      img,
      photo: activePhoto,
      targetW: canvasW,
      targetH: canvasH,
      bgColor,
      bypassEdits: holdOriginal,
    });
  } catch {
    // Keep preview frame intact on decode errors
  }
}

/**
 * Sync the preview frame, header readout, and all tool modules with active photo.
 */
function syncWorkspace() {
  const activePhoto = getActivePhoto();
  const currentSettings = getEditableSettings();
  const dims = getOutputDimensions(currentSettings);

  if (cropController) cropController.sync();
  if (sizeController) sizeController.sync();
  if (bgController) bgController.sync();
  if (enhanceController) enhanceController.sync();

  if (previewFrame) {
    previewFrame.style.aspectRatio = dims.ratio;
    previewFrame.style.backgroundColor = currentSettings.backgroundColor || "#FFFFFF";
    previewFrame.classList.toggle("has-photo", Boolean(activePhoto));
  }
  if (frameSizeLabel) {
    frameSizeLabel.textContent = dims.label;
  }
  if (previewSpec) {
    previewSpec.textContent = activePhoto
      ? `${dims.specText} · src ${activePhoto.width}×${activePhoto.height}`
      : dims.specText;
  }
  if (previewPhotoName) {
    if (activePhoto) {
      const idx = state.photos.indexOf(activePhoto) + 1;
      previewPhotoName.textContent = `${String(idx).padStart(2, "0")} · ${activePhoto.name}`;
    } else {
      previewPhotoName.textContent = "Preview · প্রিভিউ";
    }
  }
  if (holdToolbarBtn) {
    holdToolbarBtn.hidden = !activePhoto;
  }
  if (downloadOneBtn) {
    downloadOneBtn.hidden = !(activePhoto && state.photos.length > 1);
  }

  updateDownloadButtonLabel();
  renderPreviewCanvas();
}

/**
 * Toggle busy disabled state on bottom action buttons during batch processing.
 */
function setBottomButtonsDisabled(disabled) {
  isBatchBusy = disabled;
  if (applyAllBtn) applyAllBtn.disabled = disabled;
  if (startBtn) startBtn.disabled = disabled;
  if (downloadBtn) downloadBtn.disabled = disabled;
}

/**
 * Initialize all modules (Steps 1–7).
 */
function initApp() {
  // Tool tabs + Left/Right arrow navigation
  tabButtons.forEach((btn, index) => {
    btn.addEventListener("click", () => setActiveTool(btn.dataset.tool));
    btn.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      event.preventDefault();
      const direction = event.key === "ArrowRight" ? 1 : -1;
      const nextBtn = tabButtons[(index + direction + tabButtons.length) % tabButtons.length];
      setActiveTool(nextBtn.dataset.tool);
      nextBtn.focus();
    });
  });

  // Step 3: Crop & Rotate (Cropper.js) + 4-Corner Perspective (OpenCV.js)
  cropController = initCropControls({
    getActivePhoto,
    getOutputDims: getOutputDimensions,
    onPhotoUpdated: () => {
      if (uploadController) uploadController.renderPhotoList();
      syncWorkspace();
    },
    onUrlReplaced: (oldUrl) => imageCache.delete(oldUrl),
    showNotice,
  });

  // Step 4: Size presets & editable 4 cm / Custom fields
  sizeController = initSizeControls({
    getEditableSettings,
    onSizeChange: () => {
      syncWorkspace();
      if (uploadController) uploadController.renderPhotoList();
    },
  });

  // Step 5: Background removal, multi-colour solid selector, soften & brush
  bgController = initBackgroundControls({
    getActivePhoto,
    getEditableSettings,
    getOutputDims: getOutputDimensions,
    requestPreviewRender: () => {
      updateDownloadButtonLabel();
      renderPreviewCanvas();
    },
    showNotice,
  });

  // Step 7: Natural lighting enhancement & Hold to see original
  enhanceController = initEnhanceControls({
    getEditableSettings,
    onEnhanceChange: renderPreviewCanvas,
    onHoldOriginalChange: (isHolding) => {
      holdOriginal = isHolding;
      renderPreviewCanvas();
    },
  });

  // Step 6: Apply to all
  if (applyAllBtn) {
    applyAllBtn.addEventListener("click", () => {
      if (isBatchBusy) return;
      applySettingsToAll({
        state,
        sourcePhoto: getActivePhoto(),
        onDone: () => {
          if (uploadController) uploadController.renderPhotoList();
          syncWorkspace();
        },
        showNotice,
      });
    });
  }

  // Step 6: Start batch (Face Landmarker auto-crop + background masks + flags)
  if (startBtn) {
    startBtn.addEventListener("click", async () => {
      if (isBatchBusy) return;
      setBottomButtonsDisabled(true);
      try {
        await runBatchProcess({
          state,
          setProgress: setBatchProgress,
          onPhotoProcessed: () => {
            if (uploadController) uploadController.renderPhotoList();
            syncWorkspace();
          },
          showNotice,
        });
      } finally {
        setBottomButtonsDisabled(false);
      }
    });
  }

  // Steps 4 & 6: Download separate 300 DPI JPGs (folder picker in Chrome/Edge/Brave)
  if (downloadBtn) {
    downloadBtn.addEventListener("click", async () => {
      if (isBatchBusy) return;
      setBottomButtonsDisabled(true);
      try {
        await downloadAllAsSeparateJpgs({
          state,
          setProgress: setBatchProgress,
          showNotice,
        });
      } finally {
        setBottomButtonsDisabled(false);
      }
    });
  }

  // Quick single-photo download inside preview toolbar (useful for Firefox/Safari large queues)
  if (downloadOneBtn) {
    downloadOneBtn.addEventListener("click", async () => {
      const photo = getActivePhoto();
      if (!photo || isBatchBusy) return;
      const index = state.photos.indexOf(photo);
      await downloadActivePhoto({ photo, photoIndex: index, showNotice });
    });
  }

  // Step 9: Optional AI Dress & Hair (Cloudflare Worker FLUX.2 klein 4B)
  initAiControls({
    getActivePhoto,
    onPhotoAccepted: () => {
      if (uploadController) uploadController.renderPhotoList();
      syncWorkspace();
    },
    onUrlReplaced: (oldUrl) => imageCache.delete(oldUrl),
    showNotice,
  });

  // Step 2: Upload module (with cache eviction & 8-second Undo on delete)
  uploadController = initUpload({
    state,
    createDefaultSettings,
    onStateChange: syncWorkspace,
    onPhotoRemoved: (removed) => {
      if (removed?.originalUrl) imageCache.delete(removed.originalUrl);
      if (removed?.rawUrl) imageCache.delete(removed.rawUrl);
    },
    onPhotoDeleteOffer: showUndoNotice,
    showNotice,
  });

  // Step 8 safeguard: warn before accidentally refreshing/closing with photos loaded
  window.addEventListener("beforeunload", (event) => {
    if (state.photos.length === 0) return;
    event.preventDefault();
    event.returnValue = "";
  });

  // Step 8 convenience: Ctrl/Cmd + S saves individual 300 DPI JPGs
  window.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (downloadBtn && !downloadBtn.disabled && state.photos.length > 0) {
        downloadBtn.click();
      }
    }
  });

  // Step 10 offline resilience: inform operator clearly without blocking local tools
  window.addEventListener("offline", () => {
    showNotice(
      "You are offline. Size, Enhance, and 300 DPI JPG export still work locally.",
      "ইন্টারনেট নেই। সাইজ, আলো ও ৩০০ DPI JPG ডাউনলোড অফলাইনেও কাজ করবে।"
    );
  });
  window.addEventListener("online", () => {
    showNotice("Back online.", "ইন্টারনেট সংযোগ ফিরে এসেছে।");
  });

  setActiveTool(state.activeTool);
  syncWorkspace();
}

initApp();
