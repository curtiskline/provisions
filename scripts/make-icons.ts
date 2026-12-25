// Draws the app icons as PNG files, with no dependencies: a white check mark on the accent colour.
//
//   node scripts/make-icons.ts
//
// Writes public/icons/. The output is committed; run this only to change the mark or colours.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import { BRAND } from "./brand.ts";

type Rgb = [number, number, number];

function hex(color: string): Rgb {
  const n = Number.parseInt(color.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** The check mark as two strokes, in unit coordinates (0 to 1), and its stroke width. */
const CHECK = {
  points: [
    [0.3, 0.52],
    [0.44, 0.66],
    [0.71, 0.36],
  ] as const,
  width: 0.11,
};

function distanceToSegment(
  px: number,
  py: number,
  a: readonly [number, number],
  b: readonly [number, number],
): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const t = Math.max(0, Math.min(1, ((px - a[0]) * dx + (py - a[1]) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (a[0] + t * dx), py - (a[1] + t * dy));
}

/**
 * Raw RGB pixels. The whole square is the background colour (no transparency, no rounded corners:
 * Android and iOS apply their own mask). `scale` shrinks the mark towards the centre; the maskable
 * icon uses a smaller mark so it stays inside the safe zone.
 */
function render(size: number, scale: number): Buffer {
  const background = hex(BRAND.accent);
  const foreground = hex(BRAND.accentContrast);
  const raw = Buffer.alloc(size * (size * 3 + 1));
  const half = (CHECK.width * scale) / 2;
  for (let y = 0; y < size; y++) {
    const row = y * (size * 3 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      // Map the pixel centre into the mark's unit space, scaled about the centre.
      const ux = (x + 0.5) / size;
      const uy = (y + 0.5) / size;
      const mx = 0.5 + (ux - 0.5) / scale;
      const my = 0.5 + (uy - 0.5) / scale;
      let distance = Number.POSITIVE_INFINITY;
      for (let i = 0; i < CHECK.points.length - 1; i++) {
        const a = CHECK.points[i] as readonly [number, number];
        const b = CHECK.points[i + 1] as readonly [number, number];
        distance = Math.min(distance, distanceToSegment(mx, my, a, b));
      }
      // One pixel of anti-aliasing at the edge of the stroke.
      const coverage = Math.max(0, Math.min(1, (half / scale - distance) * size * scale + 0.5));
      for (let c = 0; c < 3; c++) {
        const value = background[c] * (1 - coverage) + foreground[c] * coverage;
        raw[row + 1 + x * 3 + c] = Math.round(value);
      }
    }
  }
  return raw;
}

function chunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0);
  body.copy(out, 4);
  out.writeUInt32BE(crc32(body), body.length + 4);
  return out;
}

export function encodePng(size: number, raw: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 2; // colour type: RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const ICONS = [
  { file: "icon-192.png", size: 192, scale: 1 },
  { file: "icon-512.png", size: 512, scale: 1 },
  // The safe zone of a maskable icon is the central 80% circle: keep the mark well inside it.
  { file: "icon-maskable-512.png", size: 512, scale: 0.78 },
  { file: "apple-touch-icon.png", size: 180, scale: 1 },
];

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = fileURLToPath(new URL("../public/icons", import.meta.url));
  mkdirSync(dir, { recursive: true });
  for (const { file, size, scale } of ICONS) {
    const png = encodePng(size, render(size, scale));
    writeFileSync(join(dir, file), png);
    console.log(`${file}: ${png.length} bytes`);
  }
}
