const fs = require('fs');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { promisify } = require('util');
const { app, nativeImage } = require('electron');

const gunzipAsync = promisify(zlib.gunzip);

const SLICE_TARGET_HEIGHT = 1800;
const SLICE_TRIGGER_HEIGHT = 2200;
const SEAM_SEARCH_RADIUS = 180;
const MAX_OCR_WIDTH = 2200;
const INIT_TIMEOUT_MS = 45000;
const SLICE_TIMEOUT_MS = 60000;

let cachedWorker = null;
let cachedWorkerKey = '';
let activeProgressCb = null;
let activeSliceIndex = 0;
let activeSliceCount = 1;
let lastWorkerError = null;
let activeRunId = 0;

function withTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${Math.round(ms / 1000)} seconds.`));
    }, ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

function toUnpackedPath(p) {
  if (!p) return p;
  return p.replace(/app\.asar([/\\]|$)/i, 'app.asar.unpacked$1');
}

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
 * Loads the offline English traineddata into a Buffer, caching the uncompressed
 * copy once inside userData/ocr-cache so repeat launches start immediately.
 */
async function loadOfflineLangBuffer(langPath, gzip, onProgress) {
  const gzFile = path.join(langPath, 'eng.traineddata.gz');
  const rawFile = path.join(langPath, 'eng.traineddata');

  if (!gzip && fileExists(rawFile)) {
    const buf = await fs.promises.readFile(rawFile);
    return { buffer: buf, fileName: 'eng.traineddata', gzip: false };
  }

  try {
    const cacheDir = path.join(app.getPath('userData'), 'ocr-cache');
    const cachedFile = path.join(cacheDir, 'eng.traineddata');

    if (fileExists(cachedFile)) {
      const stat = await fs.promises.stat(cachedFile);
      if (stat.size > 1024 * 1024) {
        if (onProgress) {
          onProgress({ stage: 'loading-lang', current: 1, total: activeSliceCount, percent: 55 });
        }
        const buf = await fs.promises.readFile(cachedFile);
        return { buffer: buf, fileName: 'eng.traineddata', gzip: false };
      }
    }

    if (onProgress) {
      onProgress({ stage: 'loading-lang', current: 1, total: activeSliceCount, percent: 20 });
    }
    await fs.promises.mkdir(cacheDir, { recursive: true });
    const compressed = await fs.promises.readFile(gzFile);

    if (onProgress) {
      onProgress({ stage: 'loading-lang', current: 1, total: activeSliceCount, percent: 50 });
    }
    const uncompressed = await gunzipAsync(compressed);
    const tmpFile = path.join(cacheDir, `eng.traineddata.${process.pid}.tmp`);
    await fs.promises.writeFile(tmpFile, uncompressed);
    await fs.promises.rename(tmpFile, cachedFile);

    if (onProgress) {
      onProgress({ stage: 'loading-lang', current: 1, total: activeSliceCount, percent: 80 });
    }
    return { buffer: uncompressed, fileName: 'eng.traineddata', gzip: false };
  } catch {
    const fallbackFile = fileExists(gzFile) ? gzFile : rawFile;
    const isGz = fallbackFile.endsWith('.gz');
    const buf = await fs.promises.readFile(fallbackFile);
    return {
      buffer: buf,
      fileName: isGz ? 'eng.traineddata.gz' : 'eng.traineddata',
      gzip: isGz,
    };
  }
}

/**
 * Serves the local English traineddata buffer exclusively on 127.0.0.1 loopback memory
 * so Tesseract.js v5's node-fetch always gets a valid absolute http:// URL on Windows
 * (fixes "TypeError: Only absolute URLs are supported") with ZERO internet access.
 */
function startLocalLangServer(langBuffer, fileName) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || '').split('?')[0].replace(/\/+/g, '/');
      if (reqPath !== `/${fileName}`) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': langBuffer.length,
        'Cache-Control': 'no-store',
        Connection: 'close',
      });
      res.end(langBuffer);
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr !== 'object') {
        server.close();
        reject(new Error('Could not bind local loopback OCR server.'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((done) => {
            try {
              server.close(() => done());
              if (typeof server.closeAllConnections === 'function') {
                server.closeAllConnections();
              }
            } catch {
              done();
            }
          }),
      });
    });
  });
}

function resolveOfflineTesseract() {
  const bases = getAppBaseCandidates();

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

  const workerCandidates = [
    path.join(tesseractDir, 'src', 'worker-script', 'node', 'index.js'),
    ...bases.map((b) =>
      path.join(b, 'node_modules', 'tesseract.js', 'src', 'worker-script', 'node', 'index.js')
    ),
    ...bases.map((b) => path.join(b, 'node_modules', 'tesseract.js', 'dist', 'worker.min.js')),
  ];
  const workerPath = workerCandidates.find((p) => fileExists(p));
  if (!workerPath) {
    throw new Error(
      `Missing OCR worker script. Checked: ${workerCandidates.slice(0, 4).join(' | ')}`
    );
  }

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

function toFastGrayscalePng(targetImg) {
  try {
    const sz = targetImg.getSize();
    const raw = targetImg.toBitmap();
    const expected = sz.width * sz.height * 4;
    if (!raw || raw.length < expected) {
      return targetImg.toPNG();
    }
    const gray = Buffer.from(raw);
    for (let i = 0; i < expected; i += 4) {
      const lum = Math.round(gray[i + 2] * 0.299 + gray[i + 1] * 0.587 + gray[i] * 0.114);
      gray[i] = lum;
      gray[i + 1] = lum;
      gray[i + 2] = lum;
      gray[i + 3] = 255;
    }
    const grayImg = nativeImage.createFromBitmap(gray, { width: sz.width, height: sz.height });
    return grayImg.isEmpty() ? targetImg.toPNG() : grayImg.toPNG();
  } catch {
    return targetImg.toPNG();
  }
}

function handleWorkerLog(msg) {
  if (!activeProgressCb || !msg) return;
  const st = String(msg.status || '').toLowerCase();
  const p =
    typeof msg.progress === 'number'
      ? Math.max(0, Math.min(100, Math.round(msg.progress * 100)))
      : 0;

  if (st.includes('loading tesseract core')) {
    activeProgressCb({ stage: 'loading-core', current: 1, total: activeSliceCount, percent: p || 15 });
  } else if (st.includes('initializing tesseract')) {
    activeProgressCb({ stage: 'init-core', current: 1, total: activeSliceCount, percent: p || 35 });
  } else if (st.includes('loading language')) {
    activeProgressCb({ stage: 'loading-lang', current: 1, total: activeSliceCount, percent: p || 65 });
  } else if (st.includes('initializing api')) {
    activeProgressCb({ stage: 'init-api', current: 1, total: activeSliceCount, percent: p || 90 });
  } else if (st === 'recognizing text' && typeof msg.progress === 'number') {
    const overall = (activeSliceIndex + msg.progress) / Math.max(1, activeSliceCount);
    activeProgressCb({
      stage: 'recognizing',
      current: activeSliceIndex + 1,
      total: activeSliceCount,
      percent: Math.round(overall * 100),
    });
  }
}

async function getOrCreateWorker(offline, runId, onProgress) {
  const key = `${offline.workerPath}|${offline.corePath}|${offline.langPath}`;
  if (cachedWorker && cachedWorkerKey === key) {
    return cachedWorker;
  }

  await terminateOcrWorker();

  const langData = await loadOfflineLangBuffer(offline.langPath, offline.gzip, onProgress);
  if (runId !== activeRunId) {
    throw Object.assign(new Error('Cancelled'), { canceled: true });
  }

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

  // Serve traineddata from 127.0.0.1 memory so Tesseract.js v5 never hits "Only absolute URLs are supported".
  const localServer = await startLocalLangServer(langData.buffer, langData.fileName);

  lastWorkerError = null;
  const workerOptions = {
    workerPath: offline.workerPath,
    corePath: offline.corePath,
    langPath: localServer.url,
    gzip: langData.gzip,
    cacheMethod: 'none',
    workerBlobURL: false,
    errorHandler: (err) => {
      const msg = err && err.message ? err.message : String(err || '');
      if (msg) lastWorkerError = msg;
    },
    logger: handleWorkerLog,
  };

  let worker;
  try {
    worker = await withTimeout(
      createWorker('eng', 1, workerOptions),
      INIT_TIMEOUT_MS,
      'Starting offline text reader'
    );
    if (runId !== activeRunId) {
      try {
        await worker.terminate();
      } catch {
        // Ignore cleanup error
      }
      throw Object.assign(new Error('Cancelled'), { canceled: true });
    }
    await worker.setParameters({ tessedit_pageseg_mode: '3' });
  } catch (err) {
    if (err && err.canceled) throw err;
    const detail = lastWorkerError || (err && err.message ? err.message : '');
    throw new Error(
      detail
        ? `Could not start offline OCR (${detail}).`
        : `Could not start offline OCR (worker: ${offline.workerPath}).`
    );
  } finally {
    await localServer.close();
  }

  cachedWorker = worker;
  cachedWorkerKey = key;
  return worker;
}

async function terminateOcrWorker() {
  const w = cachedWorker;
  cachedWorker = null;
  cachedWorkerKey = '';
  if (w) {
    try {
      await w.terminate();
    } catch {
      // Ignore termination cleanup errors
    }
  }
}

async function cancelOcrJob() {
  activeRunId += 1;
  activeProgressCb = null;
  await terminateOcrWorker();
}

async function extractTextFromPng(pngPath, onProgress) {
  if (!pngPath || !fileExists(pngPath)) {
    throw new Error(`Screenshot file not found: ${pngPath || '(empty)'}`);
  }

  let img = nativeImage.createFromPath(pngPath);
  if (img.isEmpty()) {
    throw new Error('Could not open the captured screenshot for text reading.');
  }

  let { width, height } = img.getSize();
  if (width < 4 || height < 4) {
    throw new Error('The screenshot is too small to read text from.');
  }

  if (width > MAX_OCR_WIDTH) {
    const ratio = MAX_OCR_WIDTH / width;
    img = img.resize({
      width: MAX_OCR_WIDTH,
      height: Math.max(4, Math.round(height * ratio)),
      quality: 'good',
    });
    const sz = img.getSize();
    width = sz.width;
    height = sz.height;
  }

  let slices = [{ y: 0, height }];
  if (height > SLICE_TRIGGER_HEIGHT) {
    const bitmap = img.toBitmap();
    if (bitmap && bitmap.length >= width * height * 4) {
      slices = planVerticalSlices(bitmap, width, height);
    }
  }

  activeRunId += 1;
  const runId = activeRunId;
  activeProgressCb = onProgress || null;
  activeSliceIndex = 0;
  activeSliceCount = slices.length;

  if (onProgress) {
    onProgress({ stage: 'loading', current: 1, total: slices.length, percent: 5 });
  }

  const offline = resolveOfflineTesseract();
  const worker = await getOrCreateWorker(offline, runId, onProgress);

  try {
    const parts = [];

    for (let i = 0; i < slices.length; i++) {
      if (runId !== activeRunId) {
        throw Object.assign(new Error('Cancelled'), { canceled: true });
      }
      activeSliceIndex = i;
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
      const pngBuffer = toFastGrayscalePng(targetImg);
      if (!pngBuffer || pngBuffer.length === 0) {
        continue;
      }

      const result = await withTimeout(
        worker.recognize(pngBuffer),
        SLICE_TIMEOUT_MS,
        `Reading text (part ${i + 1} of ${slices.length})`
      );
      if (runId !== activeRunId) {
        throw Object.assign(new Error('Cancelled'), { canceled: true });
      }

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
    if (err && err.canceled) {
      throw err;
    }
    await terminateOcrWorker();
    const detail = lastWorkerError || (err && err.message ? err.message : '');
    throw new Error(
      detail
        ? `Could not read text from this screenshot (${detail}).`
        : 'Could not read text from this screenshot.'
    );
  } finally {
    if (runId === activeRunId) {
      activeProgressCb = null;
    }
  }
}

module.exports = {
  extractTextFromPng,
  cancelOcrJob,
  terminateOcrWorker,
  planVerticalSlices,
  resolveOfflineTesseract,
  startLocalLangServer,
  loadOfflineLangBuffer,
  toUnpackedPath,
  getAppBaseCandidates,
};
