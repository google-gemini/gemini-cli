/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  MAX_BMP_DIMENSION,
  MAX_BMP_INPUT_BYTES,
  MAX_BMP_PIXELS,
  convertBmpToPng,
} from './bmpToPng.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Independent bit-by-bit IEEE 802.3 CRC-32 implementation (no shared lookup
 * table with `bmpToPng.ts`) for validating emitted PNG chunks.
 */
function independentCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc = (crc ^ byte) >>> 0;
    for (let bit = 0; bit < 8; bit++) {
      const lsb = crc & 1;
      crc >>>= 1;
      if (lsb !== 0) {
        crc = (crc ^ 0xedb88320) >>> 0;
      }
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

interface DecodedPng {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
  channels: number;
  pixels: number[][][];
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) {
    return a;
  }
  if (pb <= pc) {
    return b;
  }
  return c;
}

/**
 * Independently parses a PNG buffer, validates chunk structure and CRCs,
 * inflates IDAT data, unfilters scanlines, and returns pixel arrays.
 */
function decodeAndValidatePng(png: Buffer): DecodedPng {
  expect(png.length).toBeGreaterThanOrEqual(8 + 25 + 12 + 12);
  expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);

  let offset = 8;
  let ihdr: Buffer | null = null;
  const idatChunks: Buffer[] = [];
  let sawIend = false;

  while (offset < png.length) {
    expect(sawIend).toBe(false);
    expect(offset + 12).toBeLessThanOrEqual(png.length);

    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    expect(dataEnd + 4).toBeLessThanOrEqual(png.length);

    const expectedCrc = png.readUInt32BE(dataEnd);
    const actualCrc = independentCrc32(png.subarray(offset + 4, dataEnd));
    expect(actualCrc).toBe(expectedCrc);

    const chunkData = png.subarray(dataStart, dataEnd);
    if (type === 'IHDR') {
      expect(ihdr).toBeNull();
      expect(idatChunks.length).toBe(0);
      expect(length).toBe(13);
      ihdr = chunkData;
    } else if (type === 'IDAT') {
      expect(ihdr).not.toBeNull();
      idatChunks.push(chunkData);
    } else if (type === 'IEND') {
      expect(ihdr).not.toBeNull();
      expect(length).toBe(0);
      sawIend = true;
    }

    offset = dataEnd + 4;
  }

  expect(sawIend).toBe(true);
  expect(offset).toBe(png.length);
  expect(ihdr).not.toBeNull();
  expect(idatChunks.length).toBeGreaterThan(0);

  const header = ihdr!;
  const width = header.readUInt32BE(0);
  const height = header.readUInt32BE(4);
  const bitDepth = header[8];
  const colorType = header[9];
  const compressionMethod = header[10];
  const filterMethod = header[11];
  const interlaceMethod = header[12];

  expect(bitDepth).toBe(8);
  expect([2, 6]).toContain(colorType);
  expect(compressionMethod).toBe(0);
  expect(filterMethod).toBe(0);
  expect(interlaceMethod).toBe(0);

  const channels = colorType === 6 ? 4 : 3;
  const rawScanlines = inflateSync(Buffer.concat(idatChunks));
  const rowByteLength = width * channels;
  const stride = 1 + rowByteLength;
  expect(rawScanlines.length).toBe(height * stride);

  const unfiltered = Buffer.alloc(height * rowByteLength);
  for (let y = 0; y < height; y++) {
    const filterType = rawScanlines[y * stride];
    const srcStart = y * stride + 1;
    const dstStart = y * rowByteLength;
    const prevStart = (y - 1) * rowByteLength;

    for (let i = 0; i < rowByteLength; i++) {
      const raw = rawScanlines[srcStart + i];
      const left = i >= channels ? unfiltered[dstStart + i - channels] : 0;
      const up = y > 0 ? unfiltered[prevStart + i] : 0;
      const upLeft =
        y > 0 && i >= channels ? unfiltered[prevStart + i - channels] : 0;

      switch (filterType) {
        case 0:
          unfiltered[dstStart + i] = raw;
          break;
        case 1:
          unfiltered[dstStart + i] = (raw + left) & 0xff;
          break;
        case 2:
          unfiltered[dstStart + i] = (raw + up) & 0xff;
          break;
        case 3:
          unfiltered[dstStart + i] = (raw + ((left + up) >> 1)) & 0xff;
          break;
        case 4:
          unfiltered[dstStart + i] =
            (raw + paethPredictor(left, up, upLeft)) & 0xff;
          break;
        default:
          throw new Error(`Unexpected PNG filter type: ${filterType}`);
      }
    }
  }

  const pixels: number[][][] = [];
  for (let y = 0; y < height; y++) {
    const row: number[][] = [];
    for (let x = 0; x < width; x++) {
      const base = (y * width + x) * channels;
      const px: number[] = [];
      for (let c = 0; c < channels; c++) {
        px.push(unfiltered[base + c]);
      }
      row.push(px);
    }
    pixels.push(row);
  }

  return { width, height, bitDepth, colorType, channels, pixels };
}

interface BuildBmpOptions {
  dibHeaderSize?: number;
  width: number;
  rawHeight: number;
  planes?: number;
  bpp: number;
  compression?: number;
  clrUsed?: number;
  masks?: number[];
  palette?: Array<[number, number, number, number?]>;
  gapBytes?: number;
  pixelData: Buffer;
  pixelDataOffsetOverride?: number;
}

function buildBmp(opts: BuildBmpOptions): Buffer {
  const dibHeaderSize = opts.dibHeaderSize ?? 40;
  const compression = opts.compression ?? 0;
  const planes = opts.planes ?? 1;
  const clrUsed = opts.clrUsed ?? 0;
  const gapBytes = opts.gapBytes ?? 0;

  let extraMaskCount = 0;
  if (dibHeaderSize === 40 && compression === 3) {
    extraMaskCount = 3;
  } else if (dibHeaderSize === 40 && compression === 6) {
    extraMaskCount = 4;
  }
  const extraMasksBuf = Buffer.alloc(extraMaskCount * 4);
  if (extraMaskCount > 0 && opts.masks) {
    for (let i = 0; i < Math.min(extraMaskCount, opts.masks.length); i++) {
      extraMasksBuf.writeUInt32LE(opts.masks[i] >>> 0, i * 4);
    }
  }

  const dibBuf = Buffer.alloc(dibHeaderSize);
  dibBuf.writeUInt32LE(dibHeaderSize, 0);
  dibBuf.writeInt32LE(opts.width, 4);
  dibBuf.writeInt32LE(opts.rawHeight, 8);
  dibBuf.writeUInt16LE(planes, 12);
  dibBuf.writeUInt16LE(opts.bpp, 14);
  dibBuf.writeUInt32LE(compression, 16);
  dibBuf.writeUInt32LE(opts.pixelData.length, 20);
  dibBuf.writeInt32LE(2835, 24);
  dibBuf.writeInt32LE(2835, 28);
  dibBuf.writeUInt32LE(clrUsed, 32);
  dibBuf.writeUInt32LE(0, 36);

  if (dibHeaderSize >= 52 && opts.masks) {
    if (opts.masks[0] !== undefined) {
      dibBuf.writeUInt32LE(opts.masks[0] >>> 0, 40);
    }
    if (opts.masks[1] !== undefined) {
      dibBuf.writeUInt32LE(opts.masks[1] >>> 0, 44);
    }
    if (opts.masks[2] !== undefined) {
      dibBuf.writeUInt32LE(opts.masks[2] >>> 0, 48);
    }
    if (dibHeaderSize >= 56 && opts.masks[3] !== undefined) {
      dibBuf.writeUInt32LE(opts.masks[3] >>> 0, 52);
    }
  }

  const paletteEntries = opts.palette ?? [];
  const paletteBuf = Buffer.alloc(paletteEntries.length * 4);
  for (let i = 0; i < paletteEntries.length; i++) {
    const [r, g, b, reserved = 0] = paletteEntries[i];
    paletteBuf[i * 4] = b;
    paletteBuf[i * 4 + 1] = g;
    paletteBuf[i * 4 + 2] = r;
    paletteBuf[i * 4 + 3] = reserved;
  }

  const gapBuf = Buffer.alloc(gapBytes);
  const computedOffset =
    14 +
    dibBuf.length +
    extraMasksBuf.length +
    paletteBuf.length +
    gapBuf.length;
  const pixelDataOffset = opts.pixelDataOffsetOverride ?? computedOffset;
  const totalSize = computedOffset + opts.pixelData.length;

  const fileHeader = Buffer.alloc(14);
  fileHeader[0] = 0x42; // 'B'
  fileHeader[1] = 0x4d; // 'M'
  fileHeader.writeUInt32LE(totalSize, 2);
  fileHeader.writeUInt32LE(pixelDataOffset, 10);

  return Buffer.concat([
    fileHeader,
    dibBuf,
    extraMasksBuf,
    paletteBuf,
    gapBuf,
    opts.pixelData,
  ]);
}

describe('convertBmpToPng', () => {
  it('lets another event-loop callback cancel a large conversion', async () => {
    const width = 3840;
    const height = 2160;
    const bmp = buildBmp({
      width,
      rawHeight: height,
      bpp: 32,
      pixelData: Buffer.alloc(width * height * 4),
    });
    const controller = new AbortController();
    setImmediate(() => controller.abort());
    await expect(convertBmpToPng(bmp, controller.signal)).rejects.toMatchObject(
      { name: 'AbortError' },
    );
  });

  describe('WSLg CF_DIB 32-bpp BI_BITFIELDS (40-byte BITMAPINFOHEADER + 12-byte masks)', () => {
    it('decodes bottom-up 32-bpp BI_BITFIELDS into an opaque RGB PNG', async () => {
      // 2x2 bottom-up: row 0 in file is bottom row (y=1), row 1 in file is top row (y=0).
      const pixelData = Buffer.alloc(16);
      // Bottom row: (0,1)=Blue [0, 0, 255] with unused 0xff high byte, (1,1)=White [255, 255, 255]
      pixelData.writeUInt32LE(0xff0000ff, 0);
      pixelData.writeUInt32LE(0x00ffffff, 4);
      // Top row: (0,0)=Red [255, 0, 0], (1,0)=Green [0, 255, 0]
      pixelData.writeUInt32LE(0x00ff0000, 8);
      pixelData.writeUInt32LE(0x8000ff00, 12);

      const bmp = buildBmp({
        dibHeaderSize: 40,
        width: 2,
        rawHeight: 2,
        bpp: 32,
        compression: 3,
        masks: [0x00ff0000, 0x0000ff00, 0x000000ff],
        pixelData,
      });

      const png = await convertBmpToPng(bmp);
      const decoded = decodeAndValidatePng(png);

      expect(decoded.width).toBe(2);
      expect(decoded.height).toBe(2);
      expect(decoded.colorType).toBe(2);
      expect(decoded.pixels).toEqual([
        [
          [255, 0, 0],
          [0, 255, 0],
        ],
        [
          [0, 0, 255],
          [255, 255, 255],
        ],
      ]);
    });

    it('decodes top-down 32-bpp BI_BITFIELDS (negative height) in visual row order', async () => {
      const pixelData = Buffer.alloc(16);
      // Top row first when rawHeight < 0
      pixelData.writeUInt32LE(0x00123456, 0);
      pixelData.writeUInt32LE(0x00789abc, 4);
      // Bottom row second
      pixelData.writeUInt32LE(0x00def012, 8);
      pixelData.writeUInt32LE(0x00345678, 12);

      const bmp = buildBmp({
        dibHeaderSize: 40,
        width: 2,
        rawHeight: -2,
        bpp: 32,
        compression: 3,
        masks: [0x00ff0000, 0x0000ff00, 0x000000ff],
        pixelData,
      });

      const png = await convertBmpToPng(bmp);
      const decoded = decodeAndValidatePng(png);

      expect(decoded.colorType).toBe(2);
      expect(decoded.pixels).toEqual([
        [
          [0x12, 0x34, 0x56],
          [0x78, 0x9a, 0xbc],
        ],
        [
          [0xde, 0xf0, 0x12],
          [0x34, 0x56, 0x78],
        ],
      ]);
    });
  });

  describe('24-bpp and 32-bpp BI_RGB formats', () => {
    it('decodes 24-bpp BI_RGB bottom-up with 4-byte row stride padding', async () => {
      // width = 3 -> rowBytes = 9, rowStride = 12 (3 pad bytes per row)
      const row0Bottom = Buffer.from([
        30,
        20,
        10, // (0,1) -> RGB(10, 20, 30)
        60,
        50,
        40, // (1,1) -> RGB(40, 50, 60)
        90,
        80,
        70, // (2,1) -> RGB(70, 80, 90)
        0xaa,
        0xbb,
        0xcc, // padding (ignored)
      ]);
      const row1Top = Buffer.from([
        3,
        2,
        1, // (0,0) -> RGB(1, 2, 3)
        6,
        5,
        4, // (1,0) -> RGB(4, 5, 6)
        9,
        8,
        7, // (2,0) -> RGB(7, 8, 9)
        0xdd,
        0xee,
        0xff, // padding (ignored)
      ]);

      const bmp = buildBmp({
        width: 3,
        rawHeight: 2,
        bpp: 24,
        compression: 0,
        pixelData: Buffer.concat([row0Bottom, row1Top]),
      });

      const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
      expect(decoded.colorType).toBe(2);
      expect(decoded.pixels).toEqual([
        [
          [1, 2, 3],
          [4, 5, 6],
          [7, 8, 9],
        ],
        [
          [10, 20, 30],
          [40, 50, 60],
          [70, 80, 90],
        ],
      ]);
    });

    it('accepts omitted padding on the final physical row of a 24-bpp BI_RGB BMP', async () => {
      // width = 1 -> rowBytes = 3, rowStride = 4. For height = 2 (top-down):
      // requiredPixelBytes = 1 * 4 + 3 = 7 bytes (final physical row omits 1 pad byte).
      const pixelData = Buffer.from([
        0x11,
        0x22,
        0x33,
        0x00, // row 0 (padded to 4 bytes) -> RGB(0x33, 0x22, 0x11)
        0x44,
        0x55,
        0x66, // row 1 (unpadded 3 bytes) -> RGB(0x66, 0x55, 0x44)
      ]);

      const bmp = buildBmp({
        width: 1,
        rawHeight: -2,
        bpp: 24,
        compression: 0,
        pixelData,
      });

      const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
      expect(decoded.pixels).toEqual([
        [[0x33, 0x22, 0x11]],
        [[0x66, 0x55, 0x44]],
      ]);
    });

    it('treats the high byte of 32-bpp BI_RGB as unused and emits opaque RGB', async () => {
      const pixelData = Buffer.alloc(8);
      pixelData.writeUInt32LE(0x00ca_feba, 0); // high byte 0x00
      pixelData.writeUInt32LE(0x7f11_2233, 4); // non-zero unused high byte 0x7f

      const bmp = buildBmp({
        width: 2,
        rawHeight: -1,
        bpp: 32,
        compression: 0,
        clrUsed: 2,
        palette: [
          [1, 2, 3],
          [4, 5, 6],
        ],
        pixelData,
      });

      const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
      expect(decoded.colorType).toBe(2);
      expect(decoded.pixels).toEqual([
        [
          [0xca, 0xfe, 0xba],
          [0x11, 0x22, 0x33],
        ],
      ]);
    });
  });

  describe('V2/V3/V4/V5 DIB headers, alpha semantics, and unsigned high-bit masks', () => {
    it('decodes 52-byte BITMAPV2INFOHEADER BI_BITFIELDS as opaque RGB', async () => {
      const pixelData = Buffer.alloc(4);
      pixelData.writeUInt32LE(0x00332211, 0); // R in low byte, B in byte 2

      const bmp = buildBmp({
        dibHeaderSize: 52,
        width: 1,
        rawHeight: 1,
        bpp: 32,
        compression: 3,
        masks: [0x000000ff, 0x0000ff00, 0x00ff0000],
        pixelData,
      });

      const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
      expect(decoded.colorType).toBe(2);
      expect(decoded.pixels).toEqual([[[0x11, 0x22, 0x33]]]);
    });

    it('decodes 56-byte BITMAPV3INFOHEADER BI_BITFIELDS with zero alpha mask as opaque RGB', async () => {
      const pixelData = Buffer.alloc(4);
      pixelData.writeUInt32LE(0xff102030, 0);

      const bmp = buildBmp({
        dibHeaderSize: 56,
        width: 1,
        rawHeight: 1,
        bpp: 32,
        compression: 3,
        masks: [0x00ff0000, 0x0000ff00, 0x000000ff, 0x00000000],
        pixelData,
      });

      const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
      expect(decoded.colorType).toBe(2);
      expect(decoded.pixels).toEqual([[[0x10, 0x20, 0x30]]]);
    });

    it('preserves translucent alpha in 108-byte BITMAPV4HEADER and 124-byte BITMAPV5HEADER', async () => {
      for (const dibHeaderSize of [108, 124]) {
        const pixelData = Buffer.alloc(12);
        pixelData.writeUInt32LE(0x00112233, 0); // alpha = 0
        pixelData.writeUInt32LE(0x80445566, 4); // alpha = 128
        pixelData.writeUInt32LE(0xff778899, 8); // alpha = 255

        const bmp = buildBmp({
          dibHeaderSize,
          width: 3,
          rawHeight: -1,
          bpp: 32,
          compression: 3,
          masks: [0x00ff0000, 0x0000ff00, 0x000000ff, 0xff000000],
          gapBytes: 16,
          pixelData,
        });

        const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
        expect(decoded.colorType).toBe(6);
        expect(decoded.pixels).toEqual([
          [
            [0x11, 0x22, 0x33, 0x00],
            [0x44, 0x55, 0x66, 0x80],
            [0x77, 0x88, 0x99, 0xff],
          ],
        ]);
      }
    });

    it('preserves 100% transparent all-zero explicit alpha without promoting to opaque', async () => {
      const pixelData = Buffer.alloc(8);
      pixelData.writeUInt32LE(0x00abcdef, 0);
      pixelData.writeUInt32LE(0x00123456, 4);

      const bmp = buildBmp({
        dibHeaderSize: 108,
        width: 2,
        rawHeight: 1,
        bpp: 32,
        compression: 3,
        masks: [0x00ff0000, 0x0000ff00, 0x000000ff, 0xff000000],
        pixelData,
      });

      const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
      expect(decoded.colorType).toBe(6);
      expect(decoded.pixels).toEqual([
        [
          [0xab, 0xcd, 0xef, 0],
          [0x12, 0x34, 0x56, 0],
        ],
      ]);
    });

    it('decodes high-bit R10G10B10A2 masks accurately using unsigned 32-bit shifts', async () => {
      // R: bits 20..29 (0x3ff00000), G: bits 10..19 (0x000ffc00), B: bits 0..9 (0x000003ff), A: bits 30..31 (0xc0000000)
      const encodeR10G10B10A2 = (
        r10: number,
        g10: number,
        b10: number,
        a2: number,
      ) =>
        ((a2 & 0x3) * 0x40000000 +
          ((r10 & 0x3ff) << 20) +
          ((g10 & 0x3ff) << 10) +
          (b10 & 0x3ff)) >>>
        0;

      const pixelData = Buffer.alloc(16);
      pixelData.writeUInt32LE(encodeR10G10B10A2(1023, 0, 512, 3), 0);
      pixelData.writeUInt32LE(encodeR10G10B10A2(0, 1023, 0, 2), 4);
      pixelData.writeUInt32LE(encodeR10G10B10A2(512, 512, 1023, 1), 8);
      pixelData.writeUInt32LE(encodeR10G10B10A2(0, 0, 0, 0), 12);

      const bmp = buildBmp({
        dibHeaderSize: 124,
        width: 4,
        rawHeight: -1,
        bpp: 32,
        compression: 3,
        masks: [0x3ff00000, 0x000ffc00, 0x000003ff, 0xc0000000],
        pixelData,
      });

      const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
      expect(decoded.colorType).toBe(6);
      expect(decoded.pixels).toEqual([
        [
          [255, 0, 128, 255],
          [0, 255, 0, 170],
          [128, 128, 255, 85],
          [0, 0, 0, 0],
        ],
      ]);
    });
  });

  describe('16-bpp RGB555, RGB565, and RGBA4444 formats', () => {
    it('decodes 16-bpp BI_RGB (RGB555) with odd-width row stride padding', async () => {
      // width = 3 -> rowBytes = 6, rowStride = 8 (2 bytes padding)
      const encode555 = (r5: number, g5: number, b5: number) =>
        ((r5 & 0x1f) << 10) | ((g5 & 0x1f) << 5) | (b5 & 0x1f);

      const pixelData = Buffer.alloc(8);
      pixelData.writeUInt16LE(encode555(31, 0, 0), 0); // pure red
      pixelData.writeUInt16LE(encode555(0, 31, 0), 2); // pure green
      pixelData.writeUInt16LE(encode555(16, 0, 31), 4); // r=132, g=0, b=255
      pixelData.writeUInt16LE(0xffff, 6); // padding

      const bmp = buildBmp({
        width: 3,
        rawHeight: 1,
        bpp: 16,
        compression: 0,
        pixelData,
      });

      const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
      expect(decoded.colorType).toBe(2);
      expect(decoded.pixels).toEqual([
        [
          [255, 0, 0],
          [0, 255, 0],
          [132, 0, 255],
        ],
      ]);
    });

    it('decodes 16-bpp BI_BITFIELDS (RGB565)', async () => {
      const encode565 = (r5: number, g6: number, b5: number) =>
        ((r5 & 0x1f) << 11) | ((g6 & 0x3f) << 5) | (b5 & 0x1f);

      const pixelData = Buffer.alloc(4);
      pixelData.writeUInt16LE(encode565(31, 63, 0), 0); // yellow [255, 255, 0]
      pixelData.writeUInt16LE(encode565(0, 32, 31), 2); // [0, 130, 255]

      const bmp = buildBmp({
        dibHeaderSize: 40,
        width: 2,
        rawHeight: 1,
        bpp: 16,
        compression: 3,
        masks: [0xf800, 0x07e0, 0x001f],
        pixelData,
      });

      const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
      expect(decoded.colorType).toBe(2);
      expect(decoded.pixels).toEqual([
        [
          [255, 255, 0],
          [0, 130, 255],
        ],
      ]);
    });

    it('decodes 40-byte 16-bpp BI_ALPHABITFIELDS (compression = 6, RGBA4444)', async () => {
      const pixelData = Buffer.alloc(4);
      pixelData.writeUInt16LE(0xf840, 0); // R=15(255), G=8(136), B=4(68), A=0(0)
      pixelData.writeUInt16LE(0x123f, 2); // R=1(17), G=2(34), B=3(51), A=15(255)

      const bmp = buildBmp({
        dibHeaderSize: 40,
        width: 2,
        rawHeight: 1,
        bpp: 16,
        compression: 6,
        masks: [0xf000, 0x0f00, 0x00f0, 0x000f],
        pixelData,
      });

      const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
      expect(decoded.colorType).toBe(6);
      expect(decoded.pixels).toEqual([
        [
          [255, 136, 68, 0],
          [17, 34, 51, 255],
        ],
      ]);
    });
  });

  describe('Indexed palette BMP formats (8-bpp, 4-bpp, 1-bpp)', () => {
    it('decodes 8-bpp indexed BMP with default 256-entry palette (clrUsed = 0) and subset clrUsed', async () => {
      const fullPalette: Array<[number, number, number]> = Array.from(
        { length: 256 },
        (_, idx) => [idx, (255 - idx) & 0xff, (idx * 3) & 0xff],
      );
      const fullBmp = buildBmp({
        width: 3,
        rawHeight: 1,
        bpp: 8,
        clrUsed: 0,
        palette: fullPalette,
        pixelData: Buffer.from([0, 128, 255, 0]),
      });

      const fullDecoded = decodeAndValidatePng(await convertBmpToPng(fullBmp));
      expect(fullDecoded.colorType).toBe(2);
      expect(fullDecoded.pixels).toEqual([
        [
          [0, 255, 0],
          [128, 127, 128],
          [255, 0, 253],
        ],
      ]);

      const subsetBmp = buildBmp({
        width: 2,
        rawHeight: 1,
        bpp: 8,
        clrUsed: 3,
        palette: [
          [10, 20, 30],
          [40, 50, 60],
          [70, 80, 90],
        ],
        pixelData: Buffer.from([2, 0, 0, 0]),
      });

      const subsetDecoded = decodeAndValidatePng(
        await convertBmpToPng(subsetBmp),
      );
      expect(subsetDecoded.pixels).toEqual([
        [
          [70, 80, 90],
          [10, 20, 30],
        ],
      ]);
    });

    it('decodes 4-bpp indexed BMP (high nibble first) with odd pixel width', async () => {
      // width = 5 -> 3 bytes per row, padded to 4 bytes
      const palette: Array<[number, number, number]> = [
        [0, 0, 0],
        [255, 0, 0],
        [0, 255, 0],
        [0, 0, 255],
        [255, 255, 0],
      ];
      // Indices: [4, 1, 2, 3, 0] -> bytes: 0x41, 0x23, 0x0f (low nibble 0xf unused), 0x00 pad
      const bmp = buildBmp({
        width: 5,
        rawHeight: 1,
        bpp: 4,
        clrUsed: 5,
        palette,
        pixelData: Buffer.from([0x41, 0x23, 0x0f, 0x00]),
      });

      const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
      expect(decoded.pixels).toEqual([
        [
          [255, 255, 0],
          [255, 0, 0],
          [0, 255, 0],
          [0, 0, 255],
          [0, 0, 0],
        ],
      ]);
    });

    it('decodes 1-bpp indexed BMP (MSB first) across byte boundaries', async () => {
      // width = 10 -> 2 bytes per row, padded to 4 bytes
      // Bits: 1,0,1,1,0,0,1,0 (0xb2), then 0,1 (+ trailing 111111 ignored -> 0x7f)
      const bmp = buildBmp({
        width: 10,
        rawHeight: 1,
        bpp: 1,
        clrUsed: 0,
        palette: [
          [12, 34, 56],
          [210, 220, 230],
        ],
        pixelData: Buffer.from([0xb2, 0x7f, 0x00, 0x00]),
      });

      const decoded = decodeAndValidatePng(await convertBmpToPng(bmp));
      const c0 = [12, 34, 56];
      const c1 = [210, 220, 230];
      expect(decoded.pixels).toEqual([
        [c1, c0, c1, c1, c0, c0, c1, c0, c0, c1],
      ]);
    });

    it('rejects out-of-range palette indices for 8-bpp, 4-bpp, and 1-bpp subset palettes', async () => {
      const bad8 = buildBmp({
        width: 1,
        rawHeight: 1,
        bpp: 8,
        clrUsed: 2,
        palette: [
          [0, 0, 0],
          [255, 255, 255],
        ],
        pixelData: Buffer.from([2, 0, 0, 0]),
      });
      await expect(convertBmpToPng(bad8)).rejects.toThrow(
        /palette index 2 out of range/i,
      );

      const bad4 = buildBmp({
        width: 2,
        rawHeight: 1,
        bpp: 4,
        clrUsed: 3,
        palette: [
          [0, 0, 0],
          [1, 1, 1],
          [2, 2, 2],
        ],
        pixelData: Buffer.from([0x13, 0x00, 0x00, 0x00]),
      });
      await expect(convertBmpToPng(bad4)).rejects.toThrow(
        /palette index 3 out of range/i,
      );

      const bad1 = buildBmp({
        width: 1,
        rawHeight: 1,
        bpp: 1,
        clrUsed: 1,
        palette: [[0, 0, 0]],
        pixelData: Buffer.from([0x80, 0x00, 0x00, 0x00]),
      });
      await expect(convertBmpToPng(bad1)).rejects.toThrow(
        /palette index 1 out of range/i,
      );
    });
  });

  describe('Adversarial header, mask, layout, and DoS boundary rejections', () => {
    it('rejects buffers smaller than 54 bytes or larger than MAX_BMP_INPUT_BYTES', async () => {
      await expect(convertBmpToPng(Buffer.alloc(0))).rejects.toThrow(
        /buffer too small/i,
      );
      await expect(convertBmpToPng(Buffer.alloc(53))).rejects.toThrow(
        /buffer too small/i,
      );

      const oversized = Buffer.allocUnsafe(MAX_BMP_INPUT_BYTES + 1);
      await expect(convertBmpToPng(oversized)).rejects.toThrow(
        /exceeds maximum allowed/i,
      );
    });

    it('rejects missing BM signature', async () => {
      const bmp = buildBmp({
        width: 1,
        rawHeight: 1,
        bpp: 24,
        pixelData: Buffer.alloc(4),
      });
      bmp[0] = 0x50; // 'P'
      bmp[1] = 0x4e; // 'N'

      await expect(convertBmpToPng(bmp)).rejects.toThrow(
        /missing BM signature/i,
      );
    });

    it('rejects disallowed or truncated DIB header sizes', async () => {
      for (const badDibSize of [12, 44, 64, 999]) {
        const buf = Buffer.alloc(60);
        buf[0] = 0x42;
        buf[1] = 0x4d;
        buf.writeUInt32LE(60, 10);
        buf.writeUInt32LE(badDibSize, 14);
        await expect(convertBmpToPng(buf)).rejects.toThrow(
          /Unsupported BMP DIB header size/i,
        );
      }

      const truncatedV4 = Buffer.alloc(60);
      truncatedV4[0] = 0x42;
      truncatedV4[1] = 0x4d;
      truncatedV4.writeUInt32LE(60, 10);
      truncatedV4.writeUInt32LE(108, 14);
      await expect(convertBmpToPng(truncatedV4)).rejects.toThrow(
        /truncated DIB header/i,
      );
    });

    it('rejects ambiguous 52-byte BITMAPV2INFOHEADER with BI_ALPHABITFIELDS (compression = 6)', async () => {
      const bmp = buildBmp({
        dibHeaderSize: 52,
        width: 1,
        rawHeight: 1,
        bpp: 32,
        compression: 6,
        masks: [0x00ff0000, 0x0000ff00, 0x000000ff],
        pixelData: Buffer.alloc(4),
      });

      await expect(convertBmpToPng(bmp)).rejects.toThrow(/ambiguous/i);
    });

    it('rejects invalid dimensions, INT32_MIN height, and DoS dimension/pixel caps', async () => {
      const zeroWidth = buildBmp({
        width: 0,
        rawHeight: 1,
        bpp: 24,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(zeroWidth)).rejects.toThrow(
        /Invalid BMP width/i,
      );

      const negWidth = buildBmp({
        width: -4,
        rawHeight: 1,
        bpp: 24,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(negWidth)).rejects.toThrow(
        /Invalid BMP width/i,
      );

      const zeroHeight = buildBmp({
        width: 1,
        rawHeight: 0,
        bpp: 24,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(zeroHeight)).rejects.toThrow(
        /Invalid BMP height/i,
      );

      const int32MinHeight = buildBmp({
        width: 1,
        rawHeight: -2147483648,
        bpp: 24,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(int32MinHeight)).rejects.toThrow(
        /Invalid BMP height/i,
      );

      const tooWide = buildBmp({
        width: MAX_BMP_DIMENSION + 1,
        rawHeight: 1,
        bpp: 24,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(tooWide)).rejects.toThrow(
        /dimensions .* exceed maximum allowed/i,
      );

      const tooTall = buildBmp({
        width: 1,
        rawHeight: -(MAX_BMP_DIMENSION + 1),
        bpp: 24,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(tooTall)).rejects.toThrow(
        /dimensions .* exceed maximum allowed/i,
      );

      // Both dimensions <= 16384, but 4097 * 4096 = 16,781,312 > MAX_BMP_PIXELS (16,777,216)
      expect(4097 * 4096).toBeGreaterThan(MAX_BMP_PIXELS);
      const tooManyPixels = buildBmp({
        width: 4097,
        rawHeight: 4096,
        bpp: 1,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(tooManyPixels)).rejects.toThrow(
        /pixel count .* exceeds maximum allowed/i,
      );
    });

    it('rejects invalid color planes, unsupported bpp, and invalid compression combinations', async () => {
      const badPlanes = buildBmp({
        width: 1,
        rawHeight: 1,
        planes: 2,
        bpp: 24,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(badPlanes)).rejects.toThrow(
        /Invalid BMP color planes/i,
      );

      const badBpp = buildBmp({
        width: 1,
        rawHeight: 1,
        bpp: 15,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(badBpp)).rejects.toThrow(
        /Unsupported BMP bits per pixel/i,
      );

      const rleCompression = buildBmp({
        width: 1,
        rawHeight: 1,
        bpp: 8,
        compression: 1, // BI_RLE8
        clrUsed: 1,
        palette: [[0, 0, 0]],
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(rleCompression)).rejects.toThrow(
        /Unsupported BMP compression method/i,
      );

      const bitfieldsOn24Bpp = buildBmp({
        width: 1,
        rawHeight: 1,
        bpp: 24,
        compression: 3,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(bitfieldsOn24Bpp)).rejects.toThrow(
        /only valid for 16 or 32 bpp/i,
      );
    });

    it('rejects zero, non-contiguous, overlapping, or out-of-width bitfield masks', async () => {
      const zeroRedMask = buildBmp({
        dibHeaderSize: 40,
        width: 1,
        rawHeight: 1,
        bpp: 32,
        compression: 3,
        masks: [0, 0x0000ff00, 0x000000ff],
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(zeroRedMask)).rejects.toThrow(
        /must be non-zero/i,
      );

      const zeroAlphaOnAlphaBitfields = buildBmp({
        dibHeaderSize: 40,
        width: 1,
        rawHeight: 1,
        bpp: 32,
        compression: 6,
        masks: [0x00ff0000, 0x0000ff00, 0x000000ff, 0],
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(zeroAlphaOnAlphaBitfields)).rejects.toThrow(
        /requires a non-zero alpha mask/i,
      );

      const nonContiguous = buildBmp({
        dibHeaderSize: 40,
        width: 1,
        rawHeight: 1,
        bpp: 32,
        compression: 3,
        masks: [0x00a50000, 0x0000ff00, 0x000000ff],
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(nonContiguous)).rejects.toThrow(
        /must be contiguous/i,
      );

      const wrapAroundNonContiguous = buildBmp({
        dibHeaderSize: 40,
        width: 1,
        rawHeight: 1,
        bpp: 32,
        compression: 3,
        masks: [0x80000001, 0x0000ff00, 0x00ff0000],
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(wrapAroundNonContiguous)).rejects.toThrow(
        /must be contiguous/i,
      );

      const overlappingRgb = buildBmp({
        dibHeaderSize: 40,
        width: 1,
        rawHeight: 1,
        bpp: 32,
        compression: 3,
        masks: [0x00ff0000, 0x000fff00, 0x000000ff],
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(overlappingRgb)).rejects.toThrow(
        /overlapping channel bitfield masks/i,
      );

      const overlappingAlpha = buildBmp({
        dibHeaderSize: 108,
        width: 1,
        rawHeight: 1,
        bpp: 32,
        compression: 3,
        masks: [0x00ff0000, 0x0000ff00, 0x000000ff, 0xff800000],
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(overlappingAlpha)).rejects.toThrow(
        /overlapping channel bitfield masks/i,
      );

      const outOfWidth16BppMask = buildBmp({
        dibHeaderSize: 40,
        width: 1,
        rawHeight: 1,
        bpp: 16,
        compression: 3,
        masks: [0x00ff0000, 0x07e0, 0x001f],
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(outOfWidth16BppMask)).rejects.toThrow(
        /exceeds 16-bpp pixel width/i,
      );
    });

    it('rejects invalid clrUsed, overlapping pixelDataOffset, and truncated pixel data', async () => {
      const excessiveIndexedClrUsed = buildBmp({
        width: 1,
        rawHeight: 1,
        bpp: 4,
        clrUsed: 17,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(excessiveIndexedClrUsed)).rejects.toThrow(
        /clrUsed .* exceeds maximum palette size/i,
      );

      const excessiveDirectClrUsed = buildBmp({
        width: 1,
        rawHeight: 1,
        bpp: 24,
        clrUsed: 65537,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(excessiveDirectClrUsed)).rejects.toThrow(
        /clrUsed .* exceeds allowed maximum/i,
      );

      // 8-bpp with 4 palette entries ends at 14 + 40 + 16 = 70; override pixelDataOffset to 66
      const overlappingOffset = buildBmp({
        width: 1,
        rawHeight: 1,
        bpp: 8,
        clrUsed: 4,
        palette: [
          [0, 0, 0],
          [1, 1, 1],
          [2, 2, 2],
          [3, 3, 3],
        ],
        pixelDataOffsetOverride: 66,
        pixelData: Buffer.alloc(4),
      });
      await expect(convertBmpToPng(overlappingOffset)).rejects.toThrow(
        /pixelDataOffset .* overlaps header\/palette end/i,
      );

      // 2x2 24-bpp: rowBytes = 6, rowStride = 8 -> requiredPixelBytes = 1 * 8 + 6 = 14; supply 13 bytes
      const missingOnePixelByte = buildBmp({
        width: 2,
        rawHeight: 2,
        bpp: 24,
        pixelData: Buffer.alloc(13),
      });
      await expect(convertBmpToPng(missingOnePixelByte)).rejects.toThrow(
        /truncated pixel data/i,
      );

      // Declared bfSize ends 1 byte before final pixel even though trailing buffer bytes exist
      const validBmp = buildBmp({
        width: 2,
        rawHeight: 2,
        bpp: 24,
        pixelData: Buffer.alloc(16, 0x7f),
      });
      const shortDeclaredExtentWithTrailingBytes = Buffer.concat([
        validBmp,
        Buffer.alloc(32, 0xff),
      ]);
      // pixelDataOffset = 54, requiredPixelBytes = 14 -> minimum valid extent is 68; set bfSize = 67
      shortDeclaredExtentWithTrailingBytes.writeUInt32LE(67, 2);
      await expect(
        convertBmpToPng(shortDeclaredExtentWithTrailingBytes),
      ).rejects.toThrow(/truncated pixel data/i);

      // Streamed BMP with bfSize = 0 still decodes against buffer length
      const zeroBfSizeBmp = Buffer.from(validBmp);
      zeroBfSizeBmp.writeUInt32LE(0, 2);
      const zeroBfSizeDecoded = decodeAndValidatePng(
        await convertBmpToPng(zeroBfSizeBmp),
      );
      expect(zeroBfSizeDecoded.width).toBe(2);
      expect(zeroBfSizeDecoded.height).toBe(2);
    });
  });
});
