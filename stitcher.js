/**
 * Scrollsy Scroll Stitcher
 * Pure JavaScript adaptive moving-region row-overlap stitching engine.
 * Works offline inside Electron and handles both plain webpages and multi-pane
 * desktop apps (File Explorer, browsers, settings, chat apps) with tall fixed
 * toolbars, sticky headers/footers, fixed left/right sidebars, and hover rows.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.ScrollsyStitcher = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function sampleColumns(width, maxSamples) {
    const left = Math.min(Math.floor(width * 0.04), 24);
    const rightSkip = Math.min(Math.floor(width * 0.04), 24);
    const safeLeft = Math.max(0, left);
    const safeRight = Math.max(safeLeft + 1, width - rightSkip);
    const span = safeRight - safeLeft;
    const count = Math.min(maxSamples, span);
    const cols = new Int32Array(count);
    for (let i = 0; i < count; i++) {
      cols[i] = safeLeft + Math.floor((i * (span - 1)) / Math.max(1, count - 1));
    }
    return cols;
  }

  function rowDiff(bufA, rowA, bufB, rowB, width, cols) {
    const stride = width * 4;
    const offA = rowA * stride;
    const offB = rowB * stride;
    let sum = 0;
    const n = cols.length;
    for (let i = 0; i < n; i++) {
      const p = cols[i] * 4;
      sum +=
        Math.abs(bufA[offA + p] - bufB[offB + p]) +
        Math.abs(bufA[offA + p + 1] - bufB[offB + p + 1]) +
        Math.abs(bufA[offA + p + 2] - bufB[offB + p + 2]);
    }
    return sum / (n * 3);
  }

  function colAvgDiff(bufA, bufB, width, colX, top, bottom) {
    const stride = width * 4;
    const usableH = bottom - top;
    const rowSteps = Math.min(64, Math.max(1, usableH));
    const px = colX * 4;
    let sum = 0;
    for (let i = 0; i < rowSteps; i++) {
      const y = top + Math.floor((i * (usableH - 1)) / Math.max(1, rowSteps - 1));
      const off = y * stride + px;
      sum +=
        Math.abs(bufA[off] - bufB[off]) +
        Math.abs(bufA[off + 1] - bufB[off + 1]) +
        Math.abs(bufA[off + 2] - bufB[off + 2]);
    }
    return sum / (rowSteps * 3);
  }

  /**
   * Checks how many columns in a row actually changed between frame A and frame B.
   * Distinguishes real scrolling rows (multiple changed pixels across width) from
   * completely static toolbars/headers or blinking cursors.
   */
  function rowChangedFraction(bufA, bufB, row, width, cols) {
    const off = row * width * 4;
    let changed = 0;
    const n = cols.length;
    for (let i = 0; i < n; i++) {
      const p = off + cols[i] * 4;
      const d =
        Math.abs(bufA[p] - bufB[p]) +
        Math.abs(bufA[p + 1] - bufB[p + 1]) +
        Math.abs(bufA[p + 2] - bufB[p + 2]);
      if (d > 9) {
        changed += 1;
      }
    }
    return changed / n;
  }

  /**
   * Automatically detects the moving vertical band [top .. bottom) and the moving
   * columns inside it, so tall fixed headers/ribbons, fixed bottom status bars,
   * fixed left navigation sidebars, and fixed right preview panes (e.g. Windows
   * File Explorer, VS Code, Slack, Gmail, browsers) are ignored automatically.
   */
  function detectMovingRegion(bufA, bufB, width, height, baseCols) {
    const maxTop = Math.floor(height * 0.42);
    const maxBot = Math.floor(height * 0.28);

    // 1. First measure which columns actually moved across the middle 60% of the frame.
    const probeTop = Math.floor(height * 0.22);
    const probeBot = Math.max(probeTop + 20, Math.floor(height * 0.85));
    const allCols = sampleColumns(width, 128);
    const movingCols = [];

    for (let i = 0; i < allCols.length; i++) {
      const x = allCols[i];
      if (colAvgDiff(bufA, bufB, width, x, probeTop, probeBot) > 1.2) {
        movingCols.push(x);
      }
    }

    // Use moving columns if we found a meaningful scrollable strip; otherwise use baseCols.
    const regionCols =
      movingCols.length >= 6 ? Int32Array.from(movingCols) : baseCols;

    // 2. Scan down from top to skip static toolbars/ribbons/tabs/sticky headers.
    let dynTop = 0;
    for (let y = 0; y < maxTop; y++) {
      if (rowChangedFraction(bufA, bufB, y, width, regionCols) > 0.035) {
        break;
      }
      dynTop = y + 1;
    }

    // 3. Scan up from bottom to skip static status bars/sticky footers.
    let dynBottom = height;
    const minBottom = height - maxBot;
    for (let y = height - 1; y >= minBottom; y--) {
      if (rowChangedFraction(bufA, bufB, y, width, regionCols) > 0.035) {
        break;
      }
      dynBottom = y;
    }

    // Guard against over-trimming on very sparse pages.
    if (dynBottom - dynTop < Math.max(36, Math.floor(height * 0.30))) {
      const fallbackMargin = Math.min(50, Math.floor(height * 0.16));
      dynTop = fallbackMargin;
      dynBottom = height - fallbackMargin;
    }

    // 4. Recompute active columns strictly inside [dynTop .. dynBottom) with higher precision.
    const finalMoving = [];
    for (let i = 0; i < allCols.length; i++) {
      const x = allCols[i];
      if (colAvgDiff(bufA, bufB, width, x, dynTop, dynBottom) > 1.1) {
        finalMoving.push(x);
      }
    }

    const activeCols =
      finalMoving.length >= 6
        ? Int32Array.from(finalMoving)
        : regionCols.length >= 6
          ? regionCols
          : baseCols;

    // Cap to at most 64 evenly distributed active columns for ultra-fast matching.
    let matchCols = activeCols;
    if (activeCols.length > 64) {
      const slim = new Int32Array(64);
      for (let i = 0; i < 64; i++) {
        slim[i] = activeCols[Math.floor((i * (activeCols.length - 1)) / 63)];
      }
      matchCols = slim;
    }

    return {
      top: dynTop,
      bottom: dynBottom,
      cols: matchCols,
      movingColCount: finalMoving.length,
    };
  }

  function frameMotionStats(bufA, bufB, width, top, bottom, cols) {
    const usableH = bottom - top;
    const rowSteps = Math.min(64, Math.max(1, usableH));
    let total = 0;
    let changedRows = 0;
    for (let i = 0; i < rowSteps; i++) {
      const y = top + Math.floor((i * (usableH - 1)) / Math.max(1, rowSteps - 1));
      const d = rowDiff(bufA, y, bufB, y, width, cols);
      total += d;
      if (d > 1.5) {
        changedRows += 1;
      }
    }
    return {
      avgDiff: total / rowSteps,
      changedRows,
    };
  }

  function rowVariance(buf, row, width, cols) {
    const stride = width * 4;
    const off = row * stride;
    const n = cols.length;
    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < n; i++) {
      const p = cols[i] * 4;
      const lum = (buf[off + p] + buf[off + p + 1] + buf[off + p + 2]) / 3;
      sum += lum;
      sumSq += lum * lum;
    }
    const mean = sum / n;
    return Math.sqrt(Math.max(0, sumSq / n - mean * mean));
  }

  function regionTexture(buf, startRow, endRow, width, cols) {
    const h = endRow - startRow;
    if (h <= 0) return 0;
    const steps = Math.min(20, h);
    let rowAvgDiff = 0;
    let colStdSum = 0;
    let prevRow = startRow;
    for (let i = 0; i < steps; i++) {
      const y = startRow + Math.floor((i * (h - 1)) / Math.max(1, steps - 1));
      colStdSum += rowVariance(buf, y, width, cols);
      if (i > 0) {
        rowAvgDiff += rowDiff(buf, prevRow, buf, y, width, cols);
      }
      prevRow = y;
    }
    return (colStdSum / steps) * 0.5 + (steps > 1 ? rowAvgDiff / (steps - 1) : 0);
  }

  function selectAnchorOffsets(buf, top, bottom, width, cols, maxAnchors) {
    const usableH = bottom - top;
    const active = [];
    for (let o = 0; o < usableH; o++) {
      if (rowVariance(buf, top + o, width, cols) > 2.5) {
        active.push(o);
      }
    }
    if (active.length === 0) return [];
    const count = Math.min(maxAnchors, active.length);
    const picked = new Int32Array(count);
    for (let i = 0; i < count; i++) {
      picked[i] = active[Math.floor((i * (active.length - 1)) / Math.max(1, count - 1))];
    }
    return picked;
  }

  /**
   * Computes vertical scroll shift `dy` in `[minShift .. maxShift]` where:
   *   rows [top + dy .. bottom - 1] of bufA match rows [top .. bottom - 1 - dy] of bufB.
   * Uses trimmed anchor error (dropping worst 15% of anchors) so mouse hover highlights
   * (like the selected blue row in Windows File Explorer) never reject a valid match.
   */
  function findVerticalShift(bufA, bufB, width, top, bottom, cols) {
    const usableH = bottom - top;
    if (usableH < 36) return null;

    const minOverlap = Math.max(16, Math.floor(usableH * 0.12));
    const minShift = 4;
    const maxShift = usableH - minOverlap;
    if (maxShift < minShift) return null;

    const coarseChecks = 20;
    const anchors = selectAnchorOffsets(bufB, top, bottom, width, cols, 28);
    const candidates = [];

    for (let dy = minShift; dy <= maxShift; dy++) {
      const overlap = usableH - dy;
      let errSum = 0;
      let checked = 0;
      let bad = 0;
      let rejected = false;

      if (anchors.length >= 4) {
        for (let i = 0; i < anchors.length; i++) {
          const offset = anchors[i];
          if (offset >= overlap) break;
          const d = rowDiff(bufA, top + dy + offset, bufB, top + offset, width, cols);
          errSum += d;
          checked += 1;
          if (d > 14.0) bad += 1;
          // Tolerate up to 25% bad rows during coarse pass (e.g. a hovered/selected row)
          if (checked >= 6 && bad / checked > 0.35 && errSum / checked > 18.0) {
            rejected = true;
            break;
          }
        }
      }

      if (!rejected && checked < 4) {
        errSum = 0;
        checked = 0;
        bad = 0;
        for (let i = 0; i < coarseChecks; i++) {
          const offset = Math.floor((i * (overlap - 1)) / Math.max(1, coarseChecks - 1));
          const d = rowDiff(bufA, top + dy + offset, bufB, top + offset, width, cols);
          errSum += d;
          checked += 1;
          if (d > 14.0) bad += 1;
          if (checked >= 6 && bad / checked > 0.35 && errSum / checked > 16.0) {
            rejected = true;
            break;
          }
        }
      }

      if (!rejected && checked > 0) {
        const coarseErr = errSum / checked;
        if (coarseErr < 13.0) {
          candidates.push({ dy, coarseErr, overlap });
        }
      }
    }

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      if (Math.abs(a.coarseErr - b.coarseErr) < 0.6) {
        return b.overlap - a.overlap;
      }
      return a.coarseErr - b.coarseErr;
    });

    const seen = new Set();
    const toVerify = [];
    for (let i = 0; i < Math.min(candidates.length, 44); i++) {
      const base = candidates[i].dy;
      for (let delta = -1; delta <= 1; delta++) {
        const dy = base + delta;
        if (dy >= minShift && dy <= maxShift && !seen.has(dy)) {
          seen.add(dy);
          toVerify.push(dy);
        }
      }
    }

    let best = null;
    for (let i = 0; i < toVerify.length; i++) {
      const dy = toVerify[i];
      const overlap = usableH - dy;

      let anchorErrs = [];
      for (let a = 0; a < anchors.length; a++) {
        const offset = anchors[a];
        if (offset >= overlap) break;
        anchorErrs.push(rowDiff(bufA, top + dy + offset, bufB, top + offset, width, cols));
      }

      // On small overlaps (12%-25%), sample dedicated anchors strictly inside the overlap band
      // so unrelated text lines with matching vertical spacing never spoof a stitch.
      if (anchorErrs.length < 4 && overlap >= 20) {
        const localAnchors = selectAnchorOffsets(bufB, top, top + overlap, width, cols, 12);
        if (localAnchors.length > anchorErrs.length) {
          anchorErrs = [];
          for (let a = 0; a < localAnchors.length; a++) {
            const offset = localAnchors[a];
            anchorErrs.push(rowDiff(bufA, top + dy + offset, bufB, top + offset, width, cols));
          }
        }
      }

      if (anchorErrs.length < 3 && regionTexture(bufB, top, top + overlap, width, cols) < 1.8) {
        continue;
      }

      // Compute trimmed anchor error (drops worst 15% so a single hovered/selected row won't break matching)
      let anchorTrimMean = 0;
      if (anchorErrs.length > 0) {
        anchorErrs.sort((a, b) => a - b);
        const keep =
          anchorErrs.length >= 6
            ? Math.max(4, Math.floor(anchorErrs.length * 0.85))
            : anchorErrs.length;
        let aSum = 0;
        for (let k = 0; k < keep; k++) aSum += anchorErrs[k];
        anchorTrimMean = aSum / keep;
      }

      const checks = Math.min(72, overlap);
      let errSum = 0;
      let goodRows = 0;
      const errors = new Float32Array(checks);

      for (let k = 0; k < checks; k++) {
        const offset = Math.floor((k * (overlap - 1)) / Math.max(1, checks - 1));
        const d = rowDiff(bufA, top + dy + offset, bufB, top + offset, width, cols);
        errors[k] = d;
        errSum += d;
        if (d <= 8.5) goodRows += 1;
      }

      const meanErr = errSum / checks;
      const goodFraction = goodRows / checks;
      errors.sort();
      const trimCount = Math.max(1, Math.floor(checks * 0.90));
      let trimSum = 0;
      for (let k = 0; k < trimCount; k++) trimSum += errors[k];
      const trimMean = trimSum / trimCount;
      const p85 = errors[Math.min(checks - 1, Math.floor(checks * 0.85))];

      // Real overlapping rows (even with ClearType or one hover row) achieve very low error;
      // require tighter anchor agreement on smaller overlaps so non-overlapping white pages warn cleanly.
      const isSmallOverlap = overlap / usableH < 0.22;
      const maxTrimMean = isSmallOverlap ? 4.5 : 6.0;
      const maxAnchorErr = isSmallOverlap ? 6.5 : 9.5;
      const maxP85 = isSmallOverlap ? 12.0 : 16.0;
      const minGood = isSmallOverlap ? 0.86 : 0.80;

      if (
        trimMean <= maxTrimMean &&
        meanErr <= 8.5 &&
        anchorTrimMean <= maxAnchorErr &&
        goodFraction >= minGood &&
        p85 <= maxP85
      ) {
        const combinedErr =
          anchorErrs.length > 0 ? trimMean * 0.5 + anchorTrimMean * 0.5 : trimMean;
        const score = combinedErr - (overlap / usableH) * 1.4;
        if (!best || score < best.score) {
          best = { dy, error: combinedErr, p85, goodFraction, overlap, score };
        }
      }
    }

    return best;
  }

  class ScrollStitcher {
    constructor(options) {
      const opts = options || {};
      this.maxHeight = opts.maxHeight || 20000;
      this.stickyMargin = typeof opts.stickyMargin === 'number' ? opts.stickyMargin : 50;
      this.reset();
    }

    reset() {
      this.width = 0;
      this.frameHeight = 0;
      this.topMargin = 0;
      this.bottomMargin = 0;
      this.marginsLocked = false;
      this.chunks = [];
      this.firstFullFrame = null;
      this.footerChunk = null;
      this.bodyHeight = 0;
      this.totalHeight = 0;
      this.framesCount = 0;
      this.lastFrame = null;
      this.cols = null;
      this.stitchedOnce = false;
      this.hadNoOverlap = false;
      this.reachedLimit = false;
    }

    addFrame(buffer, width, height) {
      const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
      const expected = width * height * 4;
      if (bytes.length < expected || width < 20 || height < 20) {
        return {
          status: 'duplicate',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          lastShift: 0,
        };
      }

      if (!this.lastFrame) {
        this.width = width;
        this.frameHeight = height;
        const initialMargin = Math.min(this.stickyMargin, Math.floor(height * 0.16));
        this.topMargin = initialMargin;
        this.bottomMargin = initialMargin;
        this.marginsLocked = false;
        this.cols = sampleColumns(width, 64);

        const copy = new Uint8Array(bytes.subarray(0, expected));
        const stride = width * 4;
        const bodyRows = height - this.bottomMargin;

        this.firstFullFrame = copy;
        this.lastFrame = copy;
        this.chunks = [{ data: new Uint8Array(copy.subarray(0, bodyRows * stride)), height: bodyRows }];
        this.footerChunk =
          this.bottomMargin > 0
            ? new Uint8Array(copy.subarray(bodyRows * stride, expected))
            : null;
        this.bodyHeight = bodyRows;
        this.totalHeight = height;
        this.framesCount = 1;

        return {
          status: 'first',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          maxHeight: this.maxHeight,
          reachedLimit: false,
          lastShift: 0,
        };
      }

      if (width !== this.width || height !== this.frameHeight) {
        this.hadNoOverlap = true;
        return {
          status: 'warn_fast',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          lastShift: 0,
        };
      }

      // 1. First check quickly whether the frame moved at all across the whole viewport.
      const wholeMotion = frameMotionStats(this.lastFrame, bytes, width, 0, height, this.cols);
      if (wholeMotion.avgDiff < 0.7 && wholeMotion.changedRows < 2) {
        return {
          status: 'duplicate',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          lastShift: 0,
        };
      }

      // 2. Automatically detect the moving vertical band and moving columns (skips fixed
      //    toolbars/ribbons, status bars, left sidebars, and right preview panes).
      const region = detectMovingRegion(this.lastFrame, bytes, width, height, this.cols);

      // If no moving content exists inside the detected region, ignore as unchanged.
      const regionMotion = frameMotionStats(
        this.lastFrame,
        bytes,
        width,
        region.top,
        region.bottom,
        region.cols
      );
      if (regionMotion.avgDiff < 0.8 && regionMotion.changedRows < 2) {
        return {
          status: 'duplicate',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          lastShift: 0,
        };
      }

      // 3. Find overlap inside the detected moving region first.
      let matchTop = region.top;
      let matchBottom = region.bottom;
      let match = findVerticalShift(
        this.lastFrame,
        bytes,
        width,
        matchTop,
        matchBottom,
        region.cols
      );

      // Fallback A: if dynamic trimming differed from locked margins, try the locked band with active cols.
      if (!match && this.marginsLocked) {
        const fbTop = this.topMargin;
        const fbBottom = height - this.bottomMargin;
        if (fbTop !== matchTop || fbBottom !== matchBottom) {
          match = findVerticalShift(this.lastFrame, bytes, width, fbTop, fbBottom, region.cols);
          if (match) {
            matchTop = fbTop;
            matchBottom = fbBottom;
          }
        }
      }

      // Fallback B: on white webpages/chat apps, blank white top/bottom margins look identical between
      // frames and can be over-trimmed as "static chrome". Retry on the full frame height [0..height)
      // so fast scrolls across white pages never miss a valid overlap.
      if (!match && (region.top > 0 || region.bottom < height)) {
        match = findVerticalShift(this.lastFrame, bytes, width, 0, height, region.cols);
        if (match) {
          matchTop = 0;
          matchBottom = height;
        }
      }

      if (!match) {
        let upMatch = findVerticalShift(
          bytes,
          this.lastFrame,
          width,
          region.top,
          region.bottom,
          region.cols
        );
        if (!upMatch && (region.top > 0 || region.bottom < height)) {
          upMatch = findVerticalShift(bytes, this.lastFrame, width, 0, height, region.cols);
        }
        if (upMatch) {
          return {
            status: 'scroll_up',
            framesCount: this.framesCount,
            totalHeight: this.totalHeight,
            lastShift: 0,
          };
        }
        this.hadNoOverlap = true;
        return {
          status: 'warn_fast',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          lastShift: 0,
        };
      }

      const stride = width * 4;

      // On the first stitched pair, lock sticky top/bottom margins based on the matched band
      // so File Explorer ribbons, browser headers, and status bars appear once, while blank
      // white margins on plain webpages don't get mistakenly stripped.
      if (!this.marginsLocked) {
        const lockTop = Math.min(Math.floor(height * 0.42), matchTop);
        const lockBotMargin = Math.min(Math.floor(height * 0.28), height - matchBottom);
        this.topMargin = lockTop;
        this.bottomMargin = lockBotMargin;
        this.marginsLocked = true;

        const bodyRows = height - this.bottomMargin;
        this.chunks = [
          {
            data: new Uint8Array(this.firstFullFrame.subarray(0, bodyRows * stride)),
            height: bodyRows,
          },
        ];
        this.footerChunk =
          this.bottomMargin > 0
            ? new Uint8Array(this.firstFullFrame.subarray(bodyRows * stride, expected))
            : null;
        this.bodyHeight = bodyRows;
      }

      if (this.bodyHeight + this.bottomMargin + match.dy > this.maxHeight) {
        this.reachedLimit = true;
        return {
          status: 'limit',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          maxHeight: this.maxHeight,
          reachedLimit: true,
          lastShift: 0,
        };
      }

      const sliceBottom = height - this.bottomMargin;
      const newStartRow = Math.max(this.topMargin, sliceBottom - match.dy);
      const newRows = match.dy;
      const safeStart = Math.max(0, Math.min(height - newRows, newStartRow));
      const slice = new Uint8Array(
        bytes.subarray(safeStart * stride, (safeStart + newRows) * stride)
      );

      this.chunks.push({ data: slice, height: newRows });
      this.bodyHeight += newRows;

      if (this.bottomMargin > 0) {
        this.footerChunk = new Uint8Array(bytes.subarray(sliceBottom * stride, expected));
      }

      this.totalHeight = this.bodyHeight + this.bottomMargin;
      this.framesCount += 1;
      this.stitchedOnce = true;
      this.lastFrame = new Uint8Array(bytes.subarray(0, expected));

      if (this.totalHeight >= this.maxHeight) {
        this.reachedLimit = true;
        return {
          status: 'limit',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          maxHeight: this.maxHeight,
          reachedLimit: true,
          lastShift: match.dy,
          overlap: match.overlap,
        };
      }

      return {
        status: 'stitched',
        framesCount: this.framesCount,
        totalHeight: this.totalHeight,
        maxHeight: this.maxHeight,
        reachedLimit: false,
        lastShift: match.dy,
        overlap: match.overlap,
      };
    }

    getResult() {
      if (this.chunks.length === 0) return null;

      if (this.framesCount === 1 && this.firstFullFrame) {
        return {
          buffer: this.firstFullFrame,
          width: this.width,
          height: this.frameHeight,
          framesCount: 1,
          hadNoOverlap: this.hadNoOverlap,
          reachedLimit: this.reachedLimit,
          maxHeight: this.maxHeight,
        };
      }

      const stride = this.width * 4;
      const finalHeight = this.bodyHeight + (this.footerChunk ? this.bottomMargin : 0);
      const output = new Uint8Array(finalHeight * stride);
      let cursor = 0;

      for (let i = 0; i < this.chunks.length; i++) {
        const chunk = this.chunks[i];
        output.set(chunk.data, cursor);
        cursor += chunk.height * stride;
      }
      if (this.footerChunk) {
        output.set(this.footerChunk, cursor);
      }

      return {
        buffer: output,
        width: this.width,
        height: finalHeight,
        framesCount: this.framesCount,
        hadNoOverlap: this.hadNoOverlap,
        reachedLimit: this.reachedLimit,
        maxHeight: this.maxHeight,
      };
    }
  }

  return {
    ScrollStitcher,
    findVerticalShift,
    detectMovingRegion,
    frameMotionStats,
    sampleColumns,
  };
});
