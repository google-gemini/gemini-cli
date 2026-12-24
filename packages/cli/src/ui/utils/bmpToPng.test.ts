/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { convertBmpToPng } from './bmpToPng.js';

function bitmap(
  width: number,
  height: number,
  depth: 24 | 32,
  pixels: Buffer,
  masks: number[] = [],
): Buffer {
  const headerSize = masks.length === 4 ? 56 : 40;
  const offset = 14 + headerSize + (masks.length === 3 ? 12 : 0);
  const bmp = Buffer.alloc(offset + pixels.length);
  bmp.write('BM');
  bmp.writeUInt32LE(bmp.length, 2);
  bmp.writeUInt32LE(offset, 10);
  bmp.writeUInt32LE(headerSize, 14);
  bmp.writeInt32LE(width, 18);
  bmp.writeInt32LE(height, 22);
  bmp.writeUInt16LE(1, 26);
  bmp.writeUInt16LE(depth, 28);
  bmp.writeUInt32LE(masks.length ? 3 : 0, 30);
  masks.forEach((mask, index) => bmp.writeUInt32LE(mask, 54 + index * 4));
  pixels.copy(bmp, offset);
  return bmp;
}

function pngPixels(png: Buffer): Buffer {
  expect(png.subarray(0, 8)).toEqual(Buffer.from('89504e470d0a1a0a', 'hex'));
  const chunks: Buffer[] = [];
  for (let offset = 8; offset < png.length; ) {
    const length = png.readUInt32BE(offset);
    // Validate the checksum independently of the encoder's lookup table.
    let crc = 0xffffffff;
    for (const byte of png.subarray(offset + 4, offset + 8 + length)) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) {
        crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
      }
    }
    expect(png.readUInt32BE(offset + 8 + length)).toBe(
      (crc ^ 0xffffffff) >>> 0,
    );
    if (png.toString('ascii', offset + 4, offset + 8) === 'IDAT') {
      chunks.push(png.subarray(offset + 8, offset + 8 + length));
    }
    offset += 12 + length;
  }
  return inflateSync(Buffer.concat(chunks));
}

describe('convertBmpToPng', () => {
  it('converts padded bottom-up BGR rows into top-down RGB scanlines', async () => {
    const bmp = bitmap(1, 2, 24, Buffer.from([255, 0, 0, 0, 0, 0, 255, 0]));
    const png = await convertBmpToPng(bmp);
    expect(png.readUInt32BE(16)).toBe(1);
    expect(png.readUInt32BE(20)).toBe(2);
    expect(png[25]).toBe(2);
    expect(pngPixels(png)).toEqual(Buffer.from([0, 255, 0, 0, 0, 0, 0, 255]));
  });

  it('preserves top-down row order and ignores reserved BI_RGB alpha bytes', async () => {
    const bmp = bitmap(1, -2, 32, Buffer.from([0, 0, 255, 0, 0, 255, 0, 17]));
    expect(pngPixels(await convertBmpToPng(bmp))).toEqual(
      Buffer.from([0, 255, 0, 0, 0, 0, 255, 0]),
    );
  });

  it('interprets explicit channel masks instead of assuming BGRA byte order', async () => {
    const bmp = bitmap(
      1,
      1,
      32,
      Buffer.from([255, 0, 0, 0]),
      [0xff, 0xff00, 0xff0000],
    );
    expect(pngPixels(await convertBmpToPng(bmp))).toEqual(
      Buffer.from([0, 255, 0, 0]),
    );
  });

  it('preserves transparency when the BMP explicitly defines an alpha mask', async () => {
    const bmp = bitmap(
      1,
      1,
      32,
      Buffer.from([1, 2, 3, 128]),
      [0xff0000, 0xff00, 0xff, 0xff000000],
    );
    const png = await convertBmpToPng(bmp);
    expect(png[25]).toBe(6);
    expect(pngPixels(png)).toEqual(Buffer.from([0, 3, 2, 1, 128]));
  });

  it('rejects headers that overlap pixel data, truncated pixels, and oversized dimensions', async () => {
    const bmp = bitmap(1, 1, 24, Buffer.alloc(4));
    const overlapping = Buffer.from(bmp);
    overlapping.writeUInt32LE(14, 10);
    await expect(convertBmpToPng(overlapping)).rejects.toThrow('header');
    await expect(convertBmpToPng(bmp.subarray(0, 57))).rejects.toThrow();
    const oversized = Buffer.from(bmp);
    oversized.writeInt32LE(16000, 18);
    oversized.writeInt32LE(16000, 22);
    await expect(convertBmpToPng(oversized)).rejects.toThrow('header');
  });

  it('rejects overlapping and noncontiguous bitfield masks', async () => {
    const overlapping = bitmap(
      1,
      1,
      32,
      Buffer.alloc(4),
      [0xff, 0xff, 0xff0000],
    );
    await expect(convertBmpToPng(overlapping)).rejects.toThrow('mask');
    const noncontiguous = bitmap(
      1,
      1,
      32,
      Buffer.alloc(4),
      [0x55, 0xff00, 0xff0000],
    );
    await expect(convertBmpToPng(noncontiguous)).rejects.toThrow('mask');
  });
});
