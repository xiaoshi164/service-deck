#!/usr/bin/env node
/**
 * Generate branded 24-bit uncompressed Windows BMP assets for the Tauri v2 NSIS installer:
 *  - src-tauri/nsis/sidebar.bmp (164 x 314) — Welcome & Finish left banner
 *  - src-tauri/nsis/header.bmp  (150 x 57)  — Inner pages top-right header image
 *
 * Zero external dependencies: decodes src-tauri/icons/icon.png using Node's built-in zlib
 * and writes standard Win32 BI_RGB 24-bit bottom-up BMP files accepted by makensis / MUI2.
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function clampByte(v) {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Decode a non-interlaced 8-bit RGB or RGBA PNG into { width, height, rgba: Uint8Array }.
 */
function decodePng(buf) {
  const sig = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== sig[i]) {
      throw new Error('Invalid PNG signature');
    }
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (type === 'IHDR') {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4; // skip CRC
  }

  if (bitDepth !== 8 || (colorType !== 6 && colorType !== 2) || interlace !== 0) {
    throw new Error(
      `Unsupported PNG format (bitDepth=${bitDepth}, colorType=${colorType}, interlace=${interlace})`
    );
  }

  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const inflated = zlib.inflateSync(Buffer.concat(idatChunks));
  const raw = new Uint8Array(height * stride);

  for (let y = 0; y < height; y++) {
    const filter = inflated[y * (stride + 1)];
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    for (let x = 0; x < stride; x++) {
      const filt = inflated[srcRow + x];
      const a = x >= bpp ? raw[dstRow + x - bpp] : 0;
      const b = y > 0 ? raw[dstRow - stride + x] : 0;
      const c = x >= bpp && y > 0 ? raw[dstRow - stride + x - bpp] : 0;
      let recon = filt;
      if (filter === 1) recon = (filt + a) & 0xff;
      else if (filter === 2) recon = (filt + b) & 0xff;
      else if (filter === 3) recon = (filt + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) recon = (filt + paethPredictor(a, b, c)) & 0xff;
      else if (filter !== 0) throw new Error(`Unknown PNG filter type: ${filter}`);
      raw[dstRow + x] = recon;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(raw);
  } else {
    for (let i = 0, j = 0; i < raw.length; i += 3, j += 4) {
      rgba[j] = raw[i];
      rgba[j + 1] = raw[i + 1];
      rgba[j + 2] = raw[i + 2];
      rgba[j + 3] = 255;
    }
  }
  return { width, height, rgba };
}

/**
 * High-quality premultiplied-alpha area-averaging downsampler.
 */
function resizeRgba(src, dstW, dstH) {
  const out = new Uint8Array(dstW * dstH * 4);
  const scaleX = src.width / dstW;
  const scaleY = src.height / dstH;

  for (let y = 0; y < dstH; y++) {
    const sy0 = y * scaleY;
    const sy1 = (y + 1) * scaleY;
    const iy0 = Math.floor(sy0);
    const iy1 = Math.min(src.height - 1, Math.ceil(sy1) - 1);

    for (let x = 0; x < dstW; x++) {
      const sx0 = x * scaleX;
      const sx1 = (x + 1) * scaleX;
      const ix0 = Math.floor(sx0);
      const ix1 = Math.min(src.width - 1, Math.ceil(sx1) - 1);

      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;
      let area = 0;

      for (let iy = iy0; iy <= iy1; iy++) {
        const wy = Math.min(sy1, iy + 1) - Math.max(sy0, iy);
        if (wy <= 0) continue;
        for (let ix = ix0; ix <= ix1; ix++) {
          const wx = Math.min(sx1, ix + 1) - Math.max(sx0, ix);
          if (wx <= 0) continue;
          const w = wx * wy;
          const idx = (iy * src.width + ix) * 4;
          const a = src.rgba[idx + 3] / 255;
          sumR += src.rgba[idx] * a * w;
          sumG += src.rgba[idx + 1] * a * w;
          sumB += src.rgba[idx + 2] * a * w;
          sumA += a * w;
          area += w;
        }
      }

      const outIdx = (y * dstW + x) * 4;
      const alpha = area > 0 ? sumA / area : 0;
      if (alpha > 0.0001) {
        out[outIdx] = clampByte(sumR / sumA);
        out[outIdx + 1] = clampByte(sumG / sumA);
        out[outIdx + 2] = clampByte(sumB / sumA);
        out[outIdx + 3] = clampByte(alpha * 255);
      }
    }
  }
  return { width: dstW, height: dstH, rgba: out };
}

class Canvas24 {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.rgb = new Uint8Array(width * height * 3);
  }

  blendPixel(x, y, r, g, b, alpha) {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height || alpha <= 0) return;
    const a = alpha >= 1 ? 1 : alpha;
    const idx = (y * this.width + x) * 3;
    const inv = 1 - a;
    this.rgb[idx] = clampByte(this.rgb[idx] * inv + r * a);
    this.rgb[idx + 1] = clampByte(this.rgb[idx + 1] * inv + g * a);
    this.rgb[idx + 2] = clampByte(this.rgb[idx + 2] * inv + b * a);
  }

  fillVerticalGradient(stops) {
    for (let y = 0; y < this.height; y++) {
      const t = this.height <= 1 ? 0 : y / (this.height - 1);
      let s0 = stops[0];
      let s1 = stops[stops.length - 1];
      for (let i = 0; i < stops.length - 1; i++) {
        if (t >= stops[i].pos && t <= stops[i + 1].pos) {
          s0 = stops[i];
          s1 = stops[i + 1];
          break;
        }
      }
      const span = Math.max(1e-6, s1.pos - s0.pos);
      const k = (t - s0.pos) / span;
      const r = s0.color[0] + (s1.color[0] - s0.color[0]) * k;
      const g = s0.color[1] + (s1.color[1] - s0.color[1]) * k;
      const b = s0.color[2] + (s1.color[2] - s0.color[2]) * k;
      for (let x = 0; x < this.width; x++) {
        const idx = (y * this.width + x) * 3;
        this.rgb[idx] = clampByte(r);
        this.rgb[idx + 1] = clampByte(g);
        this.rgb[idx + 2] = clampByte(b);
      }
    }
  }

  addRadialGlow(cx, cy, radius, color, peakAlpha) {
    const x0 = Math.max(0, Math.floor(cx - radius));
    const x1 = Math.min(this.width - 1, Math.ceil(cx + radius));
    const y0 = Math.max(0, Math.floor(cy - radius));
    const y1 = Math.min(this.height - 1, Math.ceil(cy + radius));
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const d = Math.hypot(x - cx, y - cy) / radius;
        if (d >= 1) continue;
        const falloff = (1 - d) * (1 - d);
        this.blendPixel(x, y, color[0], color[1], color[2], peakAlpha * falloff);
      }
    }
  }

  fillRoundedRect(x, y, w, h, radius, color, alpha, strokeColor = null, strokeAlpha = 0) {
    const x0 = Math.max(0, Math.floor(x - 1));
    const x1 = Math.min(this.width - 1, Math.ceil(x + w + 1));
    const y0 = Math.max(0, Math.floor(y - 1));
    const y1 = Math.min(this.height - 1, Math.ceil(y + h + 1));
    const cx = x + w / 2;
    const cy = y + h / 2;
    const bx = w / 2 - radius;
    const by = h / 2 - radius;

    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const qx = Math.abs(px + 0.5 - cx) - bx;
        const qy = Math.abs(py + 0.5 - cy) - by;
        const dist =
          Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
        if (dist < 0.75) {
          const cov = dist <= -0.5 ? 1 : Math.max(0, Math.min(1, 0.5 - dist));
          this.blendPixel(px, py, color[0], color[1], color[2], alpha * cov);
        }
        if (strokeColor && strokeAlpha > 0 && Math.abs(dist) < 1.1) {
          const borderCov = Math.max(0, 1 - Math.abs(dist + 0.25));
          this.blendPixel(
            px,
            py,
            strokeColor[0],
            strokeColor[1],
            strokeColor[2],
            strokeAlpha * borderCov
          );
        }
      }
    }
  }

  fillCircle(cx, cy, radius, color, alpha) {
    const x0 = Math.max(0, Math.floor(cx - radius - 1));
    const x1 = Math.min(this.width - 1, Math.ceil(cx + radius + 1));
    const y0 = Math.max(0, Math.floor(cy - radius - 1));
    const y1 = Math.min(this.height - 1, Math.ceil(cy + radius + 1));
    for (let py = y0; py <= y1; py++) {
      for (let px = x0; px <= x1; px++) {
        const dist = Math.hypot(px + 0.5 - cx, py + 0.5 - cy) - radius;
        if (dist < 0.75) {
          const cov = dist <= -0.5 ? 1 : Math.max(0, Math.min(1, 0.5 - dist));
          this.blendPixel(px, py, color[0], color[1], color[2], alpha * cov);
        }
      }
    }
  }

  drawRgba(img, dstX, dstY, shadow = false) {
    if (shadow) {
      const cx = dstX + img.width / 2;
      const cy = dstY + img.height * 0.56;
      this.addRadialGlow(cx, cy, img.width * 0.68, [4, 7, 16], 0.45);
    }
    for (let y = 0; y < img.height; y++) {
      for (let x = 0; x < img.width; x++) {
        const idx = (y * img.width + x) * 4;
        const a = img.rgba[idx + 3] / 255;
        if (a <= 0) continue;
        this.blendPixel(dstX + x, dstY + y, img.rgba[idx], img.rgba[idx + 1], img.rgba[idx + 2], a);
      }
    }
  }

  toBmp24Buffer() {
    const rowStride = Math.ceil((this.width * 3) / 4) * 4;
    const pixelDataSize = rowStride * this.height;
    const fileSize = 54 + pixelDataSize;
    const out = Buffer.alloc(fileSize);

    // BITMAPFILEHEADER (14 bytes)
    out[0] = 0x42; // 'B'
    out[1] = 0x4d; // 'M'
    out.writeUInt32LE(fileSize, 2);
    out.writeUInt32LE(0, 6);
    out.writeUInt32LE(54, 10);

    // BITMAPINFOHEADER (40 bytes)
    out.writeUInt32LE(40, 14);
    out.writeInt32LE(this.width, 18);
    out.writeInt32LE(this.height, 22); // positive = bottom-up
    out.writeUInt16LE(1, 26); // planes
    out.writeUInt16LE(24, 28); // 24-bit RGB
    out.writeUInt32LE(0, 30); // BI_RGB uncompressed
    out.writeUInt32LE(pixelDataSize, 34);
    out.writeInt32LE(2835, 38); // 72 DPI
    out.writeInt32LE(2835, 42);
    out.writeUInt32LE(0, 46);
    out.writeUInt32LE(0, 50);

    // Bottom-up BGR rows
    for (let y = 0; y < this.height; y++) {
      const srcY = this.height - 1 - y;
      const dstRow = 54 + y * rowStride;
      for (let x = 0; x < this.width; x++) {
        const srcIdx = (srcY * this.width + x) * 3;
        const dstIdx = dstRow + x * 3;
        out[dstIdx] = this.rgb[srcIdx + 2]; // B
        out[dstIdx + 1] = this.rgb[srcIdx + 1]; // G
        out[dstIdx + 2] = this.rgb[srcIdx]; // R
      }
    }
    return out;
  }
}

function buildSidebarBmp(iconSrc) {
  const W = 164;
  const H = 314;
  const c = new Canvas24(W, H);

  // Sleek Obsidian-to-Midnight Indigo vertical backdrop matching ServiceDeck's signature palette
  c.fillVerticalGradient([
    { pos: 0.0, color: [15, 20, 36] },
    { pos: 0.45, color: [20, 30, 56] },
    { pos: 1.0, color: [16, 24, 44] },
  ]);

  // Ambient aura glows behind the ServiceDeck mascot and lower corner
  c.addRadialGlow(82, 106, 94, [86, 152, 250], 0.34);
  c.addRadialGlow(130, 56, 72, [118, 126, 255], 0.18);
  c.addRadialGlow(32, 272, 86, [56, 189, 248], 0.14);
  c.addRadialGlow(134, 286, 68, [74, 222, 128], 0.1);

  // Subtle geometric dot-matrix pattern for refined engineering depth
  for (let y = 14; y < H - 10; y += 14) {
    for (let x = 12; x < W - 8; x += 14) {
      const distFromIcon = Math.hypot(x - 82, y - 106);
      if (distFromIcon < 52) continue;
      c.blendPixel(x, y, 165, 195, 255, 0.1);
    }
  }

  // Soft translucent orbital ring behind the icon
  c.fillRoundedRect(30, 54, 104, 104, 26, [255, 255, 255], 0.045, [130, 175, 255], 0.18);

  // Crisp downsampled ServiceDeck icon (90x90) centered in upper visual focal point
  const icon90 = resizeRgba(iconSrc, 90, 90);
  c.drawRgba(icon90, Math.round((W - 90) / 2), 61, true);

  // Clean decorative mini "Service Orchestrator" card below the icon (DPI-proof, no blurry raster text)
  const cardX = 22;
  const cardY = 186;
  const cardW = 120;
  const cardH = 74;
  c.fillRoundedRect(cardX, cardY, cardW, cardH, 10, [11, 15, 28], 0.62, [130, 168, 255], 0.22);

  // Mini window dots in card header
  c.fillCircle(cardX + 11, cardY + 11, 2.2, [248, 113, 113], 0.75);
  c.fillCircle(cardX + 19, cardY + 11, 2.2, [251, 191, 36], 0.75);
  c.fillCircle(cardX + 27, cardY + 11, 2.2, [74, 222, 128], 0.85);
  // Subtle divider line
  for (let x = cardX + 8; x < cardX + cardW - 8; x++) {
    c.blendPixel(x, cardY + 19, 255, 255, 255, 0.08);
  }

  // 3 mini service status rows (green / sky-blue / purple)
  const rows = [
    { y: cardY + 27, dot: [74, 222, 128], barW: 62, pill: [74, 222, 128] },
    { y: cardY + 43, dot: [56, 189, 248], barW: 50, pill: [91, 124, 250] },
    { y: cardY + 59, dot: [167, 139, 250], barW: 56, pill: [167, 139, 250] },
  ];
  for (const row of rows) {
    c.fillCircle(cardX + 13, row.y, 2.8, row.dot, 0.95);
    c.fillRoundedRect(cardX + 22, row.y - 2.5, row.barW, 5, 2.5, [226, 232, 240], 0.26);
    c.fillRoundedRect(cardX + cardW - 26, row.y - 3, 17, 6, 3, row.pill, 0.32);
  }

  // Minimalist accent bar near bottom
  c.fillRoundedRect(54, 284, 56, 3, 1.5, [91, 124, 250], 0.55);

  // Clean 1px right-edge hairline to frame smoothly against NSIS white panel
  for (let y = 0; y < H; y++) {
    c.blendPixel(W - 1, y, 91, 124, 250, 0.24);
  }

  return c.toBmp24Buffer();
}

function buildHeaderBmp(iconSrc) {
  const W = 150;
  const H = 57;
  const c = new Canvas24(W, H);

  // Seamless pure white matching NSIS MUI2 header background
  c.fillVerticalGradient([
    { pos: 0.0, color: [255, 255, 255] },
    { pos: 1.0, color: [255, 255, 255] },
  ]);

  // Subtle soft pastel radial halo behind the right-aligned icon
  c.addRadialGlow(116, 28, 30, [91, 124, 250], 0.1);

  // Crisp downsampled 40x40 ServiceDeck icon right-aligned
  const icon40 = resizeRgba(iconSrc, 40, 40);
  c.drawRgba(icon40, 96, 8, false);

  // Sleek 3px right-edge brand accent bar
  for (let y = 8; y < H - 8; y++) {
    const t = (y - 8) / (H - 16);
    const r = 86 + (112 - 86) * t;
    const g = 168 + (132 - 168) * t;
    const b = 245 + (250 - 245) * t;
    for (let x = W - 4; x < W - 1; x++) {
      c.blendPixel(x, y, r, g, b, 0.85);
    }
  }

  return c.toBmp24Buffer();
}

function main() {
  const iconPath = path.join(ROOT, 'src-tauri', 'icons', 'icon.png');
  const outDir = path.join(ROOT, 'src-tauri', 'nsis');
  fs.mkdirSync(outDir, { recursive: true });

  const iconSrc = decodePng(fs.readFileSync(iconPath));
  const sidebarBuf = buildSidebarBmp(iconSrc);
  const headerBuf = buildHeaderBmp(iconSrc);

  const sidebarPath = path.join(outDir, 'sidebar.bmp');
  const headerPath = path.join(outDir, 'header.bmp');
  fs.writeFileSync(sidebarPath, sidebarBuf);
  fs.writeFileSync(headerPath, headerBuf);

  console.log(
    `Generated NSIS assets: sidebar.bmp (${sidebarBuf.length} bytes, 164x314 24bpp), header.bmp (${headerBuf.length} bytes, 150x57 24bpp)`
  );
}

main();
