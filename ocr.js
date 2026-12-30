const fs = require('fs');
const path = require('path');
const { nativeImage } = require('electron');

const SLICE_TARGET_HEIGHT = 1800;
const SLICE_TRIGGER_HEIGHT = 2200;
const SEAM_SEARCH_RADIUS = 180;

/**
 * Converts an app.asar path to app.asar.unpacked when packaged, because
 * Node worker_threads and Tesseract WASM require real files on disk.
 */
function toUnpackedPath(p) {
  if (!p) return p;
  return p.replace(/app\.asar([/\\])/i, 'app.asar.unpacked$1');
}

/**
 * Returns candidate node_modules directories in priority order
 * (packaged app.asar.unpacked first, then local dev node_modules).
 */
function getNodeModulesCandidates() {
  const candidates = [];
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'node_modules'));
  }
  candidates.push(toUnpackedPath(path.join(__dirname, 'node_modules')));
  candidates.push(path.join(__dirname, 'node_modules'));

  const seen = new Set();
  return candidates.filter((dir) => {
    const key = path.normalize(dir);
    if (seen.has(key)) return false;
    seen.add(key);
    return fs.existsSync(dir);
  });
}

function findPackageDir(packageName) {
  for (const nm of getNodeModulesCandidates()) {
    const dir = path.join(nm, packageName);
    if (fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
  }
  try {
    return path.dirname(toUnpackedPath(require.resolve(`${packageName}/package.json`)));
  } catch {
    return null;
  }
}

/**
 * Locates the bundled offline English traineddata folder inside @tesseract.js-data/eng.
 * Never downloads anything from the internet.
 */
function resolveOfflineEngData(engPkgDir) {
  const pkgDir = engPkgDir || findPackageDir('@tesseract.js-data/eng');
  if (!pkgDir) {
    throw new Error('Offline English language files are missing inside Scrollsy. Please reinstall the app.');
  }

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

  throw new Error('Offline English language file (eng.traineddata) was not found inside Scrollsy.');
}

/**
 * Locates all local Tesseract.js runtime files (module, worker script, core WASM folder,
 * and English traineddata) inside the unpacked app bundle.
 */
function resolveOfflineTesseract() {
  const tesseractDir = findPackageDir('tesseract.js');
  if (!tesseractDir) {
    throw new Error('Offline text reader (tesseract.js) is missing inside Scrollsy. Please reinstall the app.');
  }

  const coreDir = findPackageDir('tesseract.js-core');
  if (!coreDir) {
    throw new Error('Offline text reader core files are missing inside Scrollsy. Please reinstall the app.');
  }

  const nodeWorkerCandidates = [
    path.join(tesseractDir, 'src', 'worker-script', 'node', 'index.js'),
    path.join(tesseractDir, 'dist', 'worker.min.js'),
  ];
  const workerPath = nodeWorkerCandidates.find((p) => fs.existsSync(p));
  if (!workerPath) {
    throw new Error('Offline text reader worker script is missing inside Scrollsy.');
  }

  const { langPath, gzip } = resolveOfflineEngData();

  return {
    tesseractDir,
    workerPath,
    coreDir,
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
 * Loads worker, core WASM, and eng.traineddata strictly from local files inside the app.
 */
async function extractTextFromPng(pngPath, onProgress) {
  if (!pngPath || !fs.existsSync(pngPath)) {
    throw new Error('No captured screenshot file was found. Please take a new screenshot.');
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
      `Could not start the offline text reader: ${err && err.message ? err.message : 'missing module'}`
    );
  }

  if (typeof createWorker !== 'function') {
    throw new Error('Offline text reader failed to load properly.');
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
        ? `Could not load the offline English text reader (${detail}).`
        : 'Could not load the offline English text reader.'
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
  resolveOfflineEngData,
  resolveOfflineTesseract,
  toUnpackedPath,
};
