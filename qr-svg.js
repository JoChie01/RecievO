"use strict";

/* ==========================================================================
   ReceivO v2.1 — Zero-Dependency ISO/IEC 18004 QR Code SVG Generator
   Model 2, Byte Mode, ECC Level M (default) & L (auto-fallback for long URLs)
   Versions 1..10 (up to 213 UTF-8 bytes at ECC M, 271 UTF-8 bytes at ECC L)
   ========================================================================== */

(function initReceivoQr(global) {
  const ALIGN_COORDS = [
    null,
    [],
    [6, 18],
    [6, 22],
    [6, 26],
    [6, 30],
    [6, 34],
    [6, 22, 38],
    [6, 24, 42],
    [6, 26, 46],
    [6, 28, 50]
  ];

  // [ecPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw]
  const VERSION_SPECS = {
    L: [
      null,
      [7, 1, 19, 0, 0],
      [10, 1, 34, 0, 0],
      [15, 1, 55, 0, 0],
      [20, 1, 80, 0, 0],
      [26, 1, 108, 0, 0],
      [18, 2, 68, 0, 0],
      [20, 2, 78, 0, 0],
      [24, 2, 97, 0, 0],
      [30, 2, 116, 0, 0],
      [18, 2, 68, 2, 69]
    ],
    M: [
      null,
      [10, 1, 16, 0, 0],
      [16, 1, 28, 0, 0],
      [26, 1, 44, 0, 0],
      [18, 2, 32, 0, 0],
      [24, 2, 43, 0, 0],
      [16, 4, 27, 0, 0],
      [18, 4, 31, 0, 0],
      [22, 2, 38, 2, 39],
      [22, 3, 36, 2, 37],
      [26, 4, 43, 1, 44]
    ]
  };

  // Precomputed GF(256) exp/log tables (primitive poly 0x11d)
  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  {
    let x = 1;
    for (let i = 0; i < 255; i += 1) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i += 1) {
      GF_EXP[i] = GF_EXP[i - 255];
    }
  }

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = [1];
    for (let i = 0; i < degree; i += 1) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = GF_EXP[i];
      for (let j = 0; j < poly.length; j += 1) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsRemainder(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i += 1) {
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < ecLen - 1; j += 1) {
        rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor);
      }
      rem[ecLen - 1] = gfMul(gen[ecLen], factor);
    }
    return rem;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== "undefined") {
      return Array.from(new TextEncoder().encode(str));
    }
    const out = [];
    for (let i = 0; i < str.length; i += 1) {
      const c = str.charCodeAt(i);
      if (c < 128) out.push(c);
      else if (c < 2048) {
        out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else {
        out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return out;
  }

  function computeFormatBits(ecc, mask) {
    // ISO/IEC 18004 ECC indicator: L = 01, M = 00
    const eccBits = ecc === "M" ? 0b00 : 0b01;
    const data = (eccBits << 3) | (mask & 7);
    let rem = data << 10;
    const poly = 0x537;
    for (let i = 14; i >= 10; i -= 1) {
      if ((rem >>> i) & 1) rem ^= poly << (i - 10);
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function computeVersionBits(version) {
    // ISO/IEC 18004 BCH(18,6) version info for Versions 7..40
    let rem = version << 12;
    const poly = 0x1f25;
    for (let i = 17; i >= 12; i -= 1) {
      if ((rem >>> i) & 1) rem ^= poly << (i - 12);
    }
    return (version << 12) | rem;
  }

  function maskBit(mask, r, c) {
    switch (mask) {
      case 0: return ((r + c) & 1) === 0;
      case 1: return (r & 1) === 0;
      case 2: return (c % 3) === 0;
      case 3: return ((r + c) % 3) === 0;
      case 4: return (((r >> 1) + Math.floor(c / 3)) & 1) === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return ((((r * c) % 2) + ((r * c) % 3)) & 1) === 0;
      default: return ((((r + c) % 2) + ((r * c) % 3)) & 1) === 0;
    }
  }

  function selectVersionAndEcc(byteLen, requestedEcc) {
    const eccOrder = requestedEcc === "L" ? ["L"] : ["M", "L"];
    for (let e = 0; e < eccOrder.length; e += 1) {
      const ecc = eccOrder[e];
      const table = VERSION_SPECS[ecc];
      for (let v = 1; v < table.length; v += 1) {
        const [, g1Blocks, g1Data, g2Blocks, g2Data] = table[v];
        const dataCapacity = g1Blocks * g1Data + g2Blocks * g2Data;
        const headerBits = 4 + (v >= 10 ? 16 : 8);
        if (headerBits + byteLen * 8 <= dataCapacity * 8) {
          return { version: v, ecc, spec: table[v] };
        }
      }
    }
    throw new Error("QR payload too long (max 271 UTF-8 bytes for Versions 1-10).");
  }

  function encodeMatrix(text, options = {}) {
    const bytes = utf8Bytes(String(text || ""));
    const requestedEcc = options && options.ecc === "L" ? "L" : "M";
    const { version, ecc, spec } = selectVersionAndEcc(bytes.length, requestedEcc);

    const [ecPerBlock, g1Blocks, g1DataCw, g2Blocks, g2DataCw] = spec;
    const alignCoords = ALIGN_COORDS[version];
    const dataCapacity = g1Blocks * g1DataCw + g2Blocks * g2DataCw;
    const countBits = version >= 10 ? 16 : 8;

    // Build bit buffer: Mode 0100 (byte), length, bytes, terminator, pad bytes
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
    };
    pushBits(0b0100, 4);
    pushBits(bytes.length, countBits);
    bytes.forEach((b) => pushBits(b, 8));
    pushBits(0, Math.min(4, dataCapacity * 8 - bits.length));
    while (bits.length % 8 !== 0) bits.push(0);

    const dataCodewords = [];
    for (let i = 0; i < bits.length; i += 8) {
      let byte = 0;
      for (let j = 0; j < 8; j += 1) byte = (byte << 1) | bits[i + j];
      dataCodewords.push(byte);
    }
    const pads = [0xec, 0x11];
    let padIdx = 0;
    while (dataCodewords.length < dataCapacity) {
      dataCodewords.push(pads[padIdx & 1]);
      padIdx += 1;
    }

    // Split into Group 1 & Group 2 blocks and compute Reed-Solomon EC codewords
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (let b = 0; b < g1Blocks; b += 1) {
      const chunk = dataCodewords.slice(offset, offset + g1DataCw);
      offset += g1DataCw;
      dataBlocks.push(chunk);
      ecBlocks.push(rsRemainder(chunk, ecPerBlock));
    }
    for (let b = 0; b < g2Blocks; b += 1) {
      const chunk = dataCodewords.slice(offset, offset + g2DataCw);
      offset += g2DataCw;
      dataBlocks.push(chunk);
      ecBlocks.push(rsRemainder(chunk, ecPerBlock));
    }

    // Interleave data codewords, then EC codewords across all blocks
    const finalBytes = [];
    const maxBlockDataLen = Math.max(g1DataCw, g2DataCw);
    for (let i = 0; i < maxBlockDataLen; i += 1) {
      for (let b = 0; b < dataBlocks.length; b += 1) {
        if (i < dataBlocks[b].length) finalBytes.push(dataBlocks[b][i]);
      }
    }
    for (let i = 0; i < ecPerBlock; i += 1) {
      for (let b = 0; b < ecBlocks.length; b += 1) {
        finalBytes.push(ecBlocks[b][i]);
      }
    }

    const size = version * 4 + 17;
    const modules = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

    const setFunc = (r, c, dark) => {
      if (r < 0 || r >= size || c < 0 || c >= size) return;
      modules[r][c] = dark ? 1 : 0;
      isFunc[r][c] = 1;
    };

    // Finder patterns + separators
    const drawFinder = (top, left) => {
      for (let dr = -1; dr <= 7; dr += 1) {
        for (let dc = -1; dc <= 7; dc += 1) {
          const r = top + dr;
          const c = left + dc;
          if (r < 0 || r >= size || c < 0 || c >= size) continue;
          const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
          setFunc(r, c, dist !== 2 && dist !== 4);
        }
      }
    };
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Alignment patterns
    for (let i = 0; i < alignCoords.length; i += 1) {
      for (let j = 0; j < alignCoords.length; j += 1) {
        if (
          (i === 0 && j === 0) ||
          (i === 0 && j === alignCoords.length - 1) ||
          (i === alignCoords.length - 1 && j === 0)
        ) {
          continue;
        }
        const cr = alignCoords[i];
        const cc = alignCoords[j];
        for (let dr = -2; dr <= 2; dr += 1) {
          for (let dc = -2; dc <= 2; dc += 1) {
            setFunc(cr + dr, cc + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
          }
        }
      }
    }

    // Timing patterns
    for (let i = 8; i < size - 8; i += 1) {
      setFunc(6, i, (i & 1) === 0);
      setFunc(i, 6, (i & 1) === 0);
    }

    // Reserve format info areas & dark module
    for (let i = 0; i <= 8; i += 1) {
      if (i !== 6) {
        setFunc(8, i, false);
        setFunc(i, 8, false);
      }
    }
    for (let i = 0; i < 8; i += 1) {
      setFunc(8, size - 1 - i, false);
      setFunc(size - 1 - i, 8, false);
    }
    setFunc(size - 8, 8, true);

    // Write 18-bit BCH(18,6) version info blocks for Versions 7..10
    if (version >= 7) {
      const verBits = computeVersionBits(version);
      for (let i = 0; i < 18; i += 1) {
        const dark = ((verBits >>> i) & 1) === 1;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setFunc(a, b, dark);
        setFunc(b, a, dark);
      }
    }

    // Place data bits in upward/downward 2-column zigzag
    let bitIndex = 0;
    const totalBits = finalBytes.length * 8;
    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      const upward = (((size - 1 - right) >> 1) & 1) === 0;
      for (let step = 0; step < size; step += 1) {
        const r = upward ? size - 1 - step : step;
        for (let dx = 0; dx < 2; dx += 1) {
          const c = right - dx;
          if (isFunc[r][c]) continue;
          let dark = false;
          if (bitIndex < totalBits) {
            dark = ((finalBytes[bitIndex >> 3] >>> (7 - (bitIndex & 7))) & 1) === 1;
            bitIndex += 1;
          }
          modules[r][c] = dark ? 1 : 0;
        }
      }
    }

    // ISO/IEC 18004 full 4-rule mask penalty evaluation (N1..N4)
    const FINDER_A = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const FINDER_B = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];

    const matchesFinder = (getter, start) => {
      let a = true;
      let b = true;
      for (let k = 0; k < 11; k += 1) {
        const v = getter(start + k);
        if (v !== FINDER_A[k]) a = false;
        if (v !== FINDER_B[k]) b = false;
        if (!a && !b) return false;
      }
      return true;
    };

    const scoreMask = (grid) => {
      let penalty = 0;
      let darkCount = 0;

      // N1 (rows) + N3 (rows) + dark module count
      for (let r = 0; r < size; r += 1) {
        const row = grid[r];
        let run = 1;
        darkCount += row[0];
        for (let c = 1; c < size; c += 1) {
          darkCount += row[c];
          if (row[c] === row[c - 1]) run += 1;
          else {
            if (run >= 5) penalty += 3 + (run - 5);
            run = 1;
          }
        }
        if (run >= 5) penalty += 3 + (run - 5);
        for (let c = 0; c <= size - 11; c += 1) {
          if (matchesFinder((idx) => row[idx], c)) penalty += 40;
        }
      }

      // N1 (cols) + N3 (cols)
      for (let c = 0; c < size; c += 1) {
        let run = 1;
        for (let r = 1; r < size; r += 1) {
          if (grid[r][c] === grid[r - 1][c]) run += 1;
          else {
            if (run >= 5) penalty += 3 + (run - 5);
            run = 1;
          }
        }
        if (run >= 5) penalty += 3 + (run - 5);
        for (let r = 0; r <= size - 11; r += 1) {
          if (matchesFinder((idx) => grid[idx][c], r)) penalty += 40;
        }
      }

      // N2: 2x2 same-color blocks
      for (let r = 0; r < size - 1; r += 1) {
        for (let c = 0; c < size - 1; c += 1) {
          const v = grid[r][c];
          if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
            penalty += 3;
          }
        }
      }

      // N4: dark/light balance
      const darkPct = (darkCount * 100) / (size * size);
      penalty += Math.floor(Math.abs(darkPct - 50) / 5) * 10;
      return penalty;
    };

    // ISO/IEC 18004 Format Information bit placement (grid[row][col])
    const writeFormat = (grid, mask) => {
      const fmt = computeFormatBits(ecc, mask);
      // Copy 1: around top-left finder (bits 0..5 col 8 down, 6..7 col 8, 8..14 row 8 left)
      for (let i = 0; i <= 5; i += 1) grid[i][8] = (fmt >>> i) & 1;
      grid[7][8] = (fmt >>> 6) & 1;
      grid[8][8] = (fmt >>> 7) & 1;
      grid[8][7] = (fmt >>> 8) & 1;
      for (let i = 9; i < 15; i += 1) grid[8][14 - i] = (fmt >>> i) & 1;

      // Copy 2: right of top-right finder (bits 0..7) & bottom-left finder (bits 8..14)
      for (let i = 0; i < 8; i += 1) grid[8][size - 1 - i] = (fmt >>> i) & 1;
      for (let i = 8; i < 15; i += 1) grid[size - 15 + i][8] = (fmt >>> i) & 1;
      grid[size - 8][8] = 1;
    };

    let bestGrid = null;
    let bestPenalty = Infinity;
    for (let m = 0; m < 8; m += 1) {
      const candidate = modules.map((row, r) => {
        const copy = new Uint8Array(row);
        for (let c = 0; c < size; c += 1) {
          if (!isFunc[r][c] && maskBit(m, r, c)) copy[c] ^= 1;
        }
        return copy;
      });
      writeFormat(candidate, m);
      const p = scoreMask(candidate);
      if (p < bestPenalty) {
        bestPenalty = p;
        bestGrid = candidate;
      }
    }

    return { version, ecc, size, grid: bestGrid };
  }

  function toSvg(text, options = {}) {
    const { size, grid } = encodeMatrix(text, options);
    const margin = Number.isFinite(options.margin) ? options.margin : 4;
    const total = size + margin * 2;
    const parts = [];
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (grid[r][c]) {
          parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
        }
      }
    }
    return `<svg class="invite-qr-svg" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="Scannable live room QR code"><rect width="${total}" height="${total}" fill="#ffffff"/><path fill="#151514" d="${parts.join("")}"/></svg>`;
  }

  global.ReceivoQR = { encodeMatrix, toSvg };
})(typeof window !== "undefined" ? window : globalThis);
