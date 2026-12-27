/**
 * js/size.js — Photo size presets and exact 300 DPI pixel conversion.
 *
 * Step 4 module.
 * Presets:
 * - Passport: 1.5 × 1.9 in (450 × 570 px at 300 DPI)
 * - Stamp:    0.9 × 1 in   (270 × 300 px at 300 DPI)
 * - 4 cm:     editable width & height in cm (defaults to 4 × 4 cm)
 * - Custom:   editable width & height in mm, cm, or inch
 */

export const EXPORT_DPI = 300;
const MM_PER_INCH = 25.4;
const MIN_MM = 10;
const MAX_MM = 300;

const UNIT_FACTORS = {
  mm: 1,
  cm: 10,
  in: MM_PER_INCH,
};

export const PRESET_DEFINITIONS = {
  passport: {
    key: "passport",
    nameEn: "Passport",
    nameBn: "পাসপোর্ট",
    widthIn: 1.5,
    heightIn: 1.9,
    widthMm: 1.5 * MM_PER_INCH, // 38.1 mm -> 450 px at 300 DPI
    heightMm: 1.9 * MM_PER_INCH, // 48.26 mm -> 570 px at 300 DPI
  },
  stamp: {
    key: "stamp",
    nameEn: "Stamp",
    nameBn: "স্ট্যাম্প",
    widthIn: 0.9,
    heightIn: 1,
    widthMm: 0.9 * MM_PER_INCH, // 22.86 mm -> 270 px at 300 DPI
    heightMm: 1 * MM_PER_INCH, // 25.4 mm -> 300 px at 300 DPI
  },
  cm4: {
    key: "cm4",
    nameEn: "4 cm",
    nameBn: "৪ সেমি",
    widthMm: 40,
    heightMm: 40,
  },
  custom: {
    key: "custom",
    nameEn: "Custom",
    nameBn: "কাস্টম",
    widthMm: 1.5 * MM_PER_INCH,
    heightMm: 1.9 * MM_PER_INCH,
  },
};

/**
 * Convert millimetres to whole pixels at 300 DPI.
 */
export function mmToPx(mm, dpi = EXPORT_DPI) {
  return Math.max(1, Math.round((mm / MM_PER_INCH) * dpi));
}

/**
 * Clamp a user-entered dimension in millimetres to a safe printable range.
 */
function clampMm(value, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.min(MAX_MM, Math.max(MIN_MM, num));
}

/**
 * Format numeric values cleanly (strips trailing zeros like 1.0 or 1.50).
 */
function formatNum(value, decimals = 2) {
  const fixed = Number(value).toFixed(decimals);
  return fixed.replace(/\.?0+$/, "");
}

/**
 * Normalize unit string to one of "mm", "cm", or "in".
 */
function normalizeUnit(unit) {
  return UNIT_FACTORS[unit] ? unit : "mm";
}

/**
 * Compute exact output dimensions, aspect ratio, and labels for a settings object.
 */
export function getOutputDimensions(settings = {}) {
  const key = PRESET_DEFINITIONS[settings.sizePreset] ? settings.sizePreset : "passport";
  const def = PRESET_DEFINITIONS[key];

  let widthMm = def.widthMm;
  let heightMm = def.heightMm;

  if (key === "cm4") {
    widthMm = clampMm(settings.cm4WidthMm, 40);
    heightMm = clampMm(settings.cm4HeightMm, 40);
  } else if (key === "custom") {
    widthMm = clampMm(settings.customWidthMm, PRESET_DEFINITIONS.passport.widthMm);
    heightMm = clampMm(settings.customHeightMm, PRESET_DEFINITIONS.passport.heightMm);
  }

  const widthPx = mmToPx(widthMm, EXPORT_DPI);
  const heightPx = mmToPx(heightMm, EXPORT_DPI);

  let label = `${def.nameEn} ${formatNum(widthMm)} × ${formatNum(heightMm)} mm`;
  let specDimText = `${formatNum(widthMm)} × ${formatNum(heightMm)} mm`;

  if (key === "passport" || key === "stamp") {
    specDimText = `${formatNum(def.widthIn)} × ${formatNum(def.heightIn)} in`;
    label = `${def.nameEn} ${specDimText}`;
  } else if (key === "cm4") {
    specDimText = `${formatNum(widthMm / 10)} × ${formatNum(heightMm / 10)} cm`;
    label = `4 cm (${specDimText})`;
  } else if (key === "custom") {
    const unit = normalizeUnit(settings.customUnit);
    const factor = UNIT_FACTORS[unit];
    specDimText = `${formatNum(widthMm / factor)} × ${formatNum(heightMm / factor)} ${unit}`;
    label = `Custom ${specDimText}`;
  }

  return {
    key,
    slug: key,
    label,
    widthMm,
    heightMm,
    widthPx,
    heightPx,
    ratio: `${widthMm} / ${heightMm}`,
    specText: `${specDimText} · ${widthPx} × ${heightPx} px · ${EXPORT_DPI} DPI`,
  };
}

/**
 * Wire the Size tab presets and editable Width/Height fields.
 */
export function initSizeControls({ getEditableSettings, onSizeChange }) {
  const sizeButtons = Array.from(document.querySelectorAll(".preset-btn"));
  const editorBox = document.getElementById("size-custom-fields");
  const editorTitle = document.getElementById("size-fields-title");
  const widthInput = document.getElementById("size-width-input");
  const heightInput = document.getElementById("size-height-input");
  const unitSelect = document.getElementById("size-unit-select");
  const unitWrap = document.getElementById("size-unit-wrap");
  const pixelPreview = document.getElementById("size-pixel-readout");

  if (!sizeButtons.length) return { sync() {} };

  /**
   * Read the editable fields and persist into the active photo's settings.
   */
  function applyFieldInputs() {
    const settings = getEditableSettings();
    const isCm4 = settings.sizePreset === "cm4";
    const unit = isCm4 ? "cm" : normalizeUnit(settings.customUnit);
    const factor = UNIT_FACTORS[unit];

    const rawW = Number(widthInput?.value);
    const rawH = Number(heightInput?.value);

    if (Number.isFinite(rawW) && rawW > 0) {
      const mmW = clampMm(rawW * factor, isCm4 ? 40 : PRESET_DEFINITIONS.passport.widthMm);
      if (isCm4) settings.cm4WidthMm = mmW;
      else settings.customWidthMm = mmW;
    }

    if (Number.isFinite(rawH) && rawH > 0) {
      const mmH = clampMm(rawH * factor, isCm4 ? 40 : PRESET_DEFINITIONS.passport.heightMm);
      if (isCm4) settings.cm4HeightMm = mmH;
      else settings.customHeightMm = mmH;
    }

    // Clear stale face auto-crop rect whenever output dimensions change
    settings.cropRect = null;
    updatePixelReadout(settings);
    onSizeChange();
  }

  function updatePixelReadout(settings) {
    if (!pixelPreview) return;
    const dims = getOutputDimensions(settings);
    pixelPreview.textContent = `${dims.widthPx} × ${dims.heightPx} px · ${EXPORT_DPI} DPI`;
  }

  /**
   * Sync preset buttons and editable fields from the active photo's settings.
   */
  function sync() {
    const settings = getEditableSettings();
    const dims = getOutputDimensions(settings);

    sizeButtons.forEach((btn) => {
      const isMatch = btn.dataset.sizePreset === dims.key;
      btn.classList.toggle("is-selected", isMatch);
      btn.setAttribute("aria-pressed", String(isMatch));
    });

    const showFields = dims.key === "cm4" || dims.key === "custom";
    if (editorBox) {
      editorBox.hidden = !showFields;
    }
    if (!showFields) return;

    const isCm4 = dims.key === "cm4";
    const unit = isCm4 ? "cm" : normalizeUnit(settings.customUnit);
    const factor = UNIT_FACTORS[unit];

    if (editorTitle) {
      editorTitle.textContent = isCm4
        ? "4 cm Size (in cm) · প্রস্থ ও উচ্চতা"
        : "Custom Size · কাস্টম সাইজ";
    }
    if (unitWrap) {
      unitWrap.hidden = isCm4;
    }
    if (unitSelect && !isCm4) {
      unitSelect.value = unit;
    }

    const stepVal = unit === "mm" ? "1" : "0.1";
    const decimals = unit === "in" ? 2 : unit === "cm" ? 1 : 0;

    if (widthInput) {
      widthInput.step = stepVal;
      widthInput.value = formatNum(dims.widthMm / factor, decimals);
    }
    if (heightInput) {
      heightInput.step = stepVal;
      heightInput.value = formatNum(dims.heightMm / factor, decimals);
    }

    updatePixelReadout(settings);
  }

  // Preset clicks
  sizeButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const settings = getEditableSettings();
      const nextPreset = btn.dataset.sizePreset || "passport";
      if (settings.sizePreset !== nextPreset) {
        settings.sizePreset = nextPreset;
        settings.cropRect = null;
      }
      sync();
      onSizeChange();
    });
  });

  // Editable width/height inputs
  if (widthInput) {
    widthInput.addEventListener("input", applyFieldInputs);
  }
  if (heightInput) {
    heightInput.addEventListener("input", applyFieldInputs);
  }
  if (unitSelect) {
    unitSelect.addEventListener("change", () => {
      const settings = getEditableSettings();
      settings.customUnit = normalizeUnit(unitSelect.value);
      sync();
      onSizeChange();
    });
  }

  return { sync };
}
