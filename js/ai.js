/**
 * js/ai.js — Optional AI Dress & Hair editing via Cloudflare Worker (FLUX.2 klein 4B).
 *
 * Step 9 module.
 * - No API token ever lives in browser code; calls your deployed Worker URL.
 * - Options: gender, dress (shirt, t-shirt, suit, tie, formal, casual, hijab),
 *   hair (formal, casual), and remove stray hairs.
 * - After AI editing, aligns the result using MediaPipe Face Landmarker and
 *   pastes the ORIGINAL face back with a soft feathered edge so identity never shifts.
 * - Shows a clear Before / After comparison modal with Accept and Reject buttons.
 */

import { getOutputDimensions } from "./size.js";
import { renderPhotoToJpgBlob } from "./export.js";

const WORKER_URL_KEY = "shop_editor_ai_worker_url";
const MEDIAPIPE_BUNDLE_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/vision_bundle.mjs";
const MEDIAPIPE_WASM_URL =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm";
const FACE_MODEL_URL =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";

let faceDetectorPromise = null;

/**
 * Lazy-load MediaPipe Face Landmarker for aligning & pasting the original face back.
 */
async function getFaceDetector() {
  if (faceDetectorPromise) return faceDetectorPromise;
  faceDetectorPromise = (async () => {
    const vision = await import(/* @vite-ignore */ MEDIAPIPE_BUNDLE_URL);
    const { FilesetResolver, FaceLandmarker } = vision;
    const fileset = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);
    try {
      return await FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate: "GPU" },
        runningMode: "IMAGE",
        numFaces: 1,
      });
    } catch {
      return await FaceLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate: "CPU" },
        runningMode: "IMAGE",
        numFaces: 1,
      });
    }
  })();
  faceDetectorPromise.catch(() => {
    faceDetectorPromise = null;
  });
  return faceDetectorPromise;
}

/**
 * Round dimension to a multiple of 64 (FLUX.2 friendly).
 */
function snapTo64(value) {
  return Math.max(256, Math.min(1024, Math.round(value / 64) * 64));
}

/**
 * Compute face center, width, and height in pixels from Face Landmarker points.
 */
function measureFace(landmarks, w, h) {
  let minX = 1;
  let maxX = 0;
  let minY = 1;
  let maxY = 0;
  for (const p of landmarks) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return {
    cx: ((minX + maxX) / 2) * w,
    cy: ((minY + maxY) / 2) * h,
    fw: Math.max(20, (maxX - minX) * w),
    fh: Math.max(20, (maxY - minY) * h),
  };
}

/**
 * Decode a Blob or data URL into an HTMLImageElement.
 */
async function decodeImage(url) {
  const img = new Image();
  img.src = url;
  await img.decode();
  return img;
}

/**
 * Align the original image's face onto the AI result and paste it back
 * using a soft elliptical feathered mask so eyes, nose, mouth, and skin
 * stay 100% authentic to the real customer.
 */
async function compositeOriginalFaceBack(beforeUrl, aiDataUrl) {
  const beforeImg = await decodeImage(beforeUrl);
  const aiImg = await decodeImage(aiDataUrl);

  const outW = beforeImg.naturalWidth;
  const outH = beforeImg.naturalHeight;

  const outCanvas = document.createElement("canvas");
  outCanvas.width = outW;
  outCanvas.height = outH;
  const outCtx = outCanvas.getContext("2d");

  // Draw AI-edited dress/hair result resized to match the original portrait
  outCtx.drawImage(aiImg, 0, 0, outW, outH);

  let faceRestored = false;

  try {
    const detector = await getFaceDetector();
    const beforeDet = detector.detect(beforeImg);
    const aiDet = detector.detect(outCanvas);

    const origFace = beforeDet.faceLandmarks?.[0];
    const aiFace = aiDet.faceLandmarks?.[0];

    if (origFace) {
      const mOrig = measureFace(origFace, outW, outH);
      const mAi = aiFace ? measureFace(aiFace, outW, outH) : mOrig;

      // Subtle scale & offset alignment so original face aligns onto AI head
      const scale = Math.max(0.85, Math.min(1.18, mAi.fh / mOrig.fh));
      const dx = mAi.cx - mOrig.cx * scale;
      const dy = mAi.cy - mOrig.cy * scale;

      const patchCanvas = document.createElement("canvas");
      patchCanvas.width = outW;
      patchCanvas.height = outH;
      const pCtx = patchCanvas.getContext("2d");

      // Draw aligned original face onto patch layer
      pCtx.drawImage(beforeImg, dx, dy, outW * scale, outH * scale);

      // Build soft elliptical mask covering face features (avoiding outer hair/collar)
      const rx = mAi.fw * 0.56;
      const ry = mAi.fh * 0.58;
      const grad = pCtx.createRadialGradient(
        mAi.cx,
        mAi.cy + ry * 0.04,
        Math.min(rx, ry) * 0.52,
        mAi.cx,
        mAi.cy + ry * 0.04,
        Math.max(rx, ry) * 1.05
      );
      grad.addColorStop(0, "rgba(255,255,255,1)");
      grad.addColorStop(0.68, "rgba(255,255,255,0.95)");
      grad.addColorStop(1, "rgba(255,255,255,0)");

      pCtx.globalCompositeOperation = "destination-in";
      pCtx.fillStyle = grad;
      pCtx.beginPath();
      pCtx.ellipse(mAi.cx, mAi.cy + ry * 0.04, rx * 1.15, ry * 1.12, 0, 0, Math.PI * 2);
      pCtx.fill();

      outCtx.drawImage(patchCanvas, 0, 0);
      faceRestored = true;
    }
  } catch {
    // Keep AI result so operator can still inspect Before/After and Accept or Reject
    faceRestored = false;
  }

  return { canvas: outCanvas, faceRestored };
}

/**
 * Create a lightweight thumbnail URL from a canvas.
 */
async function createThumbFromCanvas(canvas) {
  const scale = Math.min(144 / canvas.width, 180 / canvas.height, 1);
  const t = document.createElement("canvas");
  t.width = Math.max(1, Math.round(canvas.width * scale));
  t.height = Math.max(1, Math.round(canvas.height * scale));
  t.getContext("2d").drawImage(canvas, 0, 0, t.width, t.height);
  const blob = await new Promise((r) => t.toBlob(r, "image/jpeg", 0.8));
  return blob ? URL.createObjectURL(blob) : null;
}

/**
 * Validate a Worker URL entered by the shop operator.
 */
function validateWorkerUrl(rawUrl) {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Initialize Step 9 AI Dress & Hair controls and Before/After Accept/Reject modal.
 */
export function initAiControls({
  getActivePhoto,
  onPhotoAccepted,
  onUrlReplaced,
  showNotice,
}) {
  const workerUrlInput = document.getElementById("ai-worker-url");
  const accessKeyInput = document.getElementById("ai-access-key");
  const genderSelect = document.getElementById("ai-gender");
  const dressSelect = document.getElementById("ai-dress");
  const hairSelect = document.getElementById("ai-hair");
  const strayCheckbox = document.getElementById("ai-remove-stray");
  const applyBtn = document.getElementById("btn-ai-generate");

  // Before/After comparison modal
  const modal = document.getElementById("ai-compare-modal");
  const beforeImgEl = document.getElementById("ai-before-img");
  const afterImgEl = document.getElementById("ai-after-img");
  const faceNoteEl = document.getElementById("ai-face-note");
  const rejectBtn = document.getElementById("btn-ai-reject");
  const acceptBtn = document.getElementById("btn-ai-accept");

  let pendingResult = null; // { photo, canvas, previewUrl, beforeUrl }
  let isRunning = false;
  let lastFocusedEl = null;

  // Restore saved Worker URL (never saves access keys in localStorage)
  if (workerUrlInput) {
    try {
      workerUrlInput.value = window.localStorage.getItem(WORKER_URL_KEY) || "";
    } catch {
      // Ignore storage access errors
    }
    workerUrlInput.addEventListener("change", () => {
      try {
        window.localStorage.setItem(WORKER_URL_KEY, workerUrlInput.value.trim());
      } catch {
        // Ignore storage errors
      }
    });
  }

  function closeModal() {
    if (pendingResult?.previewUrl) URL.revokeObjectURL(pendingResult.previewUrl);
    if (pendingResult?.beforeUrl) URL.revokeObjectURL(pendingResult.beforeUrl);
    pendingResult = null;
    if (modal) modal.hidden = true;
    if (beforeImgEl) beforeImgEl.removeAttribute("src");
    if (afterImgEl) afterImgEl.removeAttribute("src");
    if (lastFocusedEl && typeof lastFocusedEl.focus === "function") {
      lastFocusedEl.focus();
    }
    lastFocusedEl = null;
  }

  async function runAiEdit() {
    const photo = getActivePhoto();
    if (!photo) {
      showNotice(
        "Upload a photo first before using AI dress & hair.",
        "AI ব্যবহার করার আগে একটি ছবি আপলোড করুন।"
      );
      return;
    }

    if (!navigator.onLine) {
      showNotice(
        "No internet connection. AI dress & hair requires your Worker online.",
        "ইন্টারনেট সংযোগ নেই। AI এডিটিংয়ের জন্য ইন্টারনেট প্রয়োজন।"
      );
      return;
    }

    const workerUrl = validateWorkerUrl(workerUrlInput?.value);
    if (!workerUrl) {
      showNotice(
        "Enter your deployed Cloudflare Worker HTTPS URL first (see setup guide).",
        "প্রথমে আপনার Cloudflare Worker HTTPS লিংক দিন।"
      );
      if (workerUrlInput) workerUrlInput.focus();
      return;
    }

    if (isRunning) return;
    isRunning = true;
    if (applyBtn) {
      applyBtn.disabled = true;
      applyBtn.textContent = "Generating... / অপেক্ষা করুন";
    }

    try {
      const dims = getOutputDimensions(photo.settings);
      const targetW = snapTo64(dims.widthPx);
      const targetH = snapTo64(dims.heightPx);

      // Export clean current framing + background as input JPEG
      const beforeBlob = await renderPhotoToJpgBlob(
        photo,
        photo.settings.backgroundColor || "#FFFFFF"
      );
      const beforeUrl = URL.createObjectURL(beforeBlob);

      const form = new FormData();
      form.append("image", beforeBlob, "portrait.jpg");
      form.append("gender", genderSelect?.value || "keep");
      form.append("dress", dressSelect?.value || "formal");
      form.append("hair", hairSelect?.value || "formal");
      form.append("removeStrayHairs", String(Boolean(strayCheckbox?.checked)));
      form.append("width", String(targetW));
      form.append("height", String(targetH));

      const headers = {};
      const passKey = (accessKeyInput?.value || "").trim();
      if (passKey) {
        headers["X-Shop-Key"] = passKey;
      }

      const res = await fetch(workerUrl, {
        method: "POST",
        headers,
        body: form,
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 429) {
          throw new Error("AI limit reached. Please wait a minute and try again.");
        }
        if (res.status === 401 || res.status === 403) {
          throw new Error(data.error || "Access denied by Worker (check origin or key).");
        }
        throw new Error(data.error || `Worker error (${res.status})`);
      }

      if (!data.imageBase64) {
        throw new Error("No edited image returned by Worker.");
      }

      const aiDataUrl = `data:${data.mimeType || "image/png"};base64,${data.imageBase64}`;

      // Align & paste the ORIGINAL customer face back with a soft edge
      showNotice(
        "Aligning and restoring original face...",
        "মূল মুখ মিলিয়ে বসানো হচ্ছে..."
      );
      const { canvas, faceRestored } = await compositeOriginalFaceBack(
        beforeUrl,
        aiDataUrl
      );

      const previewBlob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.94));
      const previewUrl = URL.createObjectURL(previewBlob);

      pendingResult = { photo, canvas, previewUrl, beforeUrl };

      if (beforeImgEl) beforeImgEl.src = beforeUrl;
      if (afterImgEl) afterImgEl.src = previewUrl;
      if (faceNoteEl) {
        faceNoteEl.textContent = faceRestored
          ? "Original face pasted back with a soft edge. Compare closely before accepting."
          : "Could not align face landmarks automatically — inspect closely side by side.";
      }
      if (modal) {
        lastFocusedEl = document.activeElement;
        modal.hidden = false;
        if (acceptBtn) acceptBtn.focus();
      }
    } catch (error) {
      showNotice(
        `AI edit failed: ${error.message}`,
        "AI এডিট ব্যর্থ হয়েছে।"
      );
    } finally {
      isRunning = false;
      if (applyBtn) {
        applyBtn.disabled = false;
        applyBtn.textContent = "Generate AI Preview / প্রিভিউ তৈরি";
      }
    }
  }

  async function acceptPendingResult() {
    if (!pendingResult) return;
    const { photo, canvas } = pendingResult;

    if (!photo.rawUrl) {
      photo.rawUrl = photo.originalUrl;
      photo.rawThumbUrl = photo.thumbUrl;
      photo.rawWidth = photo.width;
      photo.rawHeight = photo.height;
    }

    const blob = await new Promise((r) => canvas.toBlob(r, "image/jpeg", 0.95));
    if (photo.originalUrl && photo.originalUrl !== photo.rawUrl) {
      if (onUrlReplaced) onUrlReplaced(photo.originalUrl);
      URL.revokeObjectURL(photo.originalUrl);
    }
    if (photo.thumbUrl && photo.thumbUrl !== photo.rawThumbUrl) {
      URL.revokeObjectURL(photo.thumbUrl);
    }

    photo.originalUrl = URL.createObjectURL(blob);
    const thumb = await createThumbFromCanvas(canvas);
    if (thumb) photo.thumbUrl = thumb;
    photo.width = canvas.width;
    photo.height = canvas.height;
    photo.bgMaskCanvas = null;
    photo.bgOriginalMask = null;
    photo.bgHistory = [];
    photo.settings.cropRect = null;

    closeModal();
    onPhotoAccepted();
    showNotice("Accepted AI dress & hair edit.", "AI এডিট গ্রহণ করা হয়েছে।");
  }

  if (applyBtn) applyBtn.addEventListener("click", runAiEdit);
  if (rejectBtn) rejectBtn.addEventListener("click", closeModal);
  if (acceptBtn) acceptBtn.addEventListener("click", acceptPendingResult);

  if (modal) {
    modal.addEventListener("click", (event) => {
      if (event.target === modal) closeModal();
    });
  }

  // Escape closes compare modal safely; Tab wraps focus inside modal
  window.addEventListener("keydown", (event) => {
    if (!modal || modal.hidden) return;
    if (event.key === "Escape") {
      closeModal();
      return;
    }
    if (event.key === "Tab") {
      const focusables = Array.from(modal.querySelectorAll("button:not([disabled])"));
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

  // Hide Hair dropdown when Hijab is selected (clearer for busy operators)
  if (dressSelect && hairSelect) {
    const syncHairVisibility = () => {
      const isHijab = dressSelect.value === "hijab";
      hairSelect.disabled = isHijab;
    };
    dressSelect.addEventListener("change", syncHairVisibility);
    syncHairVisibility();
  }

  return { sync() {} };
}
