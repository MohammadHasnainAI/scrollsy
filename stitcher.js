/**
 * Scrollsy Scroll Stitcher
 * Pure JavaScript center-band row-overlap stitching engine.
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

  /**
   * Samples evenly spaced columns inside the center band (avoiding left margin and right scrollbar).
   */
  function sampleColumns(width, maxSamples) {
    const left = Math.min(Math.floor(width * 0.12), Math.max(8, Math.floor(width * 0.10)));
    const rightSkip = Math.min(Math.floor(width * 0.12), Math.max(20, Math.floor(width * 0.08)));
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

  /**
   * Measures motion inside the center band (ignoring sticky top/bottom 50px).
   * Detects real movement even on white/sparse text pages.
   */
  function frameMotionStats(bufA, bufB, width, top, bottom, cols) {
    const usableH = bottom - top;
    const rowSteps = Math.min(48, Math.max(1, usableH));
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
   * Accepts overlaps from 20% up to ~99% of usable center height so both slow scrolls
   * and large jumps up to 80% of the viewport stitch cleanly.
   * Uses active (text/detail) rows during coarse search so sparse white pages never drop the true shift.
   */
  function findVerticalShift(bufA, bufB, width, top, bottom, cols) {
    const usableH = bottom - top;
    if (usableH < 36) return null;

    const minOverlap = Math.max(16, Math.floor(usableH * 0.20));
    const minShift = 4;
    const maxShift = usableH - minOverlap;
    if (maxShift < minShift) return null;

    // Scan every single pixel shift so odd scroll offsets on tall viewports with thin text are never skipped.
    const step = 1;
    const coarseChecks = 20;
    const anchors = selectAnchorOffsets(bufB, top, bottom, width, cols, 24);
    const candidates = [];

    for (let dy = minShift; dy <= maxShift; dy += step) {
      const overlap = usableH - dy;
      let errSum = 0;
      let checked = 0;
      let rejected = false;

      if (anchors.length >= 4) {
        // Test active text rows in bufB that fall inside the overlap window [0 .. overlap - 1]
        for (let i = 0; i < anchors.length; i++) {
          const offset = anchors[i];
          if (offset >= overlap) break;
          const d = rowDiff(bufA, top + dy + offset, bufB, top + offset, width, cols);
          errSum += d;
          checked += 1;
          if (checked >= 4 && errSum / checked > 18.0) {
            rejected = true;
            break;
          }
        }
      }

      if (!rejected && checked < 4) {
        errSum = 0;
        checked = 0;
        for (let i = 0; i < coarseChecks; i++) {
          const offset = Math.floor((i * (overlap - 1)) / Math.max(1, coarseChecks - 1));
          const d = rowDiff(bufA, top + dy + offset, bufB, top + offset, width, cols);
          errSum += d;
          checked += 1;
          if (checked >= 6 && errSum / checked > 16.0) {
            rejected = true;
            break;
          }
        }
      }

      if (!rejected && checked > 0) {
        const coarseErr = errSum / checked;
        if (coarseErr < 10.5) {
          // Prefer candidates that match more anchor text rows and larger overlap
          candidates.push({ dy, coarseErr, overlap });
        }
      }
    }

    if (candidates.length === 0) return null;

    candidates.sort((a, b) => {
      if (Math.abs(a.coarseErr - b.coarseErr) < 0.5) {
        return b.overlap - a.overlap;
      }
      return a.coarseErr - b.coarseErr;
    });

    const seen = new Set();
    const toVerify = [];
    for (let i = 0; i < Math.min(candidates.length, 40); i++) {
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
      // Verify active text rows inside this overlap window so white-space cannot mask a wrong shift
      let anchorSum = 0;
      let anchorCount = 0;
      for (let a = 0; a < anchors.length; a++) {
        const offset = anchors[a];
        if (offset >= overlap) break;
        anchorSum += rowDiff(bufA, top + dy + offset, bufB, top + offset, width, cols);
        anchorCount += 1;
      }

      if (anchorCount < 3 && regionTexture(bufB, top, top + overlap, width, cols) < 1.6) {
        continue;
      }

      const checks = Math.min(64, overlap);
      let errSum = 0;
      let goodRows = 0;
      const errors = new Float32Array(checks);

      for (let k = 0; k < checks; k++) {
        const offset = Math.floor((k * (overlap - 1)) / Math.max(1, checks - 1));
        const d = rowDiff(bufA, top + dy + offset, bufB, top + offset, width, cols);
        errors[k] = d;
        errSum += d;
        if (d <= 10.0) goodRows += 1;
      }

      const anchorMean = anchorCount > 0 ? anchorSum / anchorCount : 0;

      const meanErr = errSum / checks;
      const goodFraction = goodRows / checks;
      errors.sort();
      const p90 = errors[Math.min(checks - 1, Math.floor(checks * 0.9))];

      if (meanErr <= 6.5 && anchorMean <= 9.0 && goodFraction >= 0.85 && p90 <= 16.0) {
        const combinedErr = anchorCount > 0 ? meanErr * 0.5 + anchorMean * 0.5 : meanErr;
        const score = combinedErr - (overlap / usableH) * 1.4;
        if (!best || score < best.score) {
          best = { dy, error: combinedErr, p90, goodFraction, overlap, score };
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

      // First frame initializes stitching using center band (ignoring top/bottom 50px for sticky bars)
      if (!this.lastFrame) {
        this.width = width;
        this.frameHeight = height;
        const margin = Math.min(this.stickyMargin, Math.floor(height * 0.16));
        this.topMargin = margin;
        this.bottomMargin = margin;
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

      const top = this.topMargin;
      const bottom = height - this.bottomMargin;

      // Ignore unchanged frames
      const motion = frameMotionStats(this.lastFrame, bytes, width, top, bottom, this.cols);
      if (motion.avgDiff < 0.8 && motion.changedRows < 2) {
        return {
          status: 'duplicate',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          lastShift: 0,
        };
      }

      // Find best downward overlap matching center band (ignoring top/bottom sticky bars)
      const match = findVerticalShift(this.lastFrame, bytes, width, top, bottom, this.cols);
      if (!match) {
        const upMatch = findVerticalShift(bytes, this.lastFrame, width, top, bottom, this.cols);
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

      if (this.bodyHeight + match.dy > this.maxHeight) {
        return {
          status: 'limit',
          framesCount: this.framesCount,
          totalHeight: this.totalHeight,
          lastShift: 0,
        };
      }

      const stride = width * 4;
      const newStartRow = bottom - match.dy;
      const newRows = match.dy;
      const slice = new Uint8Array(
        bytes.subarray(newStartRow * stride, (newStartRow + newRows) * stride)
      );

      this.chunks.push({ data: slice, height: newRows });
      this.bodyHeight += newRows;

      if (this.bottomMargin > 0) {
        this.footerChunk = new Uint8Array(bytes.subarray(bottom * stride, expected));
      }

      this.totalHeight = this.bodyHeight + this.bottomMargin;
      this.framesCount += 1;
      this.stitchedOnce = true;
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

      // If only 1 frame was ever captured, return the exact original full frame
      if (this.framesCount === 1 && this.firstFullFrame) {
        return {
          buffer: this.firstFullFrame,
          width: this.width,
          height: this.frameHeight,
          framesCount: 1,
          hadNoOverlap: this.hadNoOverlap,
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
      };
    }
  }

  return {
    ScrollStitcher,
    findVerticalShift,
    frameMotionStats,
    sampleColumns,
  };
});
