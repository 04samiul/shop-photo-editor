/**
 * js/crop.js — Crop & Rotate (Cropper.js pinned) and 4-corner Perspective Fix (OpenCV.js).
 *
 * Step 3 module.
 * - Uses Cropper.js 1.6.2 (pinned CDN version) locked to the selected output size ratio.
 * - Loads OpenCV.js 4.10.0 ONLY when the operator first clicks Fix Tilt (4-Corner).
 * - Preserves photo.rawUrl so "Reset Original" can always undo crops/straightening.
 */

const CROPPER_CSS_URL =
  "https://cdn.jsdelivr.net/npm/cropperjs@1.6.2/dist/cropper.min.css";
const CROPPER_JS_URL =
  "https://cdn.jsdelivr.net/npm/cropperjs@1.6.2/dist/cropper.min.js";
const OPENCV_JS_URL =
  "https://docs.opencv.org/4.10.0/opencv.js";

let cropperLoadPromise = null;
let opencvLoadPromise = null;

/**
 * Load a stylesheet once.
 */
function loadStylesheet(href) {
  if (document.querySelector(`link[href="${href}"]`)) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    link.onload = () => resolve();
    link.onerror = () => reject(new Error("Could not load stylesheet"));
    document.head.appendChild(link);
  });
}

/**
 * Load a script once.
 */
function loadScript(src) {
  const existing = document.querySelector(`script[src="${src}"]`);
  if (existing && existing.dataset.loaded === "true") {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => {
      script.dataset.loaded = "true";
      resolve();
    };
    script.onerror = () => reject(new Error(`Could not load ${src}`));
    document.head.appendChild(script);
  });
}

/**
 * Lazy-load Cropper.js (pinned v1.6.2) on first crop action.
 */
async function ensureCropper() {
  if (window.Cropper) return window.Cropper;
  if (!cropperLoadPromise) {
    cropperLoadPromise = Promise.all([
      loadStylesheet(CROPPER_CSS_URL),
      loadScript(CROPPER_JS_URL),
    ]).then(() => window.Cropper);
    cropperLoadPromise.catch(() => {
      cropperLoadPromise = null;
    });
  }
  return cropperLoadPromise;
}

/**
 * Lazy-load OpenCV.js ONLY when the operator first clicks Fix Tilt (4-Corner).
 */
async function ensureOpenCv() {
  if (window.cv && typeof window.cv.getPerspectiveTransform === "function") {
    return window.cv;
  }
  if (!opencvLoadPromise) {
    opencvLoadPromise = loadScript(OPENCV_JS_URL).then(
      () =>
        new Promise((resolve, reject) => {
          const started = Date.now();
          const checkReady = () => {
            if (window.cv && typeof window.cv.getPerspectiveTransform === "function") {
              resolve(window.cv);
              return;
            }
            if (Date.now() - started > 30000) {
              reject(new Error("OpenCV initialization timed out"));
              return;
            }
            window.setTimeout(checkReady, 120);
          };
          checkReady();
        })
    );
    opencvLoadPromise.catch(() => {
      opencvLoadPromise = null;
    });
  }
  return opencvLoadPromise;
}

/**
 * Create a lightweight thumbnail blob URL from a canvas.
 */
async function makeThumbUrl(sourceCanvas) {
  const scale = Math.min(144 / sourceCanvas.width, 180 / sourceCanvas.height, 1);
  const thumb = document.createElement("canvas");
  thumb.width = Math.max(1, Math.round(sourceCanvas.width * scale));
  thumb.height = Math.max(1, Math.round(sourceCanvas.height * scale));
  thumb.getContext("2d").drawImage(sourceCanvas, 0, 0, thumb.width, thumb.height);
  const blob = await new Promise((resolve) =>
    thumb.toBlob((b) => resolve(b), "image/jpeg", 0.8)
  );
  return blob ? URL.createObjectURL(blob) : null;
}

/**
 * Replace a photo's active working image with a freshly cropped/warped canvas
 * while keeping photo.rawUrl untouched for Reset Original.
 */
async function commitCanvasToPhoto(photo, canvas, onUrlReplaced) {
  if (!photo.rawUrl) {
    photo.rawUrl = photo.originalUrl;
    photo.rawThumbUrl = photo.thumbUrl;
    photo.rawWidth = photo.width;
    photo.rawHeight = photo.height;
  }

  const outputMime = photo.mimeType === "image/png" ? "image/png" : "image/jpeg";
  const quality = outputMime === "image/jpeg" ? 0.95 : undefined;
  const blob = await new Promise((resolve, reject) =>
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error("Failed to encode image"))),
      outputMime,
      quality
    )
  );

  // Evict & revoke previous edited URL if it isn't the preserved original rawUrl
  if (photo.originalUrl && photo.originalUrl !== photo.rawUrl) {
    if (onUrlReplaced) onUrlReplaced(photo.originalUrl);
    URL.revokeObjectURL(photo.originalUrl);
  }
  if (photo.thumbUrl && photo.thumbUrl !== photo.rawThumbUrl) {
    URL.revokeObjectURL(photo.thumbUrl);
  }

  photo.originalUrl = URL.createObjectURL(blob);
  const newThumb = await makeThumbUrl(canvas);
  if (newThumb) photo.thumbUrl = newThumb;
  photo.width = canvas.width;
  photo.height = canvas.height;

  // Geometry changed — clear stale mask & auto-crop rectangle
  photo.bgMaskCanvas = null;
  photo.bgOriginalMask = null;
  photo.bgHistory = [];
  photo.settings.cropRect = null;
}

/**
 * Compute Euclidean distance between two corner points.
 */
function dist(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y);
}

/**
 * Wire Step 3 Crop/Rotate modal (Cropper.js) and 4-corner Perspective modal (OpenCV.js).
 */
export function initCropControls({
  getActivePhoto,
  getOutputDims,
  onPhotoUpdated,
  onUrlReplaced,
  showNotice,
}) {
  const openCropBtn = document.getElementById("btn-open-crop");
  const openPerspectiveBtn = document.getElementById("btn-open-perspective");
  const resetOriginalBtn = document.getElementById("btn-reset-original");

  // Cropper overlay elements
  const cropModal = document.getElementById("crop-modal");
  const cropImg = document.getElementById("crop-image");
  const cropApplyBtn = document.getElementById("btn-crop-apply");
  const cropCancelBtn = document.getElementById("btn-crop-cancel");
  const rotLeftBtn = document.getElementById("btn-rotate-left");
  const rotRightBtn = document.getElementById("btn-rotate-right");
  const tiltSlider = document.getElementById("crop-tilt-slider");
  const tiltValue = document.getElementById("crop-tilt-val");
  const cropRatioLabel = document.getElementById("crop-ratio-label");

  // Perspective overlay elements
  const perspModal = document.getElementById("perspective-modal");
  const perspCanvas = document.getElementById("perspective-canvas");
  const perspApplyBtn = document.getElementById("btn-persp-apply");
  const perspCancelBtn = document.getElementById("btn-persp-cancel");
  const perspStatus = document.getElementById("persp-status");

  let cropperInstance = null;
  let baseRotation = 0;
  let fineTilt = 0;
  let lastFocusedEl = null;

  // Perspective editor state
  let perspImg = null;
  let perspDisplayScale = 1;
  let perspCorners = []; // [TL, TR, BR, BL] in source image coordinates
  let activeHandleIndex = -1;

  function sync() {
    const photo = getActivePhoto();
    if (resetOriginalBtn) {
      resetOriginalBtn.disabled = !(photo && photo.rawUrl && photo.originalUrl !== photo.rawUrl);
    }
  }

  function restoreFocus() {
    if (lastFocusedEl && typeof lastFocusedEl.focus === "function") {
      lastFocusedEl.focus();
    }
    lastFocusedEl = null;
  }

  function closeCropModal() {
    if (cropperInstance) {
      cropperInstance.destroy();
      cropperInstance = null;
    }
    if (cropModal) cropModal.hidden = true;
    if (cropImg) cropImg.removeAttribute("src");
    restoreFocus();
  }

  function closePerspectiveModal() {
    if (perspModal) perspModal.hidden = true;
    perspImg = null;
    activeHandleIndex = -1;
    restoreFocus();
  }

  /**
   * Open Cropper.js locked to the active photo's chosen output aspect ratio.
   */
  async function openCropEditor() {
    const photo = getActivePhoto();
    if (!photo) {
      showNotice(
        "Upload a photo first before cropping.",
        "ক্রপ করার আগে একটি ছবি আপলোড করুন।"
      );
      return;
    }
    if (!cropModal || !cropImg) return;

    lastFocusedEl = document.activeElement;
    showNotice("Loading crop tool...", "ক্রপ টুল লোড হচ্ছে...");
    try {
      const Cropper = await ensureCropper();
      const dims = getOutputDims(photo.settings);
      const ratio = dims.widthPx / dims.heightPx;

      baseRotation = 0;
      fineTilt = 0;
      if (tiltSlider) tiltSlider.value = "0";
      if (tiltValue) tiltValue.textContent = "0°";
      if (cropRatioLabel) cropRatioLabel.textContent = dims.label;

      cropModal.hidden = false;
      if (cropApplyBtn) cropApplyBtn.focus();
      cropImg.src = photo.originalUrl;

      await new Promise((resolve) => {
        if (cropImg.complete) resolve();
        else cropImg.onload = resolve;
      });

      if (cropperInstance) cropperInstance.destroy();
      cropperInstance = new Cropper(cropImg, {
        aspectRatio: ratio,
        viewMode: 1,
        autoCropArea: 0.9,
        responsive: true,
        background: false,
        guides: true,
        center: true,
      });
    } catch (error) {
      closeCropModal();
      showNotice(
        `Could not load Cropper.js: ${error.message}`,
        "ক্রপ টুল লোড করা যায়নি। ইন্টারনেট সংযোগ পরীক্ষা করুন।"
      );
    }
  }

  function updateCropperRotation() {
    if (!cropperInstance) return;
    cropperInstance.rotateTo(baseRotation + fineTilt);
  }

  async function applyCrop() {
    const photo = getActivePhoto();
    if (!photo || !cropperInstance) return;

    const croppedCanvas = cropperInstance.getCroppedCanvas({
      imageSmoothingEnabled: true,
      imageSmoothingQuality: "high",
      fillColor: photo.settings.backgroundColor || "#FFFFFF",
    });

    if (!croppedCanvas) {
      showNotice("Could not crop image.", "ছবি ক্রপ করা যায়নি।");
      return;
    }

    await commitCanvasToPhoto(photo, croppedCanvas, onUrlReplaced);
    closeCropModal();
    sync();
    onPhotoUpdated();
    showNotice("Crop applied.", "ক্রপ সম্পন্ন হয়েছে।");
  }

  /**
   * Draw the image, quad polygon, and 4 draggable handles onto the perspective canvas.
   */
  function drawPerspectiveCanvas() {
    if (!perspCanvas || !perspImg) return;
    const ctx = perspCanvas.getContext("2d");
    const cw = perspCanvas.width;
    const ch = perspCanvas.height;

    ctx.clearRect(0, 0, cw, ch);
    ctx.drawImage(perspImg, 0, 0, cw, ch);

    if (perspCorners.length !== 4) return;
    const pts = perspCorners.map((p) => ({
      x: p.x * perspDisplayScale,
      y: p.y * perspDisplayScale,
    }));

    // Subtle shaded dim outside quad
    ctx.save();
    ctx.fillStyle = "rgba(15, 23, 42, 0.35)";
    ctx.beginPath();
    ctx.rect(0, 0, cw, ch);
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[3].x, pts[3].y);
    ctx.lineTo(pts[2].x, pts[2].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.closePath();
    ctx.fill("evenodd");
    ctx.restore();

    // Crisp quad outline
    ctx.save();
    ctx.strokeStyle = "#1456b8";
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    pts.slice(1).forEach((p) => ctx.lineTo(p.x, p.y));
    ctx.closePath();
    ctx.stroke();

    // Large draggable corner circles (easy on mouse & phone touch)
    const labels = ["TL", "TR", "BR", "BL"];
    pts.forEach((p, idx) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, 13, 0, Math.PI * 2);
      ctx.fillStyle = idx === activeHandleIndex ? "#0f4596" : "#1456b8";
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = "#ffffff";
      ctx.stroke();

      ctx.fillStyle = "#ffffff";
      ctx.font = "600 9px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(labels[idx], p.x, p.y + 0.5);
    });
    ctx.restore();
  }

  /**
   * Open the 4-corner perspective editor (loads OpenCV.js lazily when applied/opened).
   */
  async function openPerspectiveEditor() {
    const photo = getActivePhoto();
    if (!photo) {
      showNotice(
        "Upload a photo first before fixing tilt.",
        "বাঁকা ছবি সোজা করার আগে ছবি আপলোড করুন।"
      );
      return;
    }
    if (!perspModal || !perspCanvas) return;

    lastFocusedEl = document.activeElement;
    perspModal.hidden = false;
    if (perspApplyBtn) perspApplyBtn.focus();
    if (perspStatus) {
      perspStatus.textContent = "Drag the 4 corners around the printed photo · ৪টি কোণা টেনে ঠিক করুন";
    }

    const img = new Image();
    img.src = photo.originalUrl;
    await img.decode();
    perspImg = img;

    // Fit canvas cleanly inside viewport
    const maxW = Math.min(window.innerWidth - 64, 720);
    const maxH = Math.min(window.innerHeight - 230, 520);
    perspDisplayScale = Math.min(maxW / img.naturalWidth, maxH / img.naturalHeight, 1);

    perspCanvas.width = Math.max(1, Math.round(img.naturalWidth * perspDisplayScale));
    perspCanvas.height = Math.max(1, Math.round(img.naturalHeight * perspDisplayScale));

    // Place initial handles 8% inset from edges for easy grabbing
    const padX = img.naturalWidth * 0.08;
    const padY = img.naturalHeight * 0.08;
    perspCorners = [
      { x: padX, y: padY },
      { x: img.naturalWidth - padX, y: padY },
      { x: img.naturalWidth - padX, y: img.naturalHeight - padY },
      { x: padX, y: img.naturalHeight - padY },
    ];

    drawPerspectiveCanvas();

    // Begin lazy OpenCV.js download in background while operator places the 4 corners
    if (perspApplyBtn) perspApplyBtn.disabled = false;
    ensureOpenCv().catch(() => {
      if (perspStatus) {
        perspStatus.textContent =
          "OpenCV.js could not load (check internet).";
      }
    });
  }

  /**
   * Run OpenCV.js perspective warp to flatten the 4-corner quad into a straight photo.
   */
  async function applyPerspective() {
    const photo = getActivePhoto();
    if (!photo || !perspImg || perspCorners.length !== 4) return;

    if (perspApplyBtn) perspApplyBtn.disabled = true;
    if (perspStatus) {
      perspStatus.textContent = "Loading OpenCV.js & straightening photo... / সোজা করা হচ্ছে...";
    }

    try {
      const cv = await ensureOpenCv();

      const [tl, tr, br, bl] = perspCorners;
      const outW = Math.max(64, Math.round(Math.max(dist(tl, tr), dist(bl, br))));
      const outH = Math.max(64, Math.round(Math.max(dist(tl, bl), dist(tr, br))));

      // Draw full-res source onto temp canvas for OpenCV reading
      const srcCanvas = document.createElement("canvas");
      srcCanvas.width = perspImg.naturalWidth;
      srcCanvas.height = perspImg.naturalHeight;
      srcCanvas.getContext("2d").drawImage(perspImg, 0, 0);

      const srcMat = cv.imread(srcCanvas);
      const dstMat = new cv.Mat();
      const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, [
        tl.x, tl.y,
        tr.x, tr.y,
        br.x, br.y,
        bl.x, bl.y,
      ]);
      const dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, [
        0, 0,
        outW - 1, 0,
        outW - 1, outH - 1,
        0, outH - 1,
      ]);

      const matrix = cv.getPerspectiveTransform(srcTri, dstTri);
      cv.warpPerspective(
        srcMat,
        dstMat,
        matrix,
        new cv.Size(outW, outH),
        cv.INTER_CUBIC,
        cv.BORDER_REPLICATE
      );

      const outCanvas = document.createElement("canvas");
      outCanvas.width = outW;
      outCanvas.height = outH;
      cv.imshow(outCanvas, dstMat);

      // Free WASM memory immediately
      srcMat.delete();
      dstMat.delete();
      srcTri.delete();
      dstTri.delete();
      matrix.delete();

      await commitCanvasToPhoto(photo, outCanvas, onUrlReplaced);
      closePerspectiveModal();
      sync();
      onPhotoUpdated();
      showNotice("Photo straightened!", "বাঁকা ছবি সোজা হয়েছে!");
    } catch (error) {
      if (perspStatus) {
        perspStatus.textContent = `Could not straighten: ${error.message}`;
      }
      showNotice(
        `Perspective fix failed: ${error.message}`,
        "বাঁকা ছবি সোজা করা যায়নি। ইন্টারনেট সংযোগ পরীক্ষা করুন।"
      );
    } finally {
      if (perspApplyBtn) perspApplyBtn.disabled = false;
    }
  }

  /**
   * Restore the photo back to its original uncropped uploaded file.
   */
  function resetOriginal() {
    const photo = getActivePhoto();
    if (!photo || !photo.rawUrl) return;

    if (photo.originalUrl && photo.originalUrl !== photo.rawUrl) {
      if (onUrlReplaced) onUrlReplaced(photo.originalUrl);
      URL.revokeObjectURL(photo.originalUrl);
    }
    if (photo.thumbUrl && photo.thumbUrl !== photo.rawThumbUrl) {
      URL.revokeObjectURL(photo.thumbUrl);
    }

    photo.originalUrl = photo.rawUrl;
    photo.thumbUrl = photo.rawThumbUrl;
    photo.width = photo.rawWidth;
    photo.height = photo.rawHeight;
    photo.bgMaskCanvas = null;
    photo.bgOriginalMask = null;
    photo.bgHistory = [];
    photo.settings.cropRect = null;

    sync();
    onPhotoUpdated();
    showNotice("Restored original photo.", "মূল ছবি ফিরিয়ে আনা হয়েছে।");
  }

  // Bind Crop buttons
  if (openCropBtn) openCropBtn.addEventListener("click", openCropEditor);
  if (openPerspectiveBtn) openPerspectiveBtn.addEventListener("click", openPerspectiveEditor);
  if (resetOriginalBtn) resetOriginalBtn.addEventListener("click", resetOriginal);

  if (cropApplyBtn) cropApplyBtn.addEventListener("click", applyCrop);
  if (cropCancelBtn) cropCancelBtn.addEventListener("click", closeCropModal);
  if (rotLeftBtn) {
    rotLeftBtn.addEventListener("click", () => {
      baseRotation -= 90;
      updateCropperRotation();
    });
  }
  if (rotRightBtn) {
    rotRightBtn.addEventListener("click", () => {
      baseRotation += 90;
      updateCropperRotation();
    });
  }
  if (tiltSlider) {
    tiltSlider.addEventListener("input", () => {
      fineTilt = Number(tiltSlider.value) || 0;
      if (tiltValue) tiltValue.textContent = `${fineTilt > 0 ? "+" : ""}${fineTilt}°`;
      updateCropperRotation();
    });
  }

  // Bind Perspective pointer dragging
  if (perspCanvas) {
    const getCanvasPos = (event) => {
      const rect = perspCanvas.getBoundingClientRect();
      const scaleX = perspCanvas.width / rect.width;
      const scaleY = perspCanvas.height / rect.height;
      return {
        x: (event.clientX - rect.left) * scaleX,
        y: (event.clientY - rect.top) * scaleY,
      };
    };

    perspCanvas.addEventListener("pointerdown", (event) => {
      if (!perspImg || perspCorners.length !== 4) return;
      const pos = getCanvasPos(event);
      let nearestIdx = -1;
      let nearestDist = 36; // generous touch hit radius

      perspCorners.forEach((c, idx) => {
        const d = Math.hypot(
          c.x * perspDisplayScale - pos.x,
          c.y * perspDisplayScale - pos.y
        );
        if (d < nearestDist) {
          nearestDist = d;
          nearestIdx = idx;
        }
      });

      if (nearestIdx >= 0) {
        activeHandleIndex = nearestIdx;
        perspCanvas.setPointerCapture(event.pointerId);
        drawPerspectiveCanvas();
      }
    });

    perspCanvas.addEventListener("pointermove", (event) => {
      if (activeHandleIndex < 0 || !perspImg) return;
      const pos = getCanvasPos(event);
      perspCorners[activeHandleIndex] = {
        x: Math.max(0, Math.min(perspImg.naturalWidth, pos.x / perspDisplayScale)),
        y: Math.max(0, Math.min(perspImg.naturalHeight, pos.y / perspDisplayScale)),
      };
      drawPerspectiveCanvas();
    });

    const stopDrag = () => {
      activeHandleIndex = -1;
      drawPerspectiveCanvas();
    };
    perspCanvas.addEventListener("pointerup", stopDrag);
    perspCanvas.addEventListener("pointercancel", stopDrag);
  }

  if (perspApplyBtn) perspApplyBtn.addEventListener("click", applyPerspective);
  if (perspCancelBtn) perspCancelBtn.addEventListener("click", closePerspectiveModal);

  // Backdrop click closes open modal safely
  if (cropModal) {
    cropModal.addEventListener("click", (event) => {
      if (event.target === cropModal) closeCropModal();
    });
  }
  if (perspModal) {
    perspModal.addEventListener("click", (event) => {
      if (event.target === perspModal) closePerspectiveModal();
    });
  }

  // Close on Escape and trap Tab focus inside active modal
  window.addEventListener("keydown", (event) => {
    const activeModal =
      cropModal && !cropModal.hidden
        ? cropModal
        : perspModal && !perspModal.hidden
          ? perspModal
          : null;
    if (!activeModal) return;

    if (event.key === "Escape") {
      if (activeModal === cropModal) closeCropModal();
      else closePerspectiveModal();
      return;
    }

    if (event.key === "Tab") {
      const focusables = Array.from(
        activeModal.querySelectorAll("button:not([disabled]), input:not([disabled]), select:not([disabled])")
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    }
  });

  sync();
  return { sync };
}
