/**
 * js/enhance.js — Gentle natural lighting enhancement.
 *
 * Step 7 module.
 * - Presets: Light (হালকা), Studio (স্টুডিও), Reset (রিসেট).
 * - Sliders: Brightness, Contrast, Warmth (-50 to +50).
 * - Pure pixel tone curves only — never reshapes or smooths facial features.
 * - "Hold to see original" works with both mouse and touchscreens.
 */

export const ENHANCE_PRESETS = {
  none: { brightness: 0, contrast: 0, warmth: 0 },
  light: { brightness: 10, contrast: 8, warmth: 4 },
  studio: { brightness: 16, contrast: 14, warmth: 2 },
};

/**
 * Clamp a channel byte to [0, 255].
 */
function clampByte(value) {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return value | 0;
}

/**
 * Check if enhance settings actually change the image.
 */
export function hasActiveEnhance(enhance) {
  if (!enhance) return false;
  return (
    Number(enhance.brightness) !== 0 ||
    Number(enhance.contrast) !== 0 ||
    Number(enhance.warmth) !== 0
  );
}

/**
 * Apply natural brightness, contrast, and warmth directly to a canvas context.
 * Leaves alpha intact so solid backgrounds stay pure white/blue.
 */
export function applyEnhanceToCanvas(ctx, width, height, enhance) {
  if (!hasActiveEnhance(enhance) || width <= 0 || height <= 0) return;

  const brightness = Number(enhance.brightness || 0) * 1.1; // gentle shift
  const contrastRaw = Number(enhance.contrast || 0);
  // Smooth contrast factor (~0.62 to ~1.55)
  const contrast = 1 + contrastRaw / 95;
  const warmth = Number(enhance.warmth || 0) * 0.55;

  const imgData = ctx.getImageData(0, 0, width, height);
  const px = imgData.data;

  for (let i = 0; i < px.length; i += 4) {
    // Skip fully transparent pixels (background cutout stays untouched)
    if (px[i + 3] === 0) continue;

    let r = px[i];
    let g = px[i + 1];
    let b = px[i + 2];

    // 1. Brightness
    r += brightness;
    g += brightness;
    b += brightness;

    // 2. Contrast around mid-gray (128)
    r = (r - 128) * contrast + 128;
    g = (g - 128) * contrast + 128;
    b = (b - 128) * contrast + 128;

    // 3. Warmth (subtle red/blue balance preserving skin tones)
    r += warmth;
    b -= warmth;

    px[i] = clampByte(r);
    px[i + 1] = clampByte(g);
    px[i + 2] = clampByte(b);
  }

  ctx.putImageData(imgData, 0, 0);
}

/**
 * Wire Enhance tab presets, sliders, Reset, and "Hold to see original".
 */
export function initEnhanceControls({
  getEditableSettings,
  onEnhanceChange,
  onHoldOriginalChange,
}) {
  const presetButtons = Array.from(document.querySelectorAll("[data-enhance-preset]"));
  const brightnessSlider = document.getElementById("enhance-brightness");
  const contrastSlider = document.getElementById("enhance-contrast");
  const warmthSlider = document.getElementById("enhance-warmth");

  const brightnessVal = document.getElementById("enhance-brightness-val");
  const contrastVal = document.getElementById("enhance-contrast-val");
  const warmthVal = document.getElementById("enhance-warmth-val");

  const resetBtn = document.getElementById("btn-enhance-reset");
  const holdButtons = Array.from(document.querySelectorAll("[data-hold-original]"));

  function ensureEnhance(settings) {
    if (!settings.enhance) {
      settings.enhance = { preset: "none", brightness: 0, contrast: 0, warmth: 0 };
    }
    return settings.enhance;
  }

  function formatSigned(num) {
    const n = Number(num) || 0;
    return n > 0 ? `+${n}` : String(n);
  }

  function sync() {
    const enhance = ensureEnhance(getEditableSettings());

    presetButtons.forEach((btn) => {
      const isMatch = btn.dataset.enhancePreset === enhance.preset;
      btn.classList.toggle("is-active", isMatch);
      btn.setAttribute("aria-pressed", String(isMatch));
    });

    if (brightnessSlider) brightnessSlider.value = String(enhance.brightness);
    if (contrastSlider) contrastSlider.value = String(enhance.contrast);
    if (warmthSlider) warmthSlider.value = String(enhance.warmth);

    if (brightnessVal) brightnessVal.textContent = formatSigned(enhance.brightness);
    if (contrastVal) contrastVal.textContent = formatSigned(enhance.contrast);
    if (warmthVal) warmthVal.textContent = formatSigned(enhance.warmth);

    if (resetBtn) {
      resetBtn.disabled = !hasActiveEnhance(enhance);
    }
  }

  function setSliderValue(key, value) {
    const enhance = ensureEnhance(getEditableSettings());
    enhance[key] = Number(value) || 0;
    enhance.preset = "custom";
    sync();
    onEnhanceChange();
  }

  // Preset buttons: Light / Studio
  presetButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const presetKey = btn.dataset.enhancePreset;
      const values = ENHANCE_PRESETS[presetKey];
      if (!values) return;
      const enhance = ensureEnhance(getEditableSettings());
      enhance.preset = presetKey;
      enhance.brightness = values.brightness;
      enhance.contrast = values.contrast;
      enhance.warmth = values.warmth;
      sync();
      onEnhanceChange();
    });
  });

  if (brightnessSlider) {
    brightnessSlider.addEventListener("input", (e) => setSliderValue("brightness", e.target.value));
  }
  if (contrastSlider) {
    contrastSlider.addEventListener("input", (e) => setSliderValue("contrast", e.target.value));
  }
  if (warmthSlider) {
    warmthSlider.addEventListener("input", (e) => setSliderValue("warmth", e.target.value));
  }

  if (resetBtn) {
    resetBtn.addEventListener("click", () => {
      const enhance = ensureEnhance(getEditableSettings());
      enhance.preset = "none";
      enhance.brightness = 0;
      enhance.contrast = 0;
      enhance.warmth = 0;
      sync();
      onEnhanceChange();
    });
  }

  // "Hold to see original" (pointer events handle both mouse and touch)
  const startHold = (event) => {
    event.preventDefault();
    holdButtons.forEach((b) => b.classList.add("is-holding"));
    onHoldOriginalChange(true);
  };
  const endHold = () => {
    holdButtons.forEach((b) => b.classList.remove("is-holding"));
    onHoldOriginalChange(false);
  };

  holdButtons.forEach((btn) => {
    btn.addEventListener("pointerdown", startHold);
    btn.addEventListener("pointerup", endHold);
    btn.addEventListener("pointerleave", endHold);
    btn.addEventListener("pointercancel", endHold);
    btn.addEventListener("keydown", (event) => {
      if (event.key === " " || event.key === "Enter") {
        startHold(event);
      }
    });
    btn.addEventListener("keyup", (event) => {
      if (event.key === " " || event.key === "Enter") {
        endHold();
      }
    });
  });

  sync();
  return { sync };
}
