/**
 * Scrollsy Scroll Stitcher
 * Pure JavaScript row-overlap stitching engine.
 * Works offline inside Electron and preserves native pixel byte order.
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
    // Skip right scrollbar gutter and tiny left edge so fixed scrollbars never break matching.
    const left = Math.min(8, Math.floor(width * 0.02));
    const rightSkip = Math.min(26, Math.max(4, Math.floor(width * 0.07)));
    const right = Math.max(left + 1, width - rightSkip);
    const span = right - left;
    const count = Math.min(maxSamples, span);
    const cols = new Int32Array(count);
    for (let i = 0; i < count; i++) {
      cols[i] = left + Math.floor((i * (span - 1)) / Math.max(1, count - 1));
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

  /**
   * Measures both average difference and how many sampled rows changed noticeably.
   * Prevents sparse white documentation/article pages from being dropped as duplicates.
   */
  function frameMotionStats(bufA, bufB, width, height, cols) {
    const rowSteps = Math.min(48, height);
    let total = 0;
    let changedRows = 0;
    for (let i = 0; i < rowSteps; i++) {
      const y = Math.floor((i * (height - 1)) / Math.max(1, rowSteps - 1));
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

  function frameDiff(bufA, bufB, width, height, cols) {
    return frameMotionStats(bufA, bufB, width, height, cols).avgDiff;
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
    const avgColStd = colStdSum / steps;
    const avgRowChange = steps > 1 ? rowAvgDiff / (steps - 1) : 0;
    return avgColStd * 0.5 + avgRowChange;
  }

  function rowContrast(buf, row, width, cols) {
    const stride = width * 4;
    const off = row * stride;
    const n = cols.length;
    let minL = 255;
    let maxL = 0;
    let sum = 0;
    let sumSq = 0;
    for (let i = 0; i < n; i++) {
      const p = cols[i] * 4;
      const lum = (buf[off + p] + buf[off + p + 1] + buf[off + p + 2]) / 3;
      if (lum < minL) minL = lum;
      if (lum > maxL) maxL = lum;
      sum += lum;
      sumSq += lum * lum;
    }
    const mean = sum / n;
    const std = Math.sqrt(Math.max(0, sumSq / n - mean * mean));
    return { std, range: maxL - minL };
  }

  /**
   * Detects static header/footer bars that stay frozen while content scrolls.
   * Requires actual visual detail (text/icons/borders) so blank padding is never trimmed.
   */
  function detectStickyEdge(bufA, bufB, width, height, cols, fromBottom) {
    const maxEdge = Math.min(Math.floor(height * (fromBottom ? 0.15 : 0.20)), fromBottom ? 140 : 160);
    let edge = 0;
    let hasDetail = false;
    let softAllowance = 0;

    for (let i = 0; i < maxEdge; i++) {
      const y = fromBottom ? height - 1 - i : i;
      const d = rowDiff(bufA, y, bufB, y, width, cols);
      if (d <= 2.6) {
        const c = rowContrast(bufA, y, width, cols);
        if (c.std > 2.2 || c.range > 10) {
          hasDetail = true;
        }
        edge = i + 1;
        softAllowance = 0;
      } else if (d <= 5.0 && edge >= 10 && softAllowance < 2) {
        edge = i + 1;
        softAllowance += 1;
      } else {
        break;
      }
    }

    if (edge < 8 || !hasDetail) return 0;
    return edge;
  }

  /**
   * Finds vertical shift `dy` such that rows `[top + dy .. bottom - 1]` of bufA
   * match rows `[top .. bottom - 1 - dy]` of bufB.
   * Uses robust row-matching so crisp text, ClearType/Retina anti-aliasing,
   * blinking cursors, and large mouse-wheel jumps still match accurately.
   */
  function findVerticalShift(bufA, bufB, width, top, bottom, cols) {
    const usableH = bottom - top;
    if (usableH < 44) return null;

    // Allow up to ~90% page jumps so normal mouse-wheel / Page Down scrolls still stitch.
    const minOverlap = Math.max(36, Math.floor(usableH * 0.10));
    const minShift = 2;
    const maxShift = usableH - minOverlap;
    if (maxShift < minShift) return null;

    // Coarse scan: step 2px on tall regions, then refine +/-1px during dense verification.
    const step = usableH > 600 ? 2 : 1;
    const coarseChecks = 20;
    const candidates = [];

    for (let dy = minShift; dy <= maxShift; dy += step) {
      const overlap = usableH - dy;
      let errSum = 0;
      let rejected = false;
      for (let i = 0; i < coarseChecks; i++) {
        const offset = Math.floor((i * (overlap - 1)) / Math.max(1, coarseChecks - 1));
        const d = rowDiff(bufA, top + dy + offset, bufB, top + offset, width, cols);
        errSum += d;
        // Wait until at least 6 rows are checked so 1-2 sharp text lines shifted by 1px don't falsely reject.
        if (i >= 5 && errSum / (i + 1) > 16.0) {
          rejected = true;
          break;
        }
      }
      if (!rejected) {
        const coarseErr = errSum / coarseChecks;
        if (coarseErr < 10.5) {
          candidates.push({ dy, coarseErr });
        }
      }
    }

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => a.coarseErr - b.coarseErr);
    const seen = new Set();
    const toVerify = [];
    for (let i = 0; i < Math.min(candidates.length, 28); i++) {
      const base = candidates[i].dy;
      for (let delta = -step; delta <= step; delta++) {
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
      const tex = regionTexture(bufB, top, top + overlap, width, cols);
      if (tex < 1.8) continue;

      const checks = Math.min(64, overlap);
      let errSum = 0;
      let goodRows = 0;
      const errors = new Float32Array(checks);

      for (let k = 0; k < checks; k++) {
        const offset = Math.floor((k * (overlap - 1)) / Math.max(1, checks - 1));
        const d = rowDiff(bufA, top + dy + offset, bufB, top + offset, width, cols);
        errors[k] = d;
        errSum += d;
        if (d <= 10.0) {
          goodRows += 1;
        }
      }

      const meanErr = errSum / checks;
      const goodFraction = goodRows / checks;

      // Robust 90th-percentile check tolerates a blinking cursor or hover line while rejecting wrong matches.
      errors.sort();
      const p90 = errors[Math.min(checks - 1, Math.floor(checks * 0.9))];

      if (meanErr <= 6.5 && goodFraction >= 0.85 && p90 <= 16.0) {
        // Prefer larger overlap when errors are nearly equal so lines are never skipped or doubled.
        const score = meanErr - (overlap / usableH) * 1.4;
        if (!best || score < best.score) {
          best = { dy, error: meanErr, p90, goodFraction, overlap, score };
        }
      }
    }

    return best;
  }

  class ScrollStitcher {
    constructor(options) {
      const opts = options || {};
      this.maxHeight = opts.maxHeight || 20000;
      this.reset();
    }

    reset() {
      this.width = 0;
      this.frameHeight = 0;
      this.chunks = [];
      this.totalHeight = 0;
      this.framesCount = 0;
      this.lastFrame = null;
      this.cols = null;
      this.stickyTop = 0;
      this.stickyBottom = 0;
      this.footerChunk = null;
      this.bodyHeight = 0;
      this.stitchedOnce = false;
    }

    getStatus() {
      return {
        framesCount: this.framesCount,
        totalHeight: this.totalHeight,
      };
    }

    /**
     * Adds a captured frame (raw 4-byte pixels, width, height).
     * Returns status info so the UI can update counts or warn the user to scroll slower.
     */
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

      // First frame initializes the stitched canvas
      if (!this.lastFrame) {
        this.width = width;
        this.frameHeight = height;
        this.cols = sampleColumns(width, 56);
        const copy = new Uint8Array(bytes.subarray(0, expected));
        this.lastFrame = copy;
        this.chunks = [{ data: copy, height: height }];
        this.bodyHeight = height;
        this.totalHeight = height;
        this.framesCount = 1;
        return {
          status: 'first',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          lastShift: 0,
        };
      }

      // Safety guard if resolution changed unexpectedly
      if (width !== this.width || height !== this.frameHeight) {
        return {
          status: 'warn_fast',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          lastShift: 0,
        };
      }

      // Ignore frames where nothing actually moved
      const motion = frameMotionStats(this.lastFrame, bytes, width, height, this.cols);
      if (motion.avgDiff < 0.8 && motion.changedRows < 2) {
        return {
          status: 'duplicate',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          lastShift: 0,
        };
      }

      // Detect sticky header/footer edges on the first real scroll movement, then lock them
      // so every subsequent frame uses exact, consistent row boundaries (zero drift).
      let top = this.stickyTop;
      let bottomTrim = this.stickyBottom;
      if (!this.stitchedOnce) {
        top = detectStickyEdge(this.lastFrame, bytes, width, height, this.cols, false);
        bottomTrim = detectStickyEdge(this.lastFrame, bytes, width, height, this.cols, true);
        if (height - top - bottomTrim < 50) {
          top = 0;
          bottomTrim = 0;
        }
      }
      const bottom = height - bottomTrim;

      // Try downward scroll match first
      let match = findVerticalShift(this.lastFrame, bytes, width, top, bottom, this.cols);

      // If sticky edge detection was overly aggressive on the first move, retry full height once
      if (!match && !this.stitchedOnce && (top > 0 || bottomTrim > 0)) {
        const fullMatch = findVerticalShift(this.lastFrame, bytes, width, 0, height, this.cols);
        if (fullMatch) {
          top = 0;
          bottomTrim = 0;
          match = fullMatch;
        }
      }

      if (!match) {
        const checkBottom = height - bottomTrim;
        const upMatch = findVerticalShift(bytes, this.lastFrame, width, top, checkBottom, this.cols);
        if (upMatch) {
          return {
            status: 'scroll_up',
            framesCount: this.framesCount,
            totalHeight: this.totalHeight,
            lastShift: 0,
          };
        }
        return {
          status: 'warn_fast',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          lastShift: 0,
        };
      }

      // Safety limit so RAM stays safe on huge pages
      if (this.bodyHeight + match.dy > this.maxHeight) {
        return {
          status: 'limit',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          lastShift: 0,
        };
      }

      const stride = width * 4;
      const finalBottom = height - bottomTrim;

      // On the first stitched movement, retroactively drop any detected sticky footer
      // from the first chunk so it only appears once at the very bottom.
      if (!this.stitchedOnce && bottomTrim > 0 && this.chunks.length === 1) {
        const keepRows = height - bottomTrim;
        this.chunks[0] = {
          data: this.chunks[0].data.subarray(0, keepRows * stride),
          height: keepRows,
        };
        this.bodyHeight = keepRows;
      }

      this.stickyTop = top;
      this.stickyBottom = bottomTrim;
      this.stitchedOnce = true;

      // Keep latest sticky footer to append cleanly when user clicks Done
      if (this.stickyBottom > 0) {
        this.footerChunk = new Uint8Array(
          bytes.subarray((height - this.stickyBottom) * stride, expected)
        );
      } else {
        this.footerChunk = null;
      }

      // Extract ONLY the newly revealed rows from the new frame (no repeated or missing lines)
      const newStartRow = finalBottom - match.dy;
      const newRows = match.dy;
      const slice = new Uint8Array(
        bytes.subarray(newStartRow * stride, (newStartRow + newRows) * stride)
      );

      this.chunks.push({ data: slice, height: newRows });
      this.bodyHeight += newRows;
      this.totalHeight = this.bodyHeight + this.stickyBottom;
      this.framesCount += 1;
      this.lastFrame = new Uint8Array(bytes.subarray(0, expected));

      return {
        status: 'stitched',
        framesCount: this.framesCount,
        totalHeight: this.totalHeight,
        lastShift: match.dy,
        overlap: match.overlap,
      };
    }

    getResult() {
      if (this.chunks.length === 0) return null;
      const stride = this.width * 4;
      const finalHeight = this.bodyHeight + (this.footerChunk ? this.stickyBottom : 0);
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
      };
    }
  }

  return {
    ScrollStitcher,
    findVerticalShift,
    frameDiff,
    frameMotionStats,
    sampleColumns,
  };
});
