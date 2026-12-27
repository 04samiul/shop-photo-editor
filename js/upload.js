/**
 * js/upload.js — Single & batch photo upload, drag-and-drop,
 * thumbnail generation, EXIF phone rotation handling,
 * non-image file rejection, select, and remove.
 *
 * Step 2 module. Connects to js/app.js via initUpload(hooks).
 */

const MAX_NORMALIZED_EDGE = 2400; // Keeps batch memory safe on shop laptops/phones
const THUMB_MAX_WIDTH = 144;
const THUMB_MAX_HEIGHT = 180;

const ALLOWED_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
  "image/bmp",
  "image/gif",
]);

const ALLOWED_EXTENSIONS = /\.(jpe?g|png|webp|bmp|gif)$/i;

let nextPhotoCounter = 1;

/**
 * Check whether a File looks like a supported raster image.
 * Rejects PDFs, docs, videos, SVGs, and unknown binaries.
 */
function isSupportedImage(file) {
  if (!file) return false;
  if (file.type) {
    return ALLOWED_MIME_TYPES.has(file.type.toLowerCase());
  }
  return ALLOWED_EXTENSIONS.test(file.name || "");
}

/**
 * Read JPEG EXIF orientation tag (0x0112) as fallback for older browsers.
 * Returns 1 (normal) when absent or unreadable.
 */
async function readJpegOrientation(file) {
  try {
    const slice = file.slice(0, 65536);
    const buffer = await slice.arrayBuffer();
    const view = new DataView(buffer);

    if (view.byteLength < 4 || view.getUint16(0, false) !== 0xffd8) {
      return 1;
    }

    let offset = 2;
    while (offset + 4 < view.byteLength) {
      const marker = view.getUint16(offset, false);
      offset += 2;

      if (marker === 0xffe1) {
        // APP1 EXIF segment
        const exifHeader = offset + 2;
        if (
          exifHeader + 10 > view.byteLength ||
          view.getUint32(exifHeader, false) !== 0x45786966
        ) {
          return 1;
        }
        const tiffStart = exifHeader + 6;
        const littleEndian = view.getUint16(tiffStart, false) === 0x4949;
        const ifdOffset = tiffStart + view.getUint32(tiffStart + 4, littleEndian);
        if (ifdOffset + 2 > view.byteLength) return 1;

        const entries = view.getUint16(ifdOffset, littleEndian);
        for (let i = 0; i < entries; i += 1) {
          const entryOffset = ifdOffset + 2 + i * 12;
          if (entryOffset + 12 > view.byteLength) break;
          if (view.getUint16(entryOffset, littleEndian) === 0x0112) {
            return view.getUint16(entryOffset + 8, littleEndian) || 1;
          }
        }
        return 1;
      }

      if ((marker & 0xff00) !== 0xff00) break;
      const segmentLength = view.getUint16(offset, false);
      if (segmentLength < 2) break;
      offset += segmentLength;
    }
  } catch {
    // Ignore EXIF read failures and default to normal orientation
  }
  return 1;
}

/**
 * Apply EXIF orientation transform to a 2D canvas context.
 */
function applyExifTransform(ctx, orientation, width, height) {
  switch (orientation) {
    case 2:
      ctx.transform(-1, 0, 0, 1, width, 0);
      break;
    case 3:
      ctx.transform(-1, 0, 0, -1, width, height);
      break;
    case 4:
      ctx.transform(1, 0, 0, -1, 0, height);
      break;
    case 5:
      ctx.transform(0, 1, 1, 0, 0, 0);
      break;
    case 6:
      ctx.transform(0, 1, -1, 0, height, 0);
      break;
    case 7:
      ctx.transform(0, -1, -1, 0, height, width);
      break;
    case 8:
      ctx.transform(0, -1, 1, 0, 0, width);
      break;
    default:
      break;
  }
}

/**
 * Convert a canvas to a Blob (Promise wrapper).
 */
function canvasToBlob(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) {
          resolve(blob);
        } else {
          reject(new Error("Could not encode canvas image"));
        }
      },
      type,
      quality
    );
  });
}

/**
 * Scale dimensions down if an edge exceeds maxEdge while preserving aspect ratio.
 */
function fitInside(width, height, maxEdge) {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) {
    return { width, height };
  }
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Load an image from a File, bake phone EXIF orientation into upright pixels,
 * and generate a small fast thumbnail for the left photo list.
 */
async function decodeAndNormalizeImage(file) {
  let source = null;
  let srcWidth = 0;
  let srcHeight = 0;
  let orientation = 1;
  let closeSource = () => {};

  if (typeof window.createImageBitmap === "function") {
    try {
      // Respect phone camera rotation natively when supported
      const bitmap = await window.createImageBitmap(file, {
        imageOrientation: "from-image",
      });
      source = bitmap;
      srcWidth = bitmap.width;
      srcHeight = bitmap.height;
      orientation = 1;
      closeSource = () => bitmap.close();
    } catch {
      source = null;
    }
  }

  // Fallback for browsers without imageOrientation option support
  if (!source) {
    const tempUrl = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error("Unreadable image file"));
        el.src = tempUrl;
      });
      source = img;
      srcWidth = img.naturalWidth;
      srcHeight = img.naturalHeight;
      orientation = file.type === "image/jpeg" ? await readJpegOrientation(file) : 1;
      closeSource = () => URL.revokeObjectURL(tempUrl);
    } catch (error) {
      URL.revokeObjectURL(tempUrl);
      throw error;
    }
  }

  try {
    const isSwapped = orientation >= 5 && orientation <= 8;
    const orientedW = isSwapped ? srcHeight : srcWidth;
    const orientedH = isSwapped ? srcWidth : srcHeight;

    // 1. Upright working canvas (capped for fast batch handling)
    const target = fitInside(orientedW, orientedH, MAX_NORMALIZED_EDGE);
    const workCanvas = document.createElement("canvas");
    workCanvas.width = target.width;
    workCanvas.height = target.height;
    const workCtx = workCanvas.getContext("2d");

    if (orientation === 1) {
      workCtx.drawImage(source, 0, 0, target.width, target.height);
    } else {
      const scale = target.width / orientedW;
      workCtx.save();
      workCtx.scale(scale, scale);
      applyExifTransform(workCtx, orientation, srcWidth, srcHeight);
      workCtx.drawImage(source, 0, 0, srcWidth, srcHeight);
      workCtx.restore();
    }

    // 2. Small thumbnail canvas for crisp, smooth scrolling
    const thumbScale = Math.min(
      THUMB_MAX_WIDTH / target.width,
      THUMB_MAX_HEIGHT / target.height,
      1
    );
    const thumbCanvas = document.createElement("canvas");
    thumbCanvas.width = Math.max(1, Math.round(target.width * thumbScale));
    thumbCanvas.height = Math.max(1, Math.round(target.height * thumbScale));
    const thumbCtx = thumbCanvas.getContext("2d");
    thumbCtx.drawImage(workCanvas, 0, 0, thumbCanvas.width, thumbCanvas.height);

    // Keep PNG transparency intact during editing; final JPG export happens in Step 4
    const outputMime =
      file.type === "image/png" || file.type === "image/webp"
        ? "image/png"
        : "image/jpeg";
    const quality = outputMime === "image/jpeg" ? 0.94 : undefined;

    const [originalBlob, thumbBlob] = await Promise.all([
      canvasToBlob(workCanvas, outputMime, quality),
      canvasToBlob(thumbCanvas, "image/jpeg", 0.8),
    ]);

    return {
      width: target.width,
      height: target.height,
      originalUrl: URL.createObjectURL(originalBlob),
      thumbUrl: URL.createObjectURL(thumbBlob),
      mimeType: outputMime,
    };
  } finally {
    closeSource();
  }
}

/**
 * Release object URLs when a photo is removed to avoid memory leaks.
 */
function revokePhotoUrls(photo) {
  if (!photo) return;
  if (photo.originalUrl) URL.revokeObjectURL(photo.originalUrl);
  if (photo.rawUrl && photo.rawUrl !== photo.originalUrl) {
    URL.revokeObjectURL(photo.rawUrl);
  }
  if (photo.thumbUrl) URL.revokeObjectURL(photo.thumbUrl);
  if (photo.rawThumbUrl && photo.rawThumbUrl !== photo.thumbUrl) {
    URL.revokeObjectURL(photo.rawThumbUrl);
  }
}

/**
 * Build a readable summary message after a single or batch upload.
 */
function buildUploadSummary(addedCount, rejectedFiles, failedCount) {
  const enParts = [];
  const bnParts = [];

  if (addedCount > 0) {
    enParts.push(
      addedCount === 1 ? "Added 1 photo" : `Added ${addedCount} photos`
    );
    bnParts.push(`${addedCount}টি ছবি যোগ হয়েছে`);
  }

  if (rejectedFiles.length > 0) {
    const sampleName = rejectedFiles[0];
    enParts.push(
      rejectedFiles.length === 1
        ? `Rejected non-image file (${sampleName})`
        : `Rejected ${rejectedFiles.length} non-image files`
    );
    bnParts.push(
      `${rejectedFiles.length}টি ছবি নয় এমন ফাইল বাদ দেওয়া হয়েছে`
    );
  }

  if (failedCount > 0) {
    enParts.push(`Could not open ${failedCount} file(s)`);
    bnParts.push(`${failedCount}টি ফাইল পড়া যায়নি`);
  }

  return {
    en: enParts.join(" · "),
    bn: bnParts.join(" · "),
  };
}

/**
 * Initialize upload controls, drag-and-drop, thumbnail list, select, and remove.
 */
export function initUpload({
  state,
  createDefaultSettings,
  onStateChange,
  onPhotoRemoved,
  onPhotoDeleteOffer,
  showNotice,
}) {
  const fileInput = document.getElementById("photo-file-input");
  const photoListEl = document.getElementById("photo-list");
  const photoCountEl = document.getElementById("photo-count");
  const previewStageEl = document.getElementById("preview-stage");
  const headerAddBtn = document.getElementById("btn-add-photos-header");

  let clearArmed = false;
  let clearArmTimer = null;
  let pendingUndo = null; // { photo, index, timer }

  const PRESET_SHORT_LABELS = {
    passport: "Passport",
    stamp: "Stamp",
    cm4: "4 cm",
    custom: "Custom",
  };

  if (!fileInput || !photoListEl) return;

  /**
   * Open the native file picker (supports single or multiple photos).
   */
  function openFilePicker() {
    fileInput.value = "";
    fileInput.click();
  }

  /**
   * Render the left-hand photo list (empty drop state OR scrollable thumbnails).
   */
  function renderPhotoList() {
    if (photoCountEl) {
      photoCountEl.textContent = String(state.photos.length);
    }

    photoListEl.replaceChildren();

    // Empty state when no photos are loaded
    if (state.photos.length === 0) {
      const emptyBox = document.createElement("div");
      emptyBox.className = "empty-photos";
      emptyBox.innerHTML = `
        <svg
          class="empty-icon"
          width="36"
          height="36"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="9" cy="10" r="2" />
          <path d="M21 15l-4.5-4.5L7 20" />
        </svg>
        <p class="empty-title">No photos yet</p>
        <p class="empty-bn">এখনও কোনো ছবি নেই</p>
        <p class="empty-hint">
          Drag &amp; drop photos here, or click upload for single or batch files.
        </p>
      `;

      const uploadBtn = document.createElement("button");
      uploadBtn.type = "button";
      uploadBtn.className = "btn btn-primary btn-block";
      uploadBtn.textContent = "Upload / আপলোড";
      uploadBtn.addEventListener("click", openFilePicker);
      emptyBox.appendChild(uploadBtn);

      photoListEl.appendChild(emptyBox);
      return;
    }

    // Populated toolbar: quick add more + clear all
    const toolbar = document.createElement("div");
    toolbar.className = "list-actions";

    const addMoreBtn = document.createElement("button");
    addMoreBtn.type = "button";
    addMoreBtn.className = "btn btn-primary btn-sm";
    addMoreBtn.textContent = "Add More / আরও";
    addMoreBtn.addEventListener("click", openFilePicker);

    const clearAllBtn = document.createElement("button");
    clearAllBtn.type = "button";
    clearAllBtn.className = clearArmed
      ? "btn btn-sm btn-danger-confirm"
      : "btn btn-secondary btn-sm";
    clearAllBtn.textContent = clearArmed
      ? "Confirm? / নিশ্চিত?"
      : "Clear / মুছুন";
    clearAllBtn.addEventListener("click", () => {
      if (!clearArmed) {
        // Two-tap guard prevents accidentally wiping a 30-photo queue
        clearArmed = true;
        renderPhotoList();
        if (clearArmTimer) window.clearTimeout(clearArmTimer);
        clearArmTimer = window.setTimeout(() => {
          clearArmed = false;
          renderPhotoList();
        }, 4000);
        return;
      }
      clearArmed = false;
      if (clearArmTimer) window.clearTimeout(clearArmTimer);
      clearAllPhotos();
    });

    toolbar.append(addMoreBtn, clearAllBtn);
    photoListEl.appendChild(toolbar);

    // Scrollable thumbnail items
    const itemsWrap = document.createElement("div");
    itemsWrap.className = "photo-items";
    itemsWrap.setAttribute("role", "list");

    state.photos.forEach((photo, index) => {
      const isSelected = photo.id === state.activePhotoId;
      const item = document.createElement("div");
      item.className = `photo-item${isSelected ? " is-active" : ""}`;
      item.setAttribute("role", "listitem");

      // Select button covering thumbnail + text
      const selectBtn = document.createElement("button");
      selectBtn.type = "button";
      selectBtn.className = "photo-select-btn";
      selectBtn.setAttribute("aria-pressed", String(isSelected));
      selectBtn.setAttribute("aria-label", `Select photo ${index + 1}: ${photo.name}`);
      selectBtn.addEventListener("click", () => selectPhoto(photo.id));
      selectBtn.addEventListener("keydown", (event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        const delta = event.key === "ArrowDown" ? 1 : -1;
        const targetIndex = (index + delta + state.photos.length) % state.photos.length;
        selectPhoto(state.photos[targetIndex].id);
        const nextBtn = itemsWrap.querySelectorAll(".photo-select-btn")[targetIndex];
        if (nextBtn) nextBtn.focus();
      });

      const thumb = document.createElement("img");
      thumb.className = "photo-thumb";
      thumb.src = photo.thumbUrl;
      thumb.alt = photo.name;
      thumb.loading = "lazy";

      const info = document.createElement("div");
      info.className = "photo-info";

      const title = document.createElement("span");
      title.className = "photo-name";
      title.textContent = `${String(index + 1).padStart(2, "0")} · ${photo.name}`;
      title.title = photo.name;

      const meta = document.createElement("span");
      meta.className = "photo-meta mono";
      const presetLabel =
        PRESET_SHORT_LABELS[photo.settings.sizePreset] || photo.settings.sizePreset;
      meta.textContent = `${photo.width}×${photo.height} · ${presetLabel}`;

      info.append(title, meta);

      // Clear text flag when batch face detection ran (never hue-only)
      if (photo.flag === "no-face") {
        const flagEl = document.createElement("span");
        flagEl.className = "photo-flag flag-warn";
        flagEl.textContent = "No face · মুখ নেই";
        info.appendChild(flagEl);
      } else if (photo.flag === "multi-face") {
        const flagEl = document.createElement("span");
        flagEl.className = "photo-flag flag-warn";
        flagEl.textContent = "2+ faces · একাধিক মুখ";
        info.appendChild(flagEl);
      } else if (photo.flag === "ok") {
        const flagEl = document.createElement("span");
        flagEl.className = "photo-flag flag-ok";
        flagEl.textContent = "Ready · প্রস্তুত";
        info.appendChild(flagEl);
      }

      selectBtn.append(thumb, info);

      // Remove button
      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "photo-remove-btn";
      removeBtn.setAttribute("aria-label", `Remove ${photo.name}`);
      removeBtn.title = "Remove / বাদ দিন";
      removeBtn.textContent = "×";
      removeBtn.addEventListener("click", (event) => {
        event.stopPropagation();
        removePhoto(photo.id);
      });

      item.append(selectBtn, removeBtn);
      itemsWrap.appendChild(item);
    });

    photoListEl.appendChild(itemsWrap);
  }

  /**
   * Select a photo by id and notify app.js to sync preview + tool settings.
   */
  function selectPhoto(photoId) {
    if (state.activePhotoId === photoId) return;
    state.activePhotoId = photoId;
    renderPhotoList();
    onStateChange();
  }

  /**
   * Finalize any pending deleted photo and release its memory.
   */
  function flushPendingUndo() {
    if (!pendingUndo) return;
    window.clearTimeout(pendingUndo.timer);
    if (onPhotoRemoved) onPhotoRemoved(pendingUndo.photo);
    revokePhotoUrls(pendingUndo.photo);
    pendingUndo = null;
  }

  /**
   * Restore the most recently removed photo back to its original position.
   */
  function undoLastRemove() {
    if (!pendingUndo) return;
    const { photo, index, timer } = pendingUndo;
    window.clearTimeout(timer);
    pendingUndo = null;

    const insertAt = Math.min(index, state.photos.length);
    state.photos.splice(insertAt, 0, photo);
    state.activePhotoId = photo.id;
    renderPhotoList();
    onStateChange();
    showNotice(`Restored ${photo.name}`, "ছবিটি ফিরিয়ে আনা হয়েছে");
  }

  /**
   * Remove a single photo with an 8-second Undo window so mis-taps never lose work.
   */
  function removePhoto(photoId) {
    const idx = state.photos.findIndex((p) => p.id === photoId);
    if (idx === -1) return;

    flushPendingUndo();

    const [removed] = state.photos.splice(idx, 1);

    if (state.activePhotoId === photoId) {
      const next = state.photos[idx] || state.photos[idx - 1] || null;
      state.activePhotoId = next ? next.id : null;
    }

    const timer = window.setTimeout(flushPendingUndo, 8000);
    pendingUndo = { photo: removed, index: idx, timer };

    renderPhotoList();
    onStateChange();
    if (onPhotoDeleteOffer) {
      onPhotoDeleteOffer(removed.name, undoLastRemove);
    } else {
      showNotice(`Removed ${removed.name}`, "ছবিটি তালিকা থেকে বাদ দেওয়া হয়েছে");
    }
  }

  /**
   * Clear all loaded photos and free their memory.
   */
  function clearAllPhotos() {
    flushPendingUndo();
    state.photos.forEach((photo) => {
      if (onPhotoRemoved) onPhotoRemoved(photo);
      revokePhotoUrls(photo);
    });
    state.photos = [];
    state.activePhotoId = null;
    renderPhotoList();
    onStateChange();
    showNotice("Cleared all photos", "সব ছবি মুছে ফেলা হয়েছে");
  }

  /**
   * Process one or many dropped/selected files.
   * Rejects non-image files and decodes phone rotation upright.
   */
  async function handleFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    const validFiles = [];
    const rejectedNames = [];

    files.forEach((file) => {
      if (isSupportedImage(file)) {
        validFiles.push(file);
      } else {
        rejectedNames.push(file.name || "unknown");
      }
    });

    let addedCount = 0;
    let failedCount = 0;
    let firstAddedId = null;

    if (validFiles.length > 0) {
      showNotice(
        `Loading ${validFiles.length} photo(s)...`,
        `${validFiles.length}টি ছবি লোড হচ্ছে...`
      );
    }

    for (const file of validFiles) {
      try {
        const decoded = await decodeAndNormalizeImage(file);
        const id = `photo-${Date.now()}-${nextPhotoCounter++}`;

        const photo = {
          id,
          name: file.name || `photo-${nextPhotoCounter}.jpg`,
          sizeBytes: file.size || 0,
          width: decoded.width,
          height: decoded.height,
          mimeType: decoded.mimeType,
          originalUrl: decoded.originalUrl,
          thumbUrl: decoded.thumbUrl,
          // Separate settings object per photo so edits stay independent
          settings: createDefaultSettings(),
        };

        state.photos.push(photo);
        if (!firstAddedId) firstAddedId = id;
        addedCount += 1;
      } catch {
        failedCount += 1;
      }
    }

    // Automatically select the first newly loaded photo if none is active
    if (!state.activePhotoId && firstAddedId) {
      state.activePhotoId = firstAddedId;
    }

    renderPhotoList();
    onStateChange();

    const summary = buildUploadSummary(addedCount, rejectedNames, failedCount);
    if (summary.en) {
      showNotice(summary.en, summary.bn);
    }
  }

  /**
   * Wire drag-and-drop highlight and file drop handlers onto a zone element.
   */
  function attachDropZone(element) {
    if (!element) return;
    let dragDepth = 0;

    element.addEventListener("dragenter", (event) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      dragDepth += 1;
      element.classList.add("is-drag-over");
    });

    element.addEventListener("dragover", (event) => {
      if (!event.dataTransfer?.types?.includes("Files")) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
    });

    element.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        element.classList.remove("is-drag-over");
      }
    });

    element.addEventListener("drop", (event) => {
      event.preventDefault();
      dragDepth = 0;
      element.classList.remove("is-drag-over");
      if (event.dataTransfer?.files?.length) {
        handleFiles(event.dataTransfer.files);
      }
    });
  }

  // Bind controls
  if (headerAddBtn) {
    headerAddBtn.addEventListener("click", openFilePicker);
  }

  fileInput.addEventListener("change", (event) => {
    handleFiles(event.target.files);
  });

  // Prevent browser from opening dropped images in a new page anywhere outside zones
  window.addEventListener("dragover", (event) => {
    if (event.dataTransfer?.types?.includes("Files")) {
      event.preventDefault();
    }
  });
  window.addEventListener("drop", (event) => {
    if (event.dataTransfer?.types?.includes("Files")) {
      event.preventDefault();
    }
  });

  attachDropZone(photoListEl);
  attachDropZone(previewStageEl);

  // Initial render
  renderPhotoList();

  return {
    renderPhotoList,
    openFilePicker,
  };
}
