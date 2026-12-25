// terrain.js — 等高線 → 高度場（插值）及示範地形
// 所有座標約定：圖片像素 (x, y)，y = 0 為地圖上方（北）。
// 網格索引 g 與圖片像素 x 的對應：x = g / (gw - 1) * (W - 1)

/** 把像素級標記（labels，NaN = 未標記）及高度點轉換為網格固定值 */
export function buildConstraints(labels, W, H, spots, gw, gh) {
  const n = gw * gh;
  const sum = new Float64Array(n);
  const cnt = new Uint32Array(n);
  const fx = (gw - 1) / Math.max(1, W - 1);
  const fy = (gh - 1) / Math.max(1, H - 1);
  for (let y = 0; y < H; y++) {
    const cy = Math.round(y * fy) * gw;
    const row = y * W;
    for (let x = 0; x < W; x++) {
      const v = labels[row + x];
      if (v !== v) continue; // NaN
      const c = cy + Math.round(x * fx);
      sum[c] += v;
      cnt[c]++;
    }
  }
  const fixed = new Uint8Array(n);
  const val = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    if (cnt[i]) { fixed[i] = 1; val[i] = sum[i] / cnt[i]; }
  }
  for (const s of spots) {
    const cx = Math.round(s.x * fx), cy = Math.round(s.y * fy);
    const r = s.rad ? Math.max(1, Math.round(s.rad * fx)) : 1;
    const r2 = r * r;
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (r > 1 && dx * dx + dy * dy > r2) continue;
        const xx = cx + dx, yy = cy + dy;
        if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
        const c = yy * gw + xx;
        fixed[c] = 1;
        val[c] = s.h;
      }
    }
  }
  return { fixed, val };
}

/** 逐次超鬆弛（SOR）解拉普拉斯方程；邊界採 Neumann（只平均存在的鄰格） */
function relax(w, h, fixed, val, u, iters, omega = 1.88) {
  const n = w * h;
  for (let i = 0; i < n; i++) if (fixed[i]) u[i] = val[i];
  for (let it = 0; it < iters; it++) {
    let maxd = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (fixed[i]) continue;
        let s = 0, c = 0;
        if (x > 0) { s += u[i - 1]; c++; }
        if (x < w - 1) { s += u[i + 1]; c++; }
        if (y > 0) { s += u[i - w]; c++; }
        if (y < h - 1) { s += u[i + w]; c++; }
        const d = s / c - u[i];
        u[i] += omega * d;
        const ad = d < 0 ? -d : d;
        if (ad > maxd) maxd = ad;
      }
    }
    if (maxd < 1e-3) break;
  }
}

function upsample(src, pw, ph, w, h) {
  const out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    const sy = h > 1 ? (y * (ph - 1)) / (h - 1) : 0;
    const y0 = Math.floor(sy), y1 = Math.min(ph - 1, y0 + 1), fy = sy - y0;
    for (let x = 0; x < w; x++) {
      const sx = w > 1 ? (x * (pw - 1)) / (w - 1) : 0;
      const x0 = Math.floor(sx), x1 = Math.min(pw - 1, x0 + 1), fx = sx - x0;
      const a = src[y0 * pw + x0] * (1 - fx) + src[y0 * pw + x1] * fx;
      const b = src[y1 * pw + x0] * (1 - fx) + src[y1 * pw + x1] * fx;
      out[y * w + x] = a * (1 - fy) + b * fy;
    }
  }
  return out;
}

function blur(u, w, h, passes) {
  let a = u, b = new Float32Array(w * h);
  for (let p = 0; p < passes; p++) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let s = 0, c = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy;
          if (yy < 0 || yy >= h) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx < 0 || xx >= w) continue;
            s += a[yy * w + xx]; c++;
          }
        }
        b[y * w + x] = s / c;
      }
    }
    const t = a; a = b; b = t;
  }
  return a;
}

/**
 * 由標記生成高度網格。
 * @returns {{w:number,h:number,data:Float32Array,min:number,max:number}}
 */
export function solveHeightmap(labels, W, H, spots, longSide = 220, smooth = 2) {
  let gw, gh;
  if (W >= H) { gw = longSide; gh = Math.max(2, Math.round((longSide * H) / W)); }
  else { gh = longSide; gw = Math.max(2, Math.round((longSide * W) / H)); }

  // 由粗到細的多層網格，令求解快速收斂
  const levels = [];
  let w = gw, h = gh;
  for (;;) {
    levels.unshift([w, h]);
    if (Math.max(w, h) <= 24) break;
    w = Math.max(2, Math.round(w / 2));
    h = Math.max(2, Math.round(h / 2));
  }

  let u = null, pw = 0, ph = 0;
  for (const [lw, lh] of levels) {
    const { fixed, val } = buildConstraints(labels, W, H, spots, lw, lh);
    if (!u) {
      let s = 0, c = 0;
      for (let i = 0; i < fixed.length; i++) if (fixed[i]) { s += val[i]; c++; }
      u = new Float32Array(lw * lh).fill(c ? s / c : 0);
    } else {
      u = upsample(u, pw, ph, lw, lh);
    }
    relax(lw, lh, fixed, val, u, Math.min(900, Math.ceil(Math.max(lw, lh) * 3)));
    pw = lw; ph = lh;
  }
  if (smooth > 0) u = blur(u, gw, gh, smooth);

  let min = Infinity, max = -Infinity;
  for (let i = 0; i < u.length; i++) { if (u[i] < min) min = u[i]; if (u[i] > max) max = u[i]; }
  return { w: gw, h: gh, data: u, min, max };
}

function cubicInterp(p0, p1, p2, p3, t) {
  const t2 = t * t, t3 = t2 * t;
  return 0.5 * (
    (2 * p1) +
    (-p0 + p2) * t +
    (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
    (-p0 + 3 * p1 - 3 * p2 + p3) * t3
  );
}

/**
 * 由 AI 估計的二維高度矩陣（rows × cols，北→南、西→東）以雙三次內插與高度點 RBF 校正生成地形網格。
 * @returns {{w:number,h:number,data:Float32Array,min:number,max:number}}
 */
export function solveFromGrid(grid, spots, W, H, longSide = 220, smooth = 2) {
  if (!Array.isArray(grid) || grid.length < 3 || !Array.isArray(grid[0]) || grid[0].length < 3) {
    throw new Error('無效的高度網格資料');
  }
  const rows = grid.length;
  const cols = grid[0].length;
  const src = new Float64Array(rows * cols);
  let gmin = Infinity, gmax = -Infinity;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const v = Number(grid[r]?.[c]);
      const val = Number.isFinite(v) ? v : 0;
      src[r * cols + c] = val;
      if (val < gmin) gmin = val;
      if (val > gmax) gmax = val;
    }
  }
  const get = (r, c) => {
    const rr = Math.max(0, Math.min(rows - 1, r));
    const cc = Math.max(0, Math.min(cols - 1, c));
    return src[rr * cols + cc];
  };

  let gw, gh;
  if (W >= H) { gw = longSide; gh = Math.max(2, Math.round((longSide * H) / W)); }
  else { gh = longSide; gw = Math.max(2, Math.round((longSide * W) / H)); }

  let u = new Float32Array(gw * gh);
  for (let y = 0; y < gh; y++) {
    const sy = gh > 1 ? (y * (rows - 1)) / (gh - 1) : 0;
    const r0 = Math.floor(sy);
    const fy = sy - r0;
    for (let x = 0; x < gw; x++) {
      const sx = gw > 1 ? (x * (cols - 1)) / (gw - 1) : 0;
      const c0 = Math.floor(sx);
      const fx = sx - c0;
      const v0 = cubicInterp(get(r0 - 1, c0 - 1), get(r0 - 1, c0), get(r0 - 1, c0 + 1), get(r0 - 1, c0 + 2), fx);
      const v1 = cubicInterp(get(r0, c0 - 1), get(r0, c0), get(r0, c0 + 1), get(r0, c0 + 2), fx);
      const v2 = cubicInterp(get(r0 + 1, c0 - 1), get(r0 + 1, c0), get(r0 + 1, c0 + 1), get(r0 + 1, c0 + 2), fx);
      const v3 = cubicInterp(get(r0 + 2, c0 - 1), get(r0 + 2, c0), get(r0 + 2, c0 + 1), get(r0 + 2, c0 + 2), fx);
      u[y * gw + x] = cubicInterp(v0, v1, v2, v3, fy);
    }
  }

  // 以高斯 RBF 殘差校正高度點，使山頂精準對齊標示高度（同時排除異常值）
  const range = Math.max(10, gmax - gmin);
  if (spots && spots.length && W > 1 && H > 1) {
    const sigma = Math.max(4, longSide * 0.05);
    const inv2s2 = 1 / (2 * sigma * sigma);
    const fx = (gw - 1) / (W - 1);
    const fy = (gh - 1) / (H - 1);
    const validSpots = [];
    for (const s of spots) {
      const sx = Math.max(0, Math.min(gw - 1, Math.round(s.x * fx)));
      const sy = Math.max(0, Math.min(gh - 1, Math.round(s.y * fy)));
      const cur = u[sy * gw + sx];
      const delta = s.h - cur;
      if (Math.abs(delta) <= range * 3 && Number.isFinite(s.h)) {
        validSpots.push({ x: s.x * fx, y: s.y * fy, delta });
      }
    }
    if (validSpots.length) {
      const rad = Math.ceil(sigma * 3);
      for (const sp of validSpots) {
        const y0 = Math.max(0, Math.floor(sp.y - rad));
        const y1 = Math.min(gh - 1, Math.ceil(sp.y + rad));
        const x0 = Math.max(0, Math.floor(sp.x - rad));
        const x1 = Math.min(gw - 1, Math.ceil(sp.x + rad));
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const d2 = (x - sp.x) ** 2 + (y - sp.y) ** 2;
            u[y * gw + x] += sp.delta * Math.exp(-d2 * inv2s2);
          }
        }
      }
    }
  }

  if (smooth > 0) u = blur(u, gw, gh, smooth);

  let min = Infinity, max = -Infinity;
  for (let i = 0; i < u.length; i++) { if (u[i] < min) min = u[i]; if (u[i] > max) max = u[i]; }
  return { w: gw, h: gh, data: u, min, max };
}

// ---------------------------------------------------------------- 示範地形
const g = (u, v, cx, cy, s) => Math.exp(-((u - cx) ** 2 + ((v - cy) * 0.75) ** 2) / (2 * s * s));

export const DEMOS = [
  {
    id: 'peak', name: '山峰（圓錐形山）', interval: 20,
    desc: '等高線呈<b>一圈圈封閉的環形</b>，越向中心越高，中心就是<b>山頂</b>（▲為高度點）。等高線<b>越密 → 坡度越陡</b>；越疏 → 坡度越緩。',
    f: (u, v) => 20 + 300 * g(u, v, 0.5, 0.5, 0.17),
    peaks: [[0.5, 0.5]],
  },
  {
    id: 'spur', name: '山脊與山谷', interval: 20,
    desc: '等高線呈 <b>V 字形</b>：V 字尖端<b>指向高處</b> → <b>山谷</b>（河流常沿谷底流動）；V 字尖端<b>指向低處</b> → <b>山脊／山嘴</b>。試從南面看看凹凸起伏！',
    f: (u, v) => 40 + 360 * Math.pow(1 - v, 1.2) + 42 * Math.sin(u * Math.PI * 4) * (0.35 + v * 0.8),
    peaks: [],
  },
  {
    id: 'col', name: '鞍部（兩山之間）', interval: 20,
    desc: '兩座山峰之間<b>較低的位置</b>，形狀像馬鞍，稱為<b>鞍部</b>。等高線像「8」字，在中間收窄。鞍部常是翻山道路經過的地方。',
    f: (u, v) => 20 + 270 * g(u, v, 0.3, 0.5, 0.14) + 235 * g(u, v, 0.72, 0.48, 0.13),
    peaks: [[0.3, 0.5], [0.72, 0.48]],
  },
  {
    id: 'steep', name: '陡坡與緩坡', interval: 20,
    desc: '山的<b>西面等高線密集 → 陡坡</b>；<b>東面等高線疏落 → 緩坡</b>。試按「從南面看」比較兩邊斜度。',
    f: (u, v) => {
      const d = u - 0.35, s = d < 0 ? 0.07 : 0.3;
      return 20 + 320 * Math.exp(-0.5 * (d / s) ** 2) * Math.exp(-0.5 * ((v - 0.5) / 0.3) ** 2);
    },
    peaks: [[0.35, 0.5]],
  },
  {
    id: 'concave', name: '凹坡與凸坡', interval: 20,
    desc: '<b>北面</b>：等高線<b>上疏下密</b>（近山頂疏、近山腳密）→ <b>凸坡</b>，站在山頂<b>看不見</b>山腳。<br><b>南面</b>：等高線<b>上密下疏</b> → <b>凹坡</b>，站在山頂<b>看得見</b>山腳。試用剖面工具驗證通視度！',
    f: (u, v) => {
      const d = v - 0.5;
      let h;
      if (d < 0) { const t = Math.min(1, -d / 0.45); h = 320 * (1 - t * t); }
      else { const t = Math.min(1, d / 0.45); h = 320 * (1 - t) ** 2; }
      return 20 + h * (0.82 + 0.18 * Math.cos((u - 0.5) * Math.PI * 2));
    },
    peaks: [[0.5, 0.5]],
  },
  {
    id: 'cliff', name: '陡崖（懸崖）', interval: 20,
    desc: '多條等高線<b>重疊或非常接近</b>，表示該處是近乎垂直的<b>陡崖／懸崖</b>。東面是一片較平坦的高地（台地）。',
    f: (u, v) => {
      const e = 0.5 + 0.05 * Math.sin(v * Math.PI * 3);
      return 60 + 60 * u + 150 / (1 + Math.exp(-(u - e) / 0.004)) + 20 * Math.cos(v * Math.PI * 2);
    },
    peaks: [],
  },
  {
    id: 'island', name: '綜合：島嶼地形', interval: 20, sea: true,
    desc: '包括<b>海岸線（藍色）</b>、多個<b>山峰</b>、<b>鞍部</b>及<b>山嘴</b>。試用「📏 剖面」工具連接不同地點，判斷能否互相看見，再從不同方向觀察！',
    f: (u, v) => Math.max(0, 390 * g(u, v, 0.37, 0.45, 0.15) + 240 * g(u, v, 0.69, 0.58, 0.09) + 150 * g(u, v, 0.55, 0.2, 0.07) - 40),
    peaks: [[0.37, 0.45], [0.69, 0.58]],
  },
];

/** 繪製示範等高線地圖，同時直接產生「已標記」的高度資料 */
export function renderDemo(demo, W = 800, H = 600) {
  const n = W * H;
  const hm = new Float32Array(n);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) hm[y * W + x] = demo.f(x / (W - 1), y / (H - 1));

  const iv = demo.interval;
  const cv = document.createElement('canvas');
  cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d');
  const img = ctx.createImageData(W, H);
  const d = img.data;
  const labels = new Float32Array(n).fill(NaN);
  const mask = new Uint8Array(n);
  const kind = new Uint8Array(n); // 1 等高線, 2 計曲線, 3 海岸
  const byLevel = new Map();

  const mark = (i, lev, k) => {
    labels[i] = lev; mask[i] = 1; kind[i] = k;
    if (k !== 3) { let a = byLevel.get(lev); if (!a) byLevel.set(lev, (a = [])); a.push(i); }
  };

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      const k = Math.floor(hm[i] / iv);
      if (demo.sea && hm[i] > 0) {
        if ((x < W - 1 && hm[i + 1] <= 0) || (x > 0 && hm[i - 1] <= 0) || (y < H - 1 && hm[i + W] <= 0) || (y > 0 && hm[i - W] <= 0)) {
          mark(i, 0, 3); continue;
        }
      }
      if (x < W - 1) {
        const kr = Math.floor(hm[i + 1] / iv);
        if (kr !== k) { const lev = Math.max(k, kr) * iv; const t = lev % (iv * 5) === 0 ? 2 : 1; mark(i, lev, t); mark(i + 1, lev, t); }
      }
      if (y < H - 1) {
        const kd = Math.floor(hm[i + W] / iv);
        if (kd !== k) { const lev = Math.max(k, kd) * iv; const t = lev % (iv * 5) === 0 ? 2 : 1; mark(i, lev, t); mark(i + W, lev, t); }
      }
    }
  }

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x, j = i * 4;
      let r = 251, gg = 248, b = 238;
      if (demo.sea && hm[i] <= 0) { r = 196; gg = 226; b = 246; }
      else if (x % 100 === 0 || y % 100 === 0) { r = 214; gg = 228; b = 240; }
      if (kind[i] === 1) { r = 184; gg = 110; b = 50; }
      else if (kind[i] === 2) { r = 135; gg = 70; b = 25; }
      else if (kind[i] === 3) { r = 30; gg = 110; b = 200; }
      d[j] = r; d[j + 1] = gg; d[j + 2] = b; d[j + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);

  // 等高線高度註記
  ctx.font = 'bold 13px "Noto Sans TC", sans-serif';
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  for (const [lev, arr] of byLevel) {
    const pick = arr[Math.floor(arr.length * 0.37)];
    const x = pick % W, y = (pick / W) | 0;
    if (x < 20 || x > W - 20 || y < 12 || y > H - 12) continue;
    const t = String(lev), tw = ctx.measureText(t).width;
    ctx.fillStyle = 'rgba(251,248,238,0.95)';
    ctx.fillRect(x - tw / 2 - 2, y - 8, tw + 4, 16);
    ctx.fillStyle = '#7a3e12';
    ctx.fillText(t, x, y);
  }

  // 高度點
  const spots = [];
  for (const [pu, pv] of demo.peaks) {
    const x = Math.round(pu * (W - 1)), y = Math.round(pv * (H - 1));
    const h = Math.round(demo.f(pu, pv));
    spots.push({ x, y, h });
    ctx.fillStyle = '#111';
    ctx.beginPath(); ctx.moveTo(x, y - 6); ctx.lineTo(x - 6, y + 5); ctx.lineTo(x + 6, y + 5); ctx.closePath(); ctx.fill();
    ctx.font = 'bold 14px sans-serif';
    ctx.fillText(String(h), x, y + 16);
  }

  // 指北針及說明
  ctx.fillStyle = '#333';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText('N', W - 28, 22);
  ctx.beginPath(); ctx.moveTo(W - 28, 32); ctx.lineTo(W - 35, 50); ctx.lineTo(W - 21, 50); ctx.closePath(); ctx.fill();
  ctx.font = '12px sans-serif'; ctx.textAlign = 'left';
  ctx.fillText(`示範地圖　等高距 ${iv} 米`, 10, H - 12);

  return { canvas: cv, labels, mask, spots };
}
