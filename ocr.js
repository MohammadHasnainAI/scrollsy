const fs = require('fs');
const path = require('path');
const { app, nativeImage } = require('electron');

const SLICE_TARGET_HEIGHT = 1800;
const SLICE_TRIGGER_HEIGHT = 2200;
const SEAM_SEARCH_RADIUS = 180;

/**
 * Converts an app.asar path to app.asar.unpacked when packaged, because
 * Node worker_threads and Tesseract WASM require real files on disk.
 */
function toUnpackedPath(p) {
  if (!p) return p;
  return p.replace(/app\.asar([/\\]|$)/i, 'app.asar.unpacked$1');
}

/**
 * Computes candidate root directories containing node_modules in priority order.
 */
function getAppBaseCandidates() {
  const candidates = [];

  if (app && app.isPackaged) {
    try {
      const appPath = app.getAppPath();
      candidates.push(toUnpackedPath(appPath));
      candidates.push(appPath);
    } catch {
      // Ignore if app.getAppPath is unavailable
    }
  } else if (app) {
    try {
      candidates.push(app.getAppPath());
    } catch {
      // Ignore
    }
  }

  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'app.asar.unpacked'));
  }

  candidates.push(toUnpackedPath(__dirname));
  candidates.push(__dirname);

  const seen = new Set();
  return candidates.filter((dir) => {
    if (!dir) return false;
    const norm = path.normalize(dir);
    if (seen.has(norm)) return false;
    seen.add(norm);
    return true;
  });
}

function fileExists(p) {
  try {
    return Boolean(p && fs.existsSync(p));
  } catch {
    return false;
  }
}

function findDirContaining(candidates, label) {
  for (const dir of candidates) {
    if (dir && fileExists(dir)) {
      return dir;
    }
  }
  const tried = candidates.filter(Boolean).join(' | ');
  throw new Error(`Missing ${label}. Checked: ${tried}`);
}

/**
 * Resolves all local Tesseract.js runtime files (module, worker script, core folder,
 * and English traineddata) inside app.asar.unpacked (packaged) or node_modules (dev).
 * Never downloads anything from the internet.
 */
function resolveOfflineTesseract() {
  const bases = getAppBaseCandidates();

  // 1. Locate tesseract.js package directory
  const tesseractCandidates = [];
  for (const base of bases) {
    tesseractCandidates.push(path.join(base, 'node_modules', 'tesseract.js'));
  }
  try {
    const resolved = toUnpackedPath(require.resolve('tesseract.js/package.json'));
    tesseractCandidates.push(path.dirname(resolved));
  } catch {
    // Fallback already listed above
  }

  const tesseractDir = findDirContaining(
    tesseractCandidates.filter((d) => fileExists(path.join(d, 'package.json'))),
    'tesseract.js package'
  ).replace(/[/\\]+$/, '');

  // Double-check worker script exists
  const workerCandidates = [
    path.join(tesseractDir, 'src', 'worker-script', 'node', 'index.js'),
    ...bases.map((b) => path.join(b, 'node_modules', 'tesseract.js', 'src', 'worker-script', 'node', 'index.js')),
    ...bases.map((b) => path.join(b, 'node_modules', 'tesseract.js', 'dist', 'worker.min.js')),
  ];
  const workerPath = workerCandidates.find((p) => fileExists(p));
  if (!workerPath) {
    throw new Error(`Missing OCR worker script. Checked: ${workerCandidates.slice(0, 4).join(' | ')}`);
  }

  // 2. Locate tesseract.js-core directory (hoisted, nested under tesseract.js, or via require.resolve)
  const coreCandidates = [];
  for (const base of bases) {
    coreCandidates.push(path.join(base, 'node_modules', 'tesseract.js-core'));
  }
  coreCandidates.push(path.join(tesseractDir, 'node_modules', 'tesseract.js-core'));
  try {
    const resolvedCore = toUnpackedPath(require.resolve('tesseract.js-core/package.json'));
    coreCandidates.push(path.dirname(resolvedCore));
  } catch {
    // Keep scanning explicit candidates
  }

  const corePath = coreCandidates.find((dir) => {
    if (!fileExists(dir)) return false;
    return (
      fileExists(path.join(dir, 'tesseract-core-simd-lstm.wasm.js')) ||
      fileExists(path.join(dir, 'tesseract-core-lstm.wasm.js')) ||
      fileExists(path.join(dir, 'tesseract-core-simd.wasm.js')) ||
      fileExists(path.join(dir, 'tesseract-core.wasm.js'))
    );
  });

  if (!corePath) {
    throw new Error(`Missing tesseract.js-core files. Checked: ${coreCandidates.join(' | ')}`);
  }

  // 3. Locate @tesseract.js-data/eng folder containing eng.traineddata.gz (or eng.traineddata)
  const engRoots = [];
  for (const base of bases) {
    engRoots.push(path.join(base, 'node_modules', '@tesseract.js-data', 'eng'));
  }
  engRoots.push(path.join(tesseractDir, 'node_modules', '@tesseract.js-data', 'eng'));
  try {
    const resolvedEng = toUnpackedPath(require.resolve('@tesseract.js-data/eng/package.json'));
    engRoots.push(path.dirname(resolvedEng));
  } catch {
    // Keep scanning explicit candidates
  }

  let langPath = null;
  let gzip = true;
  const checkedLangFiles = [];

  for (const root of engRoots) {
    const subdirs = [
      path.join(root, '4.0.0_best_int'),
      path.join(root, '4.0.0'),
      path.join(root, '4.0.0_fast'),
      root,
    ];
    for (const dir of subdirs) {
      const gzFile = path.join(dir, 'eng.traineddata.gz');
      const rawFile = path.join(dir, 'eng.traineddata');
      checkedLangFiles.push(gzFile);
      if (fileExists(gzFile)) {
        langPath = dir;
        gzip = true;
        break;
      }
      if (fileExists(rawFile)) {
        langPath = dir;
        gzip = false;
        break;
      }
    }
    if (langPath) break;
  }

  if (!langPath) {
    throw new Error(
      `Missing English language file (eng.traineddata.gz). Checked: ${checkedLangFiles.slice(0, 4).join(' | ') || engRoots.join(' | ')}`
    );
  }

  return {
    tesseractDir,
    workerPath,
    corePath,
    langPath,
    gzip,
  };
}

/**
 * Computes horizontal luminance change of a single row so tall screenshots
 * are cut strictly on blank/quiet lines between paragraphs.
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
 * Loads worker, core WASM, and eng.traineddata.gz strictly from local files.
 */
async function extractTextFromPng(pngPath, onProgress) {
  if (!pngPath || !fileExists(pngPath)) {
    throw new Error(`Screenshot file not found: ${pngPath || '(empty)'}`);
  }

  const img = nativeImage.createFromPath(pngPath);
  if (img.isEmpty()) {
    throw new Error('Could not open the captured screenshot for text reading.');
  }

  const { width, height } = img.getSize();
  if (width < 4 || height < 4) {
    throw new Error('The screenshot is too small to read text from.');
  }

  if (onProgress) {
    onProgress({ stage: 'loading', current: 1, total: 1, percent: 0 });
  }

  const offline = resolveOfflineTesseract();

  let createWorker;
  try {
    const mod = require(offline.tesseractDir);
    createWorker = mod && mod.createWorker;
  } catch (err) {
    throw new Error(
      `Could not load tesseract.js from ${offline.tesseractDir}: ${err && err.message ? err.message : 'unknown error'}`
    );
  }

  if (typeof createWorker !== 'function') {
    throw new Error(`Offline text reader failed to initialize from ${offline.tesseractDir}.`);
  }

  let slices = [{ y: 0, height }];
  if (height > SLICE_TRIGGER_HEIGHT) {
    const bitmap = img.toBitmap();
    if (bitmap && bitmap.length >= width * height * 4) {
      slices = planVerticalSlices(bitmap, width, height);
    }
  }

  let currentSliceIndex = 0;
  let lastWorkerError = null;

  const workerOptions = {
    workerPath: offline.workerPath,
    corePath: offline.corePath,
    langPath: offline.langPath,
    gzip: offline.gzip,
    cacheMethod: 'none',
    workerBlobURL: false,
    errorHandler: (err) => {
      const msg = err && err.message ? err.message : String(err || '');
      if (msg) lastWorkerError = msg;
    },
    logger: (msg) => {
      if (!onProgress || !msg) return;
      if (msg.status === 'recognizing text' && typeof msg.progress === 'number') {
        const idx = currentSliceIndex;
        const overall = (idx + msg.progress) / slices.length;
        onProgress({
          stage: 'recognizing',
          current: idx + 1,
          total: slices.length,
          percent: Math.round(overall * 100),
        });
      }
    },
  };

  let worker;
  try {
    worker = await createWorker('eng', 1, workerOptions);
  } catch (err) {
    const detail = lastWorkerError || (err && err.message ? err.message : '');
    throw new Error(
      detail
        ? `Could not start offline OCR (${detail}).`
        : `Could not start offline OCR (worker: ${offline.workerPath}).`
    );
  }

  try {
    const parts = [];

    for (let i = 0; i < slices.length; i++) {
      currentSliceIndex = i;
      const slice = slices[i];
      if (onProgress) {
        onProgress({
          stage: 'recognizing',
          current: i + 1,
          total: slices.length,
          percent: Math.round((i / slices.length) * 100),
        });
      }

      const targetImg =
        slices.length === 1 ? img : img.crop({ x: 0, y: slice.y, width, height: slice.height });
      const pngBuffer = targetImg.toPNG();
      if (!pngBuffer || pngBuffer.length === 0) {
        continue;
      }

      const result = await worker.recognize(pngBuffer);
      const rawText =
        result && result.data && typeof result.data.text === 'string' ? result.data.text : '';
      if (rawText.trim().length > 0) {
        parts.push(rawText);
      }
    }

    if (onProgress) {
      onProgress({ stage: 'done', current: slices.length, total: slices.length, percent: 100 });
    }

    return parts.join('\n');
  } catch (err) {
    const detail = lastWorkerError || (err && err.message ? err.message : '');
    throw new Error(
      detail
        ? `Could not read text from this screenshot (${detail}).`
        : 'Could not read text from this screenshot.'
    );
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        // Ignore termination cleanup errors
      }
    }
  }
}

module.exports = {
  extractTextFromPng,
  planVerticalSlices,
  resolveOfflineTesseract,
  toUnpackedPath,
  getAppBaseCandidates,
};
