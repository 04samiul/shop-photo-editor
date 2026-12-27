/**
 * worker/worker.js — Cloudflare Worker proxy for FLUX.2 klein 4B.
 *
 * Security design:
 * - Cloudflare credentials stay strictly in the Worker (env.AI binding or secrets).
 * - Never put API tokens in browser JavaScript.
 * - Restricts callers with ALLOWED_ORIGINS allowlist (comma-separated).
 * - Optional shared passphrase via SHOP_ACCESS_KEY secret (X-Shop-Key header).
 * - Per-IP sliding-window rate limit (returns 429 when limit is reached).
 * - Builds prompts server-side from allowlisted dress/hair options only.
 *
 * Cloudflare Workers AI model: @cf/black-forest-labs/flux-2-klein-4b
 * Uses multipart/form-data (fixed 4-step distilled inference).
 */

const MODEL_ID = "@cf/black-forest-labs/flux-2-klein-4b";
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB max upload
const ALLOWED_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const RATE_LIMIT_MAX = 15; // requests per window per IP
const RATE_LIMIT_WINDOW_MS = 60_000; // 1 minute

// Allowlisted prompt dictionaries (blocks arbitrary prompt injection)
const GENDER_TEXT = {
  keep: "the person",
  male: "a man",
  female: "a woman",
};

const DRESS_TEXT = {
  keep: "keeping the existing clothing clean and neat",
  shirt: "wearing a crisp neat collared dress shirt",
  "t-shirt": "wearing a clean plain solid crew-neck t-shirt",
  suit: "wearing a well-fitted formal dark suit blazer over a white collared shirt",
  tie: "wearing a formal collared dress shirt with a classic neat necktie",
  formal: "wearing neat formal studio attire suitable for a passport photo",
  casual: "wearing tidy clean smart-casual clothing",
  hijab: "wearing a neat, modest, solid-colour hijab covering the hair smoothly",
};

const HAIR_TEXT = {
  keep: "keeping the existing hairstyle natural",
  formal: "with neatly combed formal hair suitable for a passport photo",
  casual: "with clean natural casual hair",
};

// Best-effort per-isolate rate limiter map: ip -> timestamp[]
const requestLog = new Map();

function isRateLimited(ip) {
  const now = Date.now();
  const hits = (requestLog.get(ip) || []).filter(
    (ts) => now - ts < RATE_LIMIT_WINDOW_MS
  );
  if (hits.length >= RATE_LIMIT_MAX) {
    requestLog.set(ip, hits);
    return true;
  }
  hits.push(now);
  requestLog.set(ip, hits);
  return false;
}

/**
 * Resolve CORS header strictly against env.ALLOWED_ORIGINS.
 * Returns null if the Origin header is not allowed.
 */
function getAllowedOrigin(request, env) {
  const origin = request.headers.get("Origin");
  if (!origin) return null;

  const raw = (env.ALLOWED_ORIGINS || "").trim();
  if (!raw) return null;

  const allowlist = raw
    .split(",")
    .map((item) => item.trim().replace(/\/$/, ""))
    .filter(Boolean);

  const normalizedOrigin = origin.replace(/\/$/, "");
  return allowlist.includes(normalizedOrigin) ? origin : null;
}

function jsonResponse(body, status, allowedOrigin) {
  const headers = {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    Vary: "Origin",
  };
  if (allowedOrigin) {
    headers["Access-Control-Allow-Origin"] = allowedOrigin;
    headers["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, X-Shop-Key";
  }
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * Constant-time string comparison for optional SHOP_ACCESS_KEY check.
 */
function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Round dimension to a multiple of 64 within [256, 1024].
 */
function normalizeDim(raw, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(256, Math.min(1024, Math.round(n)));
  return Math.max(256, Math.round(clamped / 64) * 64);
}

/**
 * Build a safe, studio-focused prompt strictly from allowlisted options.
 */
function buildStudioPrompt({ gender, dress, hair, removeStrayHairs }) {
  const subject = GENDER_TEXT[gender] || GENDER_TEXT.keep;
  const dressClause = DRESS_TEXT[dress] || DRESS_TEXT.keep;
  const hairClause = dress === "hijab" ? "" : HAIR_TEXT[hair] || HAIR_TEXT.keep;
  const strayClause = removeStrayHairs
    ? "Remove loose stray flyaway hairs for clean neat edges."
    : "";

  return [
    `Passport studio portrait photo of ${subject}, ${dressClause}`,
    hairClause,
    strayClause,
    "Keep the exact same face position, head angle, expression, lighting direction, and plain solid studio background.",
    "Natural realistic photography, sharp edges, no beauty filter, no face reshaping.",
  ]
    .filter(Boolean)
    .join(" ");
}

export default {
  async fetch(request, env) {
    const allowedOrigin = getAllowedOrigin(request, env);

    // Handle CORS preflight strictly
    if (request.method === "OPTIONS") {
      if (!allowedOrigin) {
        return jsonResponse({ error: "Origin not allowed." }, 403, null);
      }
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": allowedOrigin,
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Shop-Key",
          "Access-Control-Max-Age": "86400",
          Vary: "Origin",
        },
      });
    }

    if (request.method !== "POST") {
      return jsonResponse({ error: "Method not allowed." }, 405, allowedOrigin);
    }

    // Require configured ALLOWED_ORIGINS match for browser callers
    if (!allowedOrigin) {
      return jsonResponse(
        { error: "Caller origin is not allowed. Configure ALLOWED_ORIGINS in the Worker." },
        403,
        null
      );
    }

    // Optional shop passphrase check (stored as Worker secret SHOP_ACCESS_KEY)
    if (env.SHOP_ACCESS_KEY) {
      const sentKey = request.headers.get("X-Shop-Key") || "";
      if (!safeEqual(sentKey, env.SHOP_ACCESS_KEY)) {
        return jsonResponse({ error: "Invalid shop access key." }, 401, allowedOrigin);
      }
    }

    // Basic rate limit per client IP
    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    if (isRateLimited(clientIp)) {
      return jsonResponse(
        { error: "AI rate limit reached. Please wait a minute and try again." },
        429,
        allowedOrigin
      );
    }

    try {
      const formData = await request.formData();
      const imageFile = formData.get("image");

      if (!imageFile || typeof imageFile === "string") {
        return jsonResponse({ error: "Missing image file." }, 400, allowedOrigin);
      }
      if (!ALLOWED_MIME_TYPES.has((imageFile.type || "").toLowerCase())) {
        return jsonResponse(
          { error: "Unsupported image type. Use JPG, PNG, or WebP." },
          400,
          allowedOrigin
        );
      }
      if (imageFile.size > MAX_IMAGE_BYTES) {
        return jsonResponse(
          { error: "Image is too large (max 5 MB)." },
          413,
          allowedOrigin
        );
      }

      const gender = String(formData.get("gender") || "keep");
      const dress = String(formData.get("dress") || "keep");
      const hair = String(formData.get("hair") || "keep");
      const removeStrayHairs = String(formData.get("removeStrayHairs")) === "true";
      const width = normalizeDim(formData.get("width"), 512);
      const height = normalizeDim(formData.get("height"), 640);

      const prompt = buildStudioPrompt({
        gender,
        dress,
        hair,
        removeStrayHairs,
      });

      // Build multipart payload expected by FLUX.2 klein 4B
      const aiForm = new FormData();
      aiForm.append("prompt", prompt);
      aiForm.append("input_image_0", imageFile, "input.jpg");
      aiForm.append("width", String(width));
      aiForm.append("height", String(height));

      if (!env.AI) {
        return jsonResponse(
          { error: "Workers AI binding (AI) is missing in Worker configuration." },
          500,
          allowedOrigin
        );
      }

      const serialized = new Response(aiForm);
      const aiResult = await env.AI.run(MODEL_ID, {
        multipart: {
          body: serialized.body,
          contentType: serialized.headers.get("content-type"),
        },
      });

      if (!aiResult || !aiResult.image) {
        return jsonResponse(
          { error: "AI did not return an edited image." },
          502,
          allowedOrigin
        );
      }

      return jsonResponse(
        {
          imageBase64: aiResult.image,
          mimeType: "image/png",
        },
        200,
        allowedOrigin
      );
    } catch (error) {
      const msg = error?.message || "Unexpected Worker error";
      const status = /limit|quota|429/i.test(msg) ? 429 : 500;
      return jsonResponse({ error: msg }, status, allowedOrigin);
    }
  },
};
