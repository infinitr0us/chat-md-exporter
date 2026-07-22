"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const OUTPUT_DIR = path.join(__dirname, "..", "icons");
const SIZES = [16, 32, 48, 128];

const BG = [99, 102, 241, 255]; // indigo-500
const FG = [255, 255, 255, 255];

function crc32(buf) {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = table[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  const crcInput = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function paintM(size) {
  const pad = Math.max(2, Math.round(size * 0.18));
  const inner = size - pad * 2;
  const stroke = Math.max(1, Math.round(inner * 0.18));
  const half = inner / 2;
  const vDepth = inner * 0.55;

  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const off = (y * size + x) * 4;
      let color = BG;
      const lx = x - pad;
      const ly = y - pad;
      const insideInner = lx >= 0 && lx < inner && ly >= 0 && ly < inner;
      if (insideInner) {
        const onLeftLeg = lx >= 0 && lx < stroke;
        const onRightLeg = lx >= inner - stroke && lx < inner;
        let onV = false;
        if (lx >= 0 && lx < inner) {
          const t = Math.abs(lx - half) / Math.max(1, half - stroke / 2);
          if (t <= 1) {
            const lineY = (1 - t) * vDepth;
            if (Math.abs(ly - lineY) <= stroke * 0.6) {
              onV = true;
            }
          }
        }
        if (onLeftLeg || onRightLeg || onV) {
          color = FG;
        }
      }
      pixels[off] = color[0];
      pixels[off + 1] = color[1];
      pixels[off + 2] = color[2];
      pixels[off + 3] = color[3];
    }
  }
  return pixels;
}

function encodePng(size) {
  const pixels = paintM(size);
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (stride + 1)] = 0; // filter: None
    pixels.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

if (!fs.existsSync(OUTPUT_DIR)) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
}

for (const size of SIZES) {
  const png = encodePng(size);
  const outPath = path.join(OUTPUT_DIR, `icon-${size}.png`);
  fs.writeFileSync(outPath, png);
  console.log(`Wrote ${outPath} (${png.length} bytes)`);
}
