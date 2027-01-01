/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { promisify } from 'node:util';
import { deflate } from 'node:zlib';

export const MAX_BMP_BYTES = 64 * 1024 * 1024;
const MAX_PIXELS = 16 * 1024 * 1024;
export const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const deflateAsync = promisify(deflate);

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value;
});

function pngChunk(type: string, data: Buffer): Buffer {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'ascii');
  data.copy(chunk, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < chunk.length - 4; i++) {
    crc = crcTable[(crc ^ chunk[i]) & 0xff] ^ (crc >>> 8);
  }
  chunk.writeUInt32BE((crc ^ 0xffffffff) >>> 0, chunk.length - 4);
  return chunk;
}

function channel(mask: number) {
  const shift = 31 - Math.clz32(mask & -mask);
  const max = mask >>> shift;
  if (mask === 0 || (max & (max + 1)) !== 0) {
    throw new Error('Invalid BMP channel mask');
  }
  return (pixel: number) =>
    Math.round(((((pixel & mask) >>> 0) >>> shift) * 255) / max);
}

/** Converts the 24-bit and 32-bit BMP formats used by Windows clipboard bridges. */
export async function convertBmpToPng(bmp: Buffer): Promise<Buffer> {
  if (
    bmp.length < 54 ||
    bmp.length > MAX_BMP_BYTES ||
    bmp.toString('ascii', 0, 2) !== 'BM'
  ) {
    throw new Error('Invalid BMP file');
  }

  const fileSize = bmp.readUInt32LE(2) || bmp.length;
  const offset = bmp.readUInt32LE(10);
  const headerSize = bmp.readUInt32LE(14);
  const width = bmp.readInt32LE(18);
  const signedHeight = bmp.readInt32LE(22);
  const height = Math.abs(signedHeight);
  const depth = bmp.readUInt16LE(28);
  const compression = bmp.readUInt32LE(30);
  const bitfields = compression === 3 || compression === 6;
  const maskBytes =
    headerSize === 40 && bitfields ? (compression === 6 ? 16 : 12) : 0;
  const headerEnd = 14 + headerSize + maskBytes;

  if (
    ![40, 52, 56, 108, 124].includes(headerSize) ||
    fileSize > bmp.length ||
    offset < headerEnd ||
    offset > fileSize ||
    width <= 0 ||
    height === 0 ||
    width > 16384 ||
    height > 16384 ||
    width * height > MAX_PIXELS ||
    bmp.readUInt16LE(26) !== 1 ||
    (depth !== 24 && depth !== 32) ||
    (compression !== 0 && !(bitfields && depth === 32)) ||
    (compression === 6 && headerSize === 52)
  ) {
    throw new Error('Unsupported or malformed BMP header');
  }

  const stride = Math.ceil((width * depth) / 32) * 4;
  if (stride * height > fileSize - offset) {
    throw new Error('Truncated BMP pixel data');
  }

  // BI_RGB's fourth byte is reserved. Only an explicit alpha mask defines transparency.
  const redMask = bitfields ? bmp.readUInt32LE(54) : 0x00ff0000;
  const greenMask = bitfields ? bmp.readUInt32LE(58) : 0x0000ff00;
  const blueMask = bitfields ? bmp.readUInt32LE(62) : 0x000000ff;
  const alphaMask =
    bitfields && (compression === 6 || headerSize >= 56)
      ? bmp.readUInt32LE(66)
      : 0;
  if (
    redMask & greenMask ||
    redMask & blueMask ||
    greenMask & blueMask ||
    alphaMask & (redMask | greenMask | blueMask) ||
    (compression === 6 && alphaMask === 0)
  ) {
    throw new Error('Invalid BMP channel masks');
  }
  const red = channel(redMask);
  const green = channel(greenMask);
  const blue = channel(blueMask);
  const alpha = alphaMask ? channel(alphaMask) : undefined;
  const channels = alpha ? 4 : 3;
  const rowLength = 1 + width * channels;
  const rows = Buffer.alloc(rowLength * height);

  for (let y = 0; y < height; y++) {
    const row = offset + (signedHeight < 0 ? y : height - 1 - y) * stride;
    let dest = y * rowLength + 1; // PNG filter byte is zero (None).
    for (let x = 0; x < width; x++) {
      const src = row + x * (depth / 8);
      if (depth === 24) {
        rows[dest++] = bmp[src + 2];
        rows[dest++] = bmp[src + 1];
        rows[dest++] = bmp[src];
      } else {
        const pixel = bmp.readUInt32LE(src);
        rows[dest++] = red(pixel);
        rows[dest++] = green(pixel);
        rows[dest++] = blue(pixel);
        if (alpha) rows[dest++] = alpha(pixel);
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = alpha ? 6 : 2;
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', await deflateAsync(rows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
