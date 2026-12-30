const fs = require('fs');
const path = require('path');
const { nativeImage } = require('electron');

const SLICE_TARGET_HEIGHT = 2000;
const SLICE_TRIGGER_HEIGHT = 2400;
const SEAM_SEARCH_RADIUS = 160;

/**
 * Resolves a path from app.asar to app.asar.unpacked when packaged,
 * because Node worker_threads and Tesseract WASM need real filesystem files.
 */
function toUnpackedPath(p) {
  if (!p) return p;
  return p.replace(/app\.asar([/\\])/i, 'app.asar.unpacked$1');
}

/**
 * Locates the bundled offline English traineddata folder inside @tesseract.js-data/eng.
 * Never downloads anything from the internet.
 */
function resolveOfflineEngData() {
  let pkgJsonPath;
  try {
    pkgJsonPath = toUnpackedPath(require.resolve('@tesseract.js-data/eng/package.json'));
  } catch {
    const fallbackRoot = toUnpackedPath(
      path.join(__dirname, 'node_modules', '@tesseract.js-data', 'eng')
    );
    pkgJsonPath = path.join(fallbackRoot, 'package.json');
  }

  const pkgDir = path.dirname(pkgJsonPath);
  const candidates = [
    path.join(pkgDir, '4.0.0_best_int'),
    path.join(pkgDir, '4.0.0'),
    path.join(pkgDir, '4.0.0_fast'),
    pkgDir,
  ];

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'eng.traineddata.gz'))) {
      return { langPath: dir, gzip: true };
    }
    if (fs.existsSync(path.join(dir, 'eng.traineddata'))) {
      return { langPath: dir, gzip: false };
    }
  }

  throw new Error('Offline English language files were not found inside the app.');
}

/**
 * Computes horizontal luminance range/contrast of a single row so we can cut
 * long screenshots strictly on blank/quiet lines between paragraphs.
 */
function rowInkScore(bitmap, width, row) {
  const stride = width * 4;
  const off = row * stride;
  const step = Math.max(1, Math.floor(width / 120));
  let prev = null;
  let score = 0;

  for (let x = 0; x < width; x += step) {
    const p = off + x * 4;
    const lum = (bitmap[p] + bitmap[p + 1] + bitmap[p + 2]) / 3;
    if (prev !== null) {
      score += Math.abs(lum - prev);
    }
    prev = lum;
  }
  return score;
}

/**
 * Computes vertical slice ranges for a tall screenshot so Tesseract stays fast
 * and accurate without cutting through lines of text.
 */
function planVerticalSlices(bitmap, width, height) {
  if (height <= SLICE_TRIGGER_HEIGHT) {
    return [{ y: 0, height }];
  }

  const slices = [];
  let startY = 0;

  while (startY < height) {
    const remaining = height - startY;
    if (remaining <= SLICE_TRIGGER_HEIGHT) {
      slices.push({ y: startY, height: remaining });
      break;
    }

    const idealCut = startY + SLICE_TARGET_HEIGHT;
    const minCut = Math.max(startY + 400, idealCut - SEAM_SEARCH_RADIUS);
    const maxCut = Math.min(height - 200, idealCut + SEAM_SEARCH_RADIUS);

    let bestCut = idealCut;
    let bestScore = Infinity;

    for (let y = minCut; y <= maxCut; y++) {
      const score = rowInkScore(bitmap, width, y);
      if (score < bestScore) {
        bestScore = score;
        bestCut = y;
        if (score === 0) break;
      }
    }

    slices.push({ y: startY, height: bestCut - startY });
    startY = bestCut;
  }

  return slices;
}

/**
 * Extracts English text offline from a PNG file using Tesseract.js.
 * Returns raw text exactly as read by Tesseract (no rewriting or cleanup).
 */
async function extractTextFromPng(pngPath, onProgress) {
  const img = nativeImage.createFromPath(pngPath);
  if (img.isEmpty()) {
    throw new Error('Could not open the captured screenshot for text reading.');
  }

  const { width, height } = img.getSize();
  const { langPath, gzip } = resolveOfflineEngData();

  let createWorker;
  try {
    const mod = require(toUnpackedPath(require.resolve('tesseract.js')));
    createWorker = mod.createWorker;
  } catch {
    throw new Error('Offline text reader is missing from the app.');
  }

  let slices = [{ y: 0, height }];
  if (height > SLICE_TRIGGER_HEIGHT) {
    const bitmap = img.toBitmap();
    slices = planVerticalSlices(bitmap, width, height);
  }

  let currentSliceIndex = 0;

  const worker = await createWorker('eng', 1, {
    langPath,
    gzip,
    cacheMethod: 'none',
    errorHandler: () => {
      // Errors propagate via rejected promises
    },
    logger: (msg) => {
      if (onProgress && msg && msg.status === 'recognizing text' && typeof msg.progress === 'number') {
        const idx = currentSliceIndex;
        const overall = (idx + msg.progress) / slices.length;
        onProgress({
          current: idx + 1,
          total: slices.length,
          percent: Math.round(overall * 100),
        });
      }
    },
  });

  try {
    const parts = [];

    for (let i = 0; i < slices.length; i++) {
      currentSliceIndex = i;
      const slice = slices[i];
      if (onProgress) {
        onProgress({
          current: i + 1,
          total: slices.length,
          percent: Math.round((i / slices.length) * 100),
        });
      }

      const targetImg =
        slices.length === 1 ? img : img.crop({ x: 0, y: slice.y, width, height: slice.height });
      const pngBuffer = targetImg.toPNG();
      const result = await worker.recognize(pngBuffer);
      const rawText = result && result.data && typeof result.data.text === 'string'
        ? result.data.text
        : '';
      if (rawText.length > 0) {
        parts.push(rawText);
      }
    }

    if (onProgress) {
      onProgress({ current: slices.length, total: slices.length, percent: 100 });
    }

    return parts.join('\n');
  } finally {
    await worker.terminate();
  }
}

module.exports = {
  extractTextFromPng,
  planVerticalSlices,
  resolveOfflineEngData,
};
