# Shop Photo Editor (পাসপোর্ট ফটো এডিটর)

Simple bilingual (Bangla & English) passport photo editor built with plain HTML, CSS, and vanilla JavaScript ES modules — no React and no build step required. Every photo saves as an individual **300 DPI JPG** file (no PDF, no print sheets, no transparency).

## Folder Structure

```text
photo-editor/
  index.html                  # App layout, 5 tool tabs, and modals
  style.css                   # Responsive laptop + phone studio styling
  js/
    app.js                    # Shared state, preview renderer, shortcuts
    upload.js                 # Single/batch upload, drag-drop, EXIF rotation, thumbnails
    crop.js                   # Cropper.js 1.6.2 crop/rotate + lazy OpenCV.js 4-corner fix
    size.js                   # Passport, Stamp, editable 4 cm, Custom (300 DPI math)
    export.js                 # Canvas renderer + JFIF APP0 300 DPI header writer
    background.js             # MediaPipe segmentation, multi-colour solid bg, edge soften, brush
    batch.js                  # Apply to all, Start w/ progress, Face Landmarker auto-crop, folder save
    enhance.js                # Light, Studio, brightness/contrast/warmth, Reset, Hold Original
    ai.js                     # Optional Cloudflare Worker AI dress/hair + face paste-back
  worker/
    worker.js                 # Cloudflare Worker proxy for FLUX.2 klein 4B
    wrangler.toml.example     # Example Worker config (no secrets)
```

## Running Locally

Open the folder through a local server (for example **Live Server** in VS Code). Avoid double-clicking `index.html` directly, because ES modules and browser AI models require HTTP/HTTPS.

## Keyboard Shortcuts

- `ArrowLeft` / `ArrowRight` — Switch between tool tabs (Crop, Size, BG, Light, AI)
- `ArrowUp` / `ArrowDown` — Switch between uploaded photos
- `Ctrl + S` / `Cmd + S` — Download individual 300 DPI JPG files
- `Escape` — Close open Crop, Perspective, or AI comparison modal

## Optional Step 9: Cloudflare Worker Setup (AI Dress & Hair)

Steps 1–8 work fully without any AI API. To enable optional AI dress and hair editing:

1. Copy `worker/wrangler.toml.example` to `worker/wrangler.toml`.
2. Replace `ALLOWED_ORIGINS` with the exact HTTPS origin(s) where you host this editor (comma-separated).
3. Optionally set a shared passphrase so only your shop can call the Worker:
   ```bash
   wrangler secret put SHOP_ACCESS_KEY
   ```
4. Deploy from inside `worker/`:
   ```bash
   wrangler deploy
   ```
5. Paste the deployed `https://...workers.dev` URL into the **AI** tab in the editor (no Cloudflare API token is ever entered in the browser).

## Browser Notes

- **Chrome, Edge, or Brave** support picking a folder once to save all separate 300 DPI JPG files together. Other browsers download each JPG individually (no ZIP).
- **Offline:** Size presets, Enhance sliders, and 300 DPI JPG export continue to work without internet. MediaPipe, OpenCV.js, Cropper.js, and Cloudflare AI require an active connection on first load.
