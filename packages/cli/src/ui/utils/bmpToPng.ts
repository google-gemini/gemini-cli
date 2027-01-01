/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { deflateSync } from 'node:zlib';

/** Precomputed CRC-32 lookup table for PNG chunk checksums */
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  crcTable[n] = c;
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);

  const crcBuf = Buffer.alloc(4);
  const toCrc = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(toCrc), 0);

  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/**
 * Converts an uncompressed 24-bit or 32-bit BMP buffer into a PNG buffer.
 *
 * Windows clipboard data (and tools like wl-paste bridging from Windows in WSLg)
 * frequently expose image/bmp rather than image/png. The model APIs do not
 * accept BMP format, so this converts the stream to PNG without requiring
 * external imaging dependencies.
 */
export function convertBmpToPng(bmp: Buffer): Buffer {
  if (bmp.length < 54 || bmp.toString('ascii', 0, 2) !== 'BM') {
    throw new Error('Not a BMP file: missing BM signature or header too short');
  }

  const pixelDataOffset = bmp.readUInt32LE(10);
  const dibHeaderSize = bmp.readUInt32LE(14);
  if (dibHeaderSize < 40) {
    throw new Error(`Unsupported BMP header size: ${dibHeaderSize}`);
  }
  if (pixelDataOffset < 14 + dibHeaderSize) {
    throw new Error(
      `Invalid pixel data offset: ${pixelDataOffset} (must be at least ${14 + dibHeaderSize})`,
    );
  }

  const rawWidth = bmp.readInt32LE(18);
  const rawHeight = bmp.readInt32LE(22);
  const planes = bmp.readUInt16LE(26);
  const bitCount = bmp.readUInt16LE(28);
  const compression = bmp.readUInt32LE(30);

  if (planes !== 1) {
    throw new Error(`Unsupported BMP planes count: ${planes}`);
  }
  if (bitCount !== 24 && bitCount !== 32) {
    throw new Error(
      `Unsupported BMP bit count: ${bitCount} (expected 24 or 32)`,
    );
  }
  // 0 = BI_RGB (uncompressed), 3 = BI_BITFIELDS
  if (compression !== 0 && compression !== 3) {
    throw new Error(`Unsupported BMP compression: ${compression}`);
  }

  const width = Math.abs(rawWidth);
  const height = Math.abs(rawHeight);
  const topDown = rawHeight < 0;

  if (width === 0 || height === 0) {
    throw new Error(`Invalid BMP dimensions: ${width}x${height}`);
  }
  if (width > 16384 || height > 16384) {
    throw new Error(
      `BMP dimensions exceed maximum limit (16384x16384): ${width}x${height}`,
    );
  }

  const bytesPerPixel = bitCount / 8;
  const rowStride = Math.floor((bitCount * width + 31) / 32) * 4;

  // Verify pixel buffer boundary
  if (pixelDataOffset + rowStride * height > bmp.length) {
    throw new Error('BMP buffer truncated: pixel data extends past file end');
  }

  // Windows clipboard BMPs with 32-bit depth often leave alpha bytes as 0x00.
  // Detect if all alpha values are 0 so we can treat them as fully opaque.
  let hasNonZeroAlpha = false;
  if (bitCount === 32) {
    for (let y = 0; y < height && !hasNonZeroAlpha; y++) {
      const rowOffset = pixelDataOffset + y * rowStride;
      for (let x = 0; x < width; x++) {
        if (bmp[rowOffset + x * 4 + 3] !== 0) {
          hasNonZeroAlpha = true;
          break;
        }
      }
    }
  }

  // PNG scanline structure: 1 filter byte (0 = None) followed by width * 4 RGBA bytes
  const scanlineLength = 1 + width * 4;
  const rawPngData = Buffer.alloc(scanlineLength * height);

  for (let y = 0; y < height; y++) {
    // BMP storage: standard is bottom-up (row 0 in file is bottom of image).
    // PNG storage: always top-down (row 0 is top of image).
    const bmpRow = topDown ? y : height - 1 - y;
    const bmpRowOffset = pixelDataOffset + bmpRow * rowStride;
    const pngRowOffset = y * scanlineLength;

    rawPngData[pngRowOffset] = 0; // Filter type 0 (None)

    for (let x = 0; x < width; x++) {
      const srcPx = bmpRowOffset + x * bytesPerPixel;
      const dstPx = pngRowOffset + 1 + x * 4;

      const b = bmp[srcPx];
      const g = bmp[srcPx + 1];
      const r = bmp[srcPx + 2];
      let a = 255;

      if (bitCount === 32) {
        a = hasNonZeroAlpha ? bmp[srcPx + 3] : 255;
      }

      rawPngData[dstPx] = r;
      rawPngData[dstPx + 1] = g;
      rawPngData[dstPx + 2] = b;
      rawPngData[dstPx + 3] = a;
    }
  }

  // Build PNG chunks
  const pngSignature = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ]);

  // IHDR: 13 bytes (width:4, height:4, bitDepth:1, colorType:1, compression:1, filter:1, interlace:1)
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8; // 8 bits per channel
  ihdrData[9] = 6; // Color type 6 = RGBA
  ihdrData[10] = 0; // Compression method (0 = Deflate)
  ihdrData[11] = 0; // Filter method (0 = Standard)
  ihdrData[12] = 0; // Interlace method (0 = None)

  const ihdrChunk = createChunk('IHDR', ihdrData);
  const idatChunk = createChunk('IDAT', deflateSync(rawPngData));
  const iendChunk = createChunk('IEND', Buffer.alloc(0));

  return Buffer.concat([pngSignature, ihdrChunk, idatChunk, iendChunk]);
}
