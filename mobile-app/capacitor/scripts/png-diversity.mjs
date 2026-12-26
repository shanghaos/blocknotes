// PNG 像素多样性统计（无依赖）：验证手机壳首屏真的渲染了 web-mobile 首页。
// 占位页 = 纯渐变 + 三个点；首页有卡片/文字/图标（底部 25% 是宫格 + 磨砂页签栏）。
// 校准基线（bn-m0 API34 x86_64）：占位页 23/6 桶（全图/底部），首页 167/94 桶。
// CLI 用法：node scripts/png-diversity.mjs a.png b.png；smoke 走 decodePng 具名导出。
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";

export function decodePng(path) {
  const buf = readFileSync(path);
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error("非 PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idat = [];
  while (offset < buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  const channels = colorType === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  let position = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[position];
    position += 1;
    const rowStart = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[position + x];
      const left = x >= channels ? pixels[rowStart + x - channels] : 0;
      const up = y > 0 ? pixels[rowStart - stride + x] : 0;
      const upLeft = y > 0 && x >= channels ? pixels[rowStart - stride + x - channels] : 0;
      let reconstructed;
      if (filter === 0) reconstructed = value;
      else if (filter === 1) reconstructed = value + left;
      else if (filter === 2) reconstructed = value + up;
      else if (filter === 3) reconstructed = value + Math.floor((left + up) / 2);
      else {
        const prediction = left + up - upLeft;
        const pa = Math.abs(prediction - left);
        const pb = Math.abs(prediction - up);
        const pc = Math.abs(prediction - upLeft);
        const nearest = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        reconstructed = value + nearest;
      }
      pixels[rowStart + x] = reconstructed & 0xff;
    }
    position += stride;
  }
  const bins = new Set();
  const step = Math.max(1, Math.floor(height / 400));
  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += 2) {
      const base = y * stride + x * channels;
      const key = ((pixels[base] >> 3) << 6) | ((pixels[base + 1] >> 3) << 3) | (pixels[base + 2] >> 3);
      bins.add(key);
    }
  }
  // 底部 25% 区域单独统计（web-mobile 首页底部是宫格图标 + 磨砂页签栏，内容密）
  const bottomBins = new Set();
  for (let y = Math.floor(height * 0.75); y < height; y += 2) {
    for (let x = 0; x < width; x += 2) {
      const base = y * stride + x * channels;
      const key = ((pixels[base] >> 3) << 6) | ((pixels[base + 1] >> 3) << 3) | (pixels[base + 2] >> 3);
      bottomBins.add(key);
    }
  }
  return { width, height, colorType, uniqueBins: bins.size, bottomBins: bottomBins.size, sampled: Math.ceil(height / step) * Math.ceil(width / 2) };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split(/[\\/]/).pop())) {
  for (const file of process.argv.slice(2)) {
    const stats = decodePng(file);
    console.log(`${file}: ${stats.width}x${stats.height} colortype=${stats.colorType} 色桶=${stats.uniqueBins} 底部色桶=${stats.bottomBins}`);
  }
}
