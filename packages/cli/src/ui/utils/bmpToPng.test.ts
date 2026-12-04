/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { inflateSync } from 'node:zlib';
import { convertBmpToPng } from './bmpToPng.js';

/**
 * Builds a minimal 2x2 BMP buffer for testing.
 * `pixels` are in visual order (top-left, top-right, bottom-left, bottom-right).
 */
function buildBmp(
  pixels: number[][],
  bitCount: 24 | 32 = 24,
  topDown = false,
): Buffer {
  const width = 2;
  const height = 2;
  const bytesPerPixel = bitCount / 8;
  const rowSize = Math.floor((bitCount * width + 31) / 32) * 4;
  const pixelDataSize = rowSize * height;
  const fileSize = 54 + pixelDataSize;

  const bmp = Buffer.alloc(fileSize);
  bmp.write('BM', 0, 'ascii');
  bmp.writeUInt32LE(fileSize, 2);
  bmp.writeUInt32LE(54, 10); // pixel data offset
  bmp.writeUInt32LE(40, 14); // BITMAPINFOHEADER size
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(topDown ? -height : height, 22);
  bmp.writeUInt16LE(1, 26); // planes
  bmp.writeUInt16LE(bitCount, 28);
  bmp.writeUInt32LE(0, 30); // BI_RGB (uncompressed)
  bmp.writeUInt32LE(pixelDataSize, 34);

  // In bottom-up BMPs, row 0 in storage is the bottom visual row.
  for (let visualRow = 0; visualRow < height; visualRow++) {
    const storageRow = topDown ? visualRow : height - 1 - visualRow;
    const rowOffset = 54 + storageRow * rowSize;
    for (let x = 0; x < width; x++) {
      const px = pixels[visualRow * width + x];
      const offset = rowOffset + x * bytesPerPixel;
      bmp[offset] = px[2]; // B
      bmp[offset + 1] = px[1]; // G
      bmp[offset + 2] = px[0]; // R
      if (bitCount === 32) {
        bmp[offset + 3] = px[3] ?? 255; // A
      }
    }
  }

  return bmp;
}

/**
 * Extracts raw pixel rows from an uncompressed RGBA PNG.
 */
function decodePngPixels(png: Buffer): {
  width: number;
  height: number;
  rows: Buffer;
} {
  expect(png.subarray(0, 8)).toEqual(
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  );

  let offset = 8;
  let width = 0;
  let height = 0;
  const idatParts: Buffer[] = [];

  while (offset < png.length) {
    const length = png.readUInt32BE(offset);
    const type = png.toString('ascii', offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);

    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
    } else if (type === 'IDAT') {
      idatParts.push(Buffer.from(data));
    }

    offset += 12 + length;
  }

  return {
    width,
    height,
    rows: inflateSync(Buffer.concat(idatParts)),
  };
}

const TEST_PIXELS = [
  [255, 0, 0], // Top-Left: Red
  [0, 255, 0], // Top-Right: Green
  [0, 0, 255], // Bottom-Left: Blue
  [255, 255, 0], // Bottom-Right: Yellow
];

describe('convertBmpToPng', () => {
  it('converts a 24-bit bottom-up BMP to PNG with correct RGBA channels and row order', () => {
    const bmp = buildBmp(TEST_PIXELS, 24, false);
    const png = convertBmpToPng(bmp);
    const { width, height, rows } = decodePngPixels(png);

    expect(width).toBe(2);
    expect(height).toBe(2);

    // Each row in PNG starts with 1 filter byte (0) followed by 2 pixels * 4 RGBA bytes = 9 bytes per row
    const stride = 1 + 2 * 4;
    const getPixel = (x: number, y: number) => {
      const idx = y * stride + 1 + x * 4;
      return [rows[idx], rows[idx + 1], rows[idx + 2], rows[idx + 3]];
    };

    expect(getPixel(0, 0)).toEqual([255, 0, 0, 255]); // Top-left
    expect(getPixel(1, 0)).toEqual([0, 255, 0, 255]); // Top-right
    expect(getPixel(0, 1)).toEqual([0, 0, 255, 255]); // Bottom-left
    expect(getPixel(1, 1)).toEqual([255, 255, 0, 255]); // Bottom-right
  });

  it('handles top-down BMPs (negative height)', () => {
    const bmp = buildBmp(TEST_PIXELS, 24, true);
    const png = convertBmpToPng(bmp);
    const { rows } = decodePngPixels(png);

    const stride = 1 + 2 * 4;
    const getPixel = (x: number, y: number) => {
      const idx = y * stride + 1 + x * 4;
      return [rows[idx], rows[idx + 1], rows[idx + 2], rows[idx + 3]];
    };

    expect(getPixel(0, 0)).toEqual([255, 0, 0, 255]);
    expect(getPixel(1, 1)).toEqual([255, 255, 0, 255]);
  });

  it('treats 32-bit BMP with all-zero alpha as fully opaque (Windows clipboard quirk)', () => {
    const zeroAlphaPixels = TEST_PIXELS.map(([r, g, b]) => [r, g, b, 0]);
    const bmp = buildBmp(zeroAlphaPixels, 32, false);
    const png = convertBmpToPng(bmp);
    const { rows } = decodePngPixels(png);

    const stride = 1 + 2 * 4;
    // Check alpha of first pixel
    expect(rows[4]).toBe(255);
    // Check alpha of last pixel
    expect(rows[stride + 1 + 4 + 3]).toBe(255);
  });

  it('preserves genuine non-zero alpha in 32-bit BMP', () => {
    const alphaPixels = [
      [255, 0, 0, 128],
      [0, 255, 0, 200],
      [0, 0, 255, 50],
      [255, 255, 0, 255],
    ];
    const bmp = buildBmp(alphaPixels, 32, false);
    const png = convertBmpToPng(bmp);
    const { rows } = decodePngPixels(png);

    expect(rows[4]).toBe(128);
  });

  it('rejects input that is not a BMP file', () => {
    expect(() => convertBmpToPng(Buffer.from('not a bmp'))).toThrow(
      'Not a BMP file',
    );
  });

  it('rejects unsupported bit depths', () => {
    const eightBitBmp = buildBmp(TEST_PIXELS, 24);
    eightBitBmp.writeUInt16LE(8, 28); // change bitCount to 8
    expect(() => convertBmpToPng(eightBitBmp)).toThrow(
      'Unsupported BMP bit count: 8',
    );
  });

  it('rejects BMP with dimensions exceeding maximum limit', () => {
    const hugeBmp = buildBmp(TEST_PIXELS, 24);
    hugeBmp.writeInt32LE(20000, 18); // set width > 16384
    expect(() => convertBmpToPng(hugeBmp)).toThrow(
      'BMP dimensions exceed maximum limit (16384x16384)',
    );
  });

  it('rejects BMP with pixel data offset overlapping with headers', () => {
    const invalidOffsetBmp = buildBmp(TEST_PIXELS, 24);
    invalidOffsetBmp.writeUInt32LE(30, 10); // offset 30 is < 14 + 40 = 54
    expect(() => convertBmpToPng(invalidOffsetBmp)).toThrow(
      'Invalid pixel data offset: 30 (must be at least 54)',
    );
  });
});
