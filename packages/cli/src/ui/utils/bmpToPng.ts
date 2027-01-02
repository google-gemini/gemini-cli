/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { promisify } from 'node:util';
import { deflate, type ZlibOptions } from 'node:zlib';

const deflateAsync = promisify(deflate);

export const MAX_BMP_INPUT_BYTES = 64 * 1024 * 1024;
export const MAX_BMP_DIMENSION = 16384;
export const MAX_BMP_PIXELS = 16_777_216;

const BMP_FILE_HEADER_SIZE = 14;
const MIN_BMP_SIZE = 54;
const INT32_MIN = -2147483648;

const BI_RGB = 0;
const BI_BITFIELDS = 3;
const BI_ALPHABITFIELDS = 6;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const ALLOWED_DIB_HEADER_SIZES = new Set([40, 52, 56, 108, 124]);

interface ChannelMask {
  readonly mask: number;
  readonly shift: number;
  readonly max: number;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let crc = i;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? (0xedb88320 ^ (crc >>> 1)) >>> 0 : crc >>> 1;
    }
    table[i] = crc >>> 0;
  }
  return table;
})();

async function computeCrc32(
  buf: Buffer,
  start: number,
  end: number,
  signal?: AbortSignal,
): Promise<number> {
  let crc = 0xffffffff;
  for (let chunk = start; chunk < end; chunk += 256 * 1024) {
    if (chunk !== start) await yieldToEventLoop(undefined, { signal });
    const chunkEnd = Math.min(chunk + 256 * 1024, end);
    for (let i = chunk; i < chunkEnd; i++) {
      crc = (CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function writePngChunk(
  target: Buffer,
  offset: number,
  type: string,
  data: Buffer,
  signal?: AbortSignal,
): Promise<number> {
  target.writeUInt32BE(data.length, offset);
  target.write(type, offset + 4, 4, 'ascii');
  if (data.length > 0) {
    data.copy(target, offset + 8);
  }
  const crcEnd = offset + 8 + data.length;
  const crc = await computeCrc32(target, offset + 4, crcEnd, signal);
  target.writeUInt32BE(crc, crcEnd);
  return crcEnd + 4;
}

function parseChannelMask(
  rawMask: number,
  pixelMask: number,
  bpp: number,
  channelName: string,
): ChannelMask {
  const mask = rawMask >>> 0;
  if (mask === 0) {
    throw new Error(
      `Invalid BMP: ${channelName} bitfield mask must be non-zero`,
    );
  }
  if ((mask & pixelMask) >>> 0 !== mask) {
    throw new Error(
      `Invalid BMP: ${channelName} bitfield mask (0x${mask.toString(16)}) exceeds ${bpp}-bpp pixel width`,
    );
  }

  const lsb = (mask & -mask) >>> 0;
  const shift = 31 - Math.clz32(lsb);
  const max = mask >>> shift;
  if ((max & (max + 1)) >>> 0 !== 0) {
    throw new Error(
      `Invalid BMP: ${channelName} bitfield mask (0x${mask.toString(16)}) must be contiguous`,
    );
  }

  return { mask, shift, max };
}

function extractChannel(pixel: number, desc: ChannelMask): number {
  const value = ((pixel & desc.mask) >>> 0) >>> desc.shift;
  if (desc.max === 255) {
    return value;
  }
  return Math.floor((value * 255 + Math.floor(desc.max / 2)) / desc.max);
}

/**
 * Decodes a Windows/WSLg `'BM'` BMP image buffer and encodes it into a PNG
 * buffer asynchronously without external dependencies.
 */
export async function convertBmpToPng(
  bmp: Buffer,
  signal?: AbortSignal,
): Promise<Buffer> {
  signal?.throwIfAborted();
  if (bmp.length > MAX_BMP_INPUT_BYTES) {
    throw new Error(
      `BMP input size (${bmp.length} bytes) exceeds maximum allowed (${MAX_BMP_INPUT_BYTES} bytes)`,
    );
  }
  if (bmp.length < MIN_BMP_SIZE) {
    throw new Error(
      `Invalid BMP: buffer too small (${bmp.length} bytes; minimum ${MIN_BMP_SIZE} bytes required)`,
    );
  }
  if (bmp[0] !== 0x42 || bmp[1] !== 0x4d) {
    throw new Error('Invalid BMP: missing BM signature');
  }

  const declaredFileSize = bmp.readUInt32LE(2);
  const logicalFileEnd =
    declaredFileSize > 0 ? Math.min(bmp.length, declaredFileSize) : bmp.length;
  const pixelDataOffset = bmp.readUInt32LE(10);
  const dibHeaderSize = bmp.readUInt32LE(14);
  if (!ALLOWED_DIB_HEADER_SIZES.has(dibHeaderSize)) {
    throw new Error(`Unsupported BMP DIB header size: ${dibHeaderSize}`);
  }
  if (BMP_FILE_HEADER_SIZE + dibHeaderSize > logicalFileEnd) {
    throw new Error('Invalid BMP: truncated DIB header');
  }

  const rawWidth = bmp.readInt32LE(18);
  const rawHeight = bmp.readInt32LE(22);
  if (rawWidth <= 0) {
    throw new Error(`Invalid BMP width: ${rawWidth}`);
  }
  if (rawHeight === 0 || rawHeight === INT32_MIN) {
    throw new Error(`Invalid BMP height: ${rawHeight}`);
  }

  const topDown = rawHeight < 0;
  const width = rawWidth;
  const height = Math.abs(rawHeight);
  if (width > MAX_BMP_DIMENSION || height > MAX_BMP_DIMENSION) {
    throw new Error(
      `BMP dimensions (${width}x${height}) exceed maximum allowed (${MAX_BMP_DIMENSION})`,
    );
  }
  if (height > Math.floor(MAX_BMP_PIXELS / width)) {
    throw new Error(
      `BMP pixel count (${width * height}) exceeds maximum allowed (${MAX_BMP_PIXELS})`,
    );
  }

  const planes = bmp.readUInt16LE(26);
  if (planes !== 1) {
    throw new Error(`Invalid BMP color planes: ${planes}`);
  }

  const bpp = bmp.readUInt16LE(28);
  if (
    bpp !== 1 &&
    bpp !== 4 &&
    bpp !== 8 &&
    bpp !== 16 &&
    bpp !== 24 &&
    bpp !== 32
  ) {
    throw new Error(`Unsupported BMP bits per pixel: ${bpp}`);
  }

  const compression = bmp.readUInt32LE(30);
  if (compression === BI_RGB) {
    // Valid for 1, 4, 8, 16, 24, and 32 bpp.
  } else if (compression === BI_BITFIELDS) {
    if (bpp !== 16 && bpp !== 32) {
      throw new Error(
        `Invalid BMP: BI_BITFIELDS compression is only valid for 16 or 32 bpp (got ${bpp})`,
      );
    }
  } else if (compression === BI_ALPHABITFIELDS) {
    if (bpp !== 16 && bpp !== 32) {
      throw new Error(
        `Invalid BMP: BI_ALPHABITFIELDS compression is only valid for 16 or 32 bpp (got ${bpp})`,
      );
    }
    if (dibHeaderSize === 52) {
      throw new Error(
        'Invalid BMP: BI_ALPHABITFIELDS compression is ambiguous with 52-byte BITMAPV2INFOHEADER',
      );
    }
  } else {
    throw new Error(`Unsupported BMP compression method: ${compression}`);
  }

  let extraMaskBytes = 0;
  if (dibHeaderSize === 40 && compression === BI_BITFIELDS) {
    extraMaskBytes = 12;
  } else if (dibHeaderSize === 40 && compression === BI_ALPHABITFIELDS) {
    extraMaskBytes = 16;
  }

  const headerAndMasksEnd =
    BMP_FILE_HEADER_SIZE + dibHeaderSize + extraMaskBytes;
  if (headerAndMasksEnd > logicalFileEnd) {
    throw new Error('Invalid BMP: truncated bitfield masks');
  }

  let rMask: ChannelMask | null = null;
  let gMask: ChannelMask | null = null;
  let bMask: ChannelMask | null = null;
  let aMask: ChannelMask | null = null;

  if (bpp === 16 || bpp === 32) {
    let rawR = 0;
    let rawG = 0;
    let rawB = 0;
    let rawA = 0;

    if (compression === BI_RGB) {
      if (bpp === 16) {
        rawR = 0x7c00;
        rawG = 0x03e0;
        rawB = 0x001f;
      } else {
        rawR = 0x00ff0000;
        rawG = 0x0000ff00;
        rawB = 0x000000ff;
      }
    } else {
      rawR = bmp.readUInt32LE(54);
      rawG = bmp.readUInt32LE(58);
      rawB = bmp.readUInt32LE(62);
      if (compression === BI_ALPHABITFIELDS) {
        rawA = bmp.readUInt32LE(66);
        if (rawA === 0) {
          throw new Error(
            'Invalid BMP: BI_ALPHABITFIELDS requires a non-zero alpha mask',
          );
        }
      } else if (compression === BI_BITFIELDS && dibHeaderSize >= 56) {
        rawA = bmp.readUInt32LE(66);
      }
    }

    const pixelMask = bpp === 16 ? 0xffff : 0xffffffff;
    rMask = parseChannelMask(rawR, pixelMask, bpp, 'red');
    gMask = parseChannelMask(rawG, pixelMask, bpp, 'green');
    bMask = parseChannelMask(rawB, pixelMask, bpp, 'blue');

    const activeMasks: ChannelMask[] = [rMask, gMask, bMask];
    if (rawA !== 0) {
      aMask = parseChannelMask(rawA, pixelMask, bpp, 'alpha');
      activeMasks.push(aMask);
    }

    for (let i = 0; i < activeMasks.length; i++) {
      for (let j = i + 1; j < activeMasks.length; j++) {
        if ((activeMasks[i].mask & activeMasks[j].mask) >>> 0 !== 0) {
          throw new Error('Invalid BMP: overlapping channel bitfield masks');
        }
      }
    }
  }

  const clrUsed = bmp.readUInt32LE(46);
  let paletteEntries = 0;
  let paletteBytes = 0;
  if (bpp <= 8) {
    const maxColors = 1 << bpp;
    if (clrUsed > maxColors) {
      throw new Error(
        `Invalid BMP: clrUsed (${clrUsed}) exceeds maximum palette size (${maxColors}) for ${bpp}-bpp`,
      );
    }
    paletteEntries = clrUsed === 0 ? maxColors : clrUsed;
    paletteBytes = paletteEntries * 4;
  } else {
    if (clrUsed > 65536) {
      throw new Error(
        `Invalid BMP: clrUsed (${clrUsed}) exceeds allowed maximum (65536)`,
      );
    }
    paletteEntries = 0;
    paletteBytes = clrUsed * 4;
  }

  const paletteEnd = headerAndMasksEnd + paletteBytes;
  if (paletteEnd > pixelDataOffset) {
    throw new Error(
      `Invalid BMP: pixelDataOffset (${pixelDataOffset}) overlaps header/palette end (${paletteEnd})`,
    );
  }
  if (pixelDataOffset > logicalFileEnd) {
    throw new Error(
      `Invalid BMP: pixelDataOffset (${pixelDataOffset}) exceeds file extent (${logicalFileEnd})`,
    );
  }

  const rowBytes = Math.ceil((width * bpp) / 8);
  const rowStride = Math.ceil(rowBytes / 4) * 4;
  const requiredPixelBytes = (height - 1) * rowStride + rowBytes;
  if (logicalFileEnd - pixelDataOffset < requiredPixelBytes) {
    throw new Error(
      `Invalid BMP: truncated pixel data (expected at least ${requiredPixelBytes} bytes, found ${logicalFileEnd - pixelDataOffset})`,
    );
  }

  const hasAlpha = aMask !== null;
  const channels = hasAlpha ? 4 : 3;
  const pngRowBytes = 1 + width * channels;
  const scanlines = Buffer.allocUnsafe(height * pngRowBytes);

  // Bound synchronous pixel work per turn even on very wide images.
  const rowsPerBatch = Math.max(1, Math.floor(65536 / width));
  for (let y = 0; y < height; y++) {
    if (y > 0 && y % rowsPerBatch === 0)
      await yieldToEventLoop(undefined, { signal });
    const srcRow = topDown ? y : height - 1 - y;
    const srcRowOffset = pixelDataOffset + srcRow * rowStride;
    let dstOffset = y * pngRowBytes;
    scanlines[dstOffset++] = 0;

    switch (bpp) {
      case 1: {
        for (let x = 0; x < width; x++) {
          const colorIndex =
            (bmp[srcRowOffset + (x >> 3)] >> (7 - (x & 7))) & 0x01;
          if (colorIndex >= paletteEntries) {
            throw new Error(
              `Invalid BMP: palette index ${colorIndex} out of range (${paletteEntries})`,
            );
          }
          const palOffset = headerAndMasksEnd + colorIndex * 4;
          scanlines[dstOffset++] = bmp[palOffset + 2];
          scanlines[dstOffset++] = bmp[palOffset + 1];
          scanlines[dstOffset++] = bmp[palOffset];
        }
        break;
      }
      case 4: {
        for (let x = 0; x < width; x++) {
          const byte = bmp[srcRowOffset + (x >> 1)];
          const colorIndex = (x & 1) === 0 ? (byte >> 4) & 0x0f : byte & 0x0f;
          if (colorIndex >= paletteEntries) {
            throw new Error(
              `Invalid BMP: palette index ${colorIndex} out of range (${paletteEntries})`,
            );
          }
          const palOffset = headerAndMasksEnd + colorIndex * 4;
          scanlines[dstOffset++] = bmp[palOffset + 2];
          scanlines[dstOffset++] = bmp[palOffset + 1];
          scanlines[dstOffset++] = bmp[palOffset];
        }
        break;
      }
      case 8: {
        for (let x = 0; x < width; x++) {
          const colorIndex = bmp[srcRowOffset + x];
          if (colorIndex >= paletteEntries) {
            throw new Error(
              `Invalid BMP: palette index ${colorIndex} out of range (${paletteEntries})`,
            );
          }
          const palOffset = headerAndMasksEnd + colorIndex * 4;
          scanlines[dstOffset++] = bmp[palOffset + 2];
          scanlines[dstOffset++] = bmp[palOffset + 1];
          scanlines[dstOffset++] = bmp[palOffset];
        }
        break;
      }
      case 24: {
        for (let x = 0; x < width; x++) {
          const pxOffset = srcRowOffset + x * 3;
          scanlines[dstOffset++] = bmp[pxOffset + 2];
          scanlines[dstOffset++] = bmp[pxOffset + 1];
          scanlines[dstOffset++] = bmp[pxOffset];
        }
        break;
      }
      case 16: {
        const red = rMask!;
        const green = gMask!;
        const blue = bMask!;
        for (let x = 0; x < width; x++) {
          const pixel = bmp.readUInt16LE(srcRowOffset + x * 2);
          scanlines[dstOffset++] = extractChannel(pixel, red);
          scanlines[dstOffset++] = extractChannel(pixel, green);
          scanlines[dstOffset++] = extractChannel(pixel, blue);
          if (aMask !== null) {
            scanlines[dstOffset++] = extractChannel(pixel, aMask);
          }
        }
        break;
      }
      case 32: {
        const red = rMask!;
        const green = gMask!;
        const blue = bMask!;
        for (let x = 0; x < width; x++) {
          const pixel = bmp.readUInt32LE(srcRowOffset + x * 4);
          scanlines[dstOffset++] = extractChannel(pixel, red);
          scanlines[dstOffset++] = extractChannel(pixel, green);
          scanlines[dstOffset++] = extractChannel(pixel, blue);
          if (aMask !== null) {
            scanlines[dstOffset++] = extractChannel(pixel, aMask);
          }
        }
        break;
      }
      default: {
        throw new Error(`Unsupported BMP bits per pixel: ${bpp}`);
      }
    }
  }

  // zlib forwards the signal to its underlying Transform stream.
  const options: ZlibOptions & { signal?: AbortSignal } = { signal };
  const idatData = await deflateAsync(scanlines, options);

  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = hasAlpha ? 6 : 2;
  ihdrData[10] = 0;
  ihdrData[11] = 0;
  ihdrData[12] = 0;

  const totalPngBytes =
    PNG_SIGNATURE.length + (12 + ihdrData.length) + (12 + idatData.length) + 12;
  const png = Buffer.allocUnsafe(totalPngBytes);
  PNG_SIGNATURE.copy(png, 0);
  let offset = PNG_SIGNATURE.length;
  offset = await writePngChunk(png, offset, 'IHDR', ihdrData);
  offset = await writePngChunk(png, offset, 'IDAT', idatData, signal);
  await writePngChunk(png, offset, 'IEND', Buffer.alloc(0));

  return png;
}
