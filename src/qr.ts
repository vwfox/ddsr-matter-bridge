/**
 * The QR code of the pairing code as SVG. matter.js makes the QR code (version 1,
 * 21 x 21 modules) only as text with block characters (QrCode.get); this module
 * reads the modules back from that text: each character holds two rows,
 * "█" both light, "▀" top light, "▄" bottom light, else both dark.
 */
import { QrCode } from '@matter/main/types';

export function qrModules(code: string): boolean[][] {
  const lines = QrCode.get(code).split('\n').slice(1).filter((l) => l.startsWith('█'));
  const size = 21;
  const dark: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  lines.forEach((line, i) => {
    const cells = [...line].slice(1, size + 1);
    cells.forEach((ch, x) => {
      const top = ch === '█' || ch === '▀';
      const bottom = ch === '█' || ch === '▄';
      const y = i * 2;
      if (y < size) dark[y][x] = !top;
      if (y + 1 < size) dark[y + 1][x] = !bottom;
    });
  });
  return dark;
}

/** The QR code as SVG, with a quiet zone of 4 modules. */
export function qrSvg(code: string, scale = 8): string {
  const modules = qrModules(code);
  const n = modules.length + 8;
  const rects = modules.flatMap((row, y) => row.map((d, x) => (d ? `<rect x="${x + 4}" y="${y + 4}" width="1" height="1"/>` : ''))).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n} ${n}" width="${n * scale}" height="${n * scale}" shape-rendering="crispEdges">`
    + `<rect width="${n}" height="${n}" fill="#fff"/><g fill="#000">${rects}</g></svg>`;
}
