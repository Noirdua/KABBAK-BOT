const axios = require('axios');
const sharp = require('sharp');
const { listFonts, fontSymbol, absoluteApiUrl } = require('./kabbak-api');

const BACKGROUND = '#111118';
const FILL = '#e4e4e7';

function u16(buf, offset) {
  return buf.readUInt16BE(offset);
}

function i16(buf, offset) {
  return buf.readInt16BE(offset);
}

function u32(buf, offset) {
  return buf.readUInt32BE(offset);
}

function tableOffsets(buf) {
  const count = u16(buf, 4);
  const tables = {};
  for (let index = 0; index < count; index += 1) {
    const offset = 12 + index * 16;
    tables[buf.toString('latin1', offset, offset + 4)] = u32(buf, offset + 8);
  }
  return tables;
}

function glyphIdFor(buf, tables, code) {
  const cmap = tables.cmap;
  if (!Number.isInteger(cmap)) return 0;
  const subtables = u16(buf, cmap + 2);
  let format4 = 0;
  for (let index = 0; index < subtables; index += 1) {
    const record = cmap + 4 + index * 8;
    const offset = cmap + u32(buf, record + 4);
    if (u16(buf, record) === 3 && u16(buf, offset) === 4) format4 = offset;
  }
  if (!format4) return 0;
  const segCount = u16(buf, format4 + 6) / 2;
  const endBase = format4 + 14;
  const startBase = endBase + segCount * 2 + 2;
  const deltaBase = startBase + segCount * 2;
  const rangeBase = deltaBase + segCount * 2;
  for (let segment = 0; segment < segCount; segment += 1) {
    const end = u16(buf, endBase + segment * 2);
    const start = u16(buf, startBase + segment * 2);
    if (code < start || code > end) continue;
    const delta = i16(buf, deltaBase + segment * 2);
    const rangeOffset = u16(buf, rangeBase + segment * 2);
    if (rangeOffset === 0) return (code + delta) & 0xffff;
    const glyphId = u16(buf, rangeBase + segment * 2 + rangeOffset + (code - start) * 2);
    return glyphId ? (glyphId + delta) & 0xffff : 0;
  }
  return 0;
}

function glyphContours(buf, tables, glyphId) {
  const head = tables.head;
  const loca = tables.loca;
  const glyf = tables.glyf;
  if (![head, loca, glyf].every(Number.isInteger)) return null;
  const indexFormat = i16(buf, head + 50);
  const locaOffset = (index) => (
    indexFormat === 0 ? u16(buf, loca + index * 2) * 2 : u32(buf, loca + index * 4)
  );
  const start = locaOffset(glyphId);
  const end = locaOffset(glyphId + 1);
  if (end <= start) return null;
  const glyph = glyf + start;
  const contourCount = i16(buf, glyph);
  if (contourCount <= 0) return null;
  let cursor = glyph + 10;
  const ends = [];
  for (let index = 0; index < contourCount; index += 1) {
    ends.push(u16(buf, cursor));
    cursor += 2;
  }
  const pointCount = ends[ends.length - 1] + 1;
  const instructionLength = u16(buf, cursor);
  cursor += 2 + instructionLength;
  const flags = [];
  while (flags.length < pointCount) {
    const flag = buf[cursor];
    cursor += 1;
    flags.push(flag);
    if (flag & 8) {
      const repeat = buf[cursor];
      cursor += 1;
      for (let repeatIndex = 0; repeatIndex < repeat; repeatIndex += 1) flags.push(flag);
    }
  }
  if (flags.some((flag) => (flag & 1) === 0)) return null;
  const xs = new Array(pointCount);
  const ys = new Array(pointCount);
  let x = 0;
  let y = 0;
  for (let index = 0; index < pointCount; index += 1) {
    const flag = flags[index];
    if (flag & 2) {
      const delta = buf[cursor];
      cursor += 1;
      x += flag & 16 ? delta : -delta;
    } else if ((flag & 16) === 0) {
      x += i16(buf, cursor);
      cursor += 2;
    }
    xs[index] = x;
  }
  for (let index = 0; index < pointCount; index += 1) {
    const flag = flags[index];
    if (flag & 4) {
      const delta = buf[cursor];
      cursor += 1;
      y += flag & 32 ? delta : -delta;
    } else if ((flag & 32) === 0) {
      y += i16(buf, cursor);
      cursor += 2;
    }
    ys[index] = y;
  }
  const contours = [];
  let from = 0;
  for (const contourEnd of ends) {
    const points = [];
    for (let index = from; index <= contourEnd; index += 1) {
      points.push({ x: xs[index], y: ys[index] });
    }
    contours.push(points);
    from = contourEnd + 1;
  }
  return contours;
}

function num(value) {
  return Number(value.toFixed(2));
}

function glyphSvg(fontBuffer, character) {
  const code = String(character || '').codePointAt(0);
  if (!Number.isInteger(code)) return '';
  const tables = tableOffsets(fontBuffer);
  const glyphId = glyphIdFor(fontBuffer, tables, code);
  if (!glyphId) return '';
  const contours = glyphContours(fontBuffer, tables, glyphId);
  if (!contours?.length) return '';
  let xMin = Infinity;
  let yMin = Infinity;
  let xMax = -Infinity;
  let yMax = -Infinity;
  for (const contour of contours) {
    for (const point of contour) {
      xMin = Math.min(xMin, point.x);
      yMin = Math.min(yMin, point.y);
      xMax = Math.max(xMax, point.x);
      yMax = Math.max(yMax, point.y);
    }
  }
  const pad = 48;
  const width = Math.max(1, xMax - xMin);
  const height = Math.max(1, yMax - yMin);
  const sx = (value) => num(value - xMin + pad);
  const sy = (value) => num(yMax - value + pad);
  const path = contours.map((contour) => {
    const [first, ...rest] = contour;
    return `M ${sx(first.x)} ${sy(first.y)} ${rest.map((point) => `L ${sx(point.x)} ${sy(point.y)}`).join(' ')} Z`;
  }).join(' ');
  const viewWidth = num(width + pad * 2);
  const viewHeight = num(height + pad * 2);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="384" viewBox="0 0 ${viewWidth} ${viewHeight}">`
    + `<rect width="100%" height="100%" fill="${BACKGROUND}"/>`
    + `<path d="${path}" fill="${FILL}"/>`
    + '</svg>';
}

let fontBuffers = new Map();

async function fontBufferFor(script) {
  const key = String(script || '');
  if (!fontBuffers.has(key)) {
    fontBuffers.set(key, (async () => {
      const catalog = await listFonts();
      const family = (catalog.families || []).find((entry) => (
        entry.role === 'symbol' && Array.isArray(entry.scripts) && entry.scripts.includes(key)
      ));
      const file = family?.files?.[0];
      const url = absoluteApiUrl(file?.absoluteUrl || file?.url || '');
      if (!url) return null;
      const response = await axios.get(url, {
        responseType: 'arraybuffer',
        timeout: 15000,
        maxContentLength: 12_000_000,
      });
      const buffer = Buffer.from(response.data || []);
      return buffer.length > 32 ? buffer : null;
    })().catch((error) => {
      fontBuffers.delete(key);
      throw error;
    }));
  }
  return fontBuffers.get(key);
}

async function renderSymbolGlyph(script, group, key) {
  const catalog = await listFonts();
  const character = fontSymbol(catalog, script, group, key);
  if (!character) return null;
  const fontBuffer = await fontBufferFor(script);
  if (!fontBuffer) return null;
  const svg = glyphSvg(fontBuffer, character);
  if (!svg) return null;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

function renderIChingGlyph(number) {
  const numeric = Number(number);
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > 64) return Promise.resolve(null);
  return renderSymbolGlyph('iching', 'hexagram', numeric);
}

module.exports = {
  glyphSvg,
  renderIChingGlyph,
  renderSymbolGlyph,
};
