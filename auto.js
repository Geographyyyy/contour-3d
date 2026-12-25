// auto.js — 自動判讀等高線（不需人手輸入）
// 流程：排除紅／藍標註線 → 自動判斷線色 → 偵測線條 → 移除外框、方格網及任意傾角直線（如剖面線 H1-H2）
//       → 自動偵測並遮罩文字區 → 去雜訊 → 骨架化 → 剪除毛刺 → 寬文字缺口曲線接駁（不跨線）
//       → 區域分割 → 區域–等高線關係圖 → IVT（介值定理）高度推算（支援 1..1000m 等高距）
//       → 圓滑山頂／台地高度點

const UNV = -0x7fffffff;

/** 判斷是否為鮮紅色／洋紅標註線（如紅筆剖面線 H1—H2、箭頭），區別於棕色等高線 */
function isRedAnnotation(r, g, b) {
  return r > 95 && (r - g) > 32 && (r - b) > 32 && (r - g) > 1.5 * Math.max(8, g - b);
}

/** 判斷是否為鮮藍色線（如河流、水體線、藍色方格線） */
function isBlueAnnotation(r, g, b) {
  return b > 85 && (b - r) > 38 && (b - g) > 16;
}

/** 自動判斷地圖等高線為棕色線或深色／黑色線（排除紅／藍標註干擾） */
export function autoDetectColor(photoData, W, H) {
  const d = photoData.data;
  const n = W * H;
  const step = Math.max(1, Math.floor(n / 12000));
  const bScores = [];
  const lumas = [];
  for (let i = 0; i < n; i += step) {
    const j = i * 4;
    const r = d[j], g = d[j + 1], b = d[j + 2];
    if (isRedAnnotation(r, g, b) || isBlueAnnotation(r, g, b)) continue;
    bScores.push((r - b) - 0.5 * Math.max(0, g - r));
    lumas.push(0.299 * r + 0.587 * g + 0.114 * b);
  }
  if (!bScores.length) return 'dark';
  const medB = median(bScores);
  const medL = median(lumas);
  let brownCount = 0;
  for (let k = 0; k < bScores.length; k++) {
    if (bScores[k] - medB > 30 && lumas[k] < medL - 10) brownCount++;
  }
  return brownCount / bScores.length > 0.004 ? 'brown' : 'dark';
}

/** 偵測等高線遮罩（支援 auto / brown / dark），並排除紅色剖面線／標註線 */
export function detectLines(photoData, W, H, colorMode = 'auto', sens = 40) {
  const usedColor = colorMode === 'auto' ? autoDetectColor(photoData, W, H) : colorMode;
  const n = W * H, d = photoData.data;
  const f = new Float32Array(n);
  const red = new Uint8Array(n);
  const blue = new Uint8Array(n);
  const brown = usedColor === 'brown';

  for (let i = 0, j = 0; i < n; i++, j += 4) {
    const r = d[j], g = d[j + 1], b = d[j + 2];
    if (isRedAnnotation(r, g, b)) red[i] = 1;
    else if (isBlueAnnotation(r, g, b)) blue[i] = 1;
    if (brown) {
      const warmth = Math.max(0, (r - b) - 0.4 * Math.max(0, g - r));
      const luma = 0.299 * r + 0.587 * g + 0.114 * b;
      f[i] = 255 - 1.8 * warmth - (luma < 170 ? (170 - luma) * 0.25 : 0);
    } else {
      f[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    }
  }

  // 把鮮紅標註線外擴 1 像素（只擴展至帶微紅邊緣的像素），徹底清走紅線抗鋸齒邊緣
  const skip = new Uint8Array(n);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (blue[i]) { skip[i] = 1; continue; }
      if (!red[i]) continue;
      skip[i] = 1;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= W) continue;
          const k = yy * W + xx;
          const j = k * 4;
          if ((d[j] - d[j + 1]) > 14) skip[k] = 1;
        }
      }
    }
  }

  // 積分圖 → 自適應閾值（應付相片光暗不均）
  const W1 = W + 1, I = new Float64Array(W1 * (H + 1));
  for (let y = 0; y < H; y++) {
    let rs = 0;
    for (let x = 0; x < W; x++) {
      rs += f[y * W + x];
      I[(y + 1) * W1 + x + 1] = I[y * W1 + x + 1] + rs;
    }
  }
  const R = Math.max(6, Math.round(Math.max(W, H) / 70));
  const C = 64 - sens;
  const mask = new Uint8Array(n);
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - R), y1 = Math.min(H, y + R + 1);
    for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (skip[i]) continue;
      const x0 = Math.max(0, x - R), x1 = Math.min(W, x + R + 1);
      const sum = I[y1 * W1 + x1] - I[y0 * W1 + x1] - I[y1 * W1 + x0] + I[y0 * W1 + x0];
      const mean = sum / ((y1 - y0) * (x1 - x0));
      mask[i] = f[i] < mean - C ? 1 : 0;
    }
  }
  removeSmall(mask, W, H, 12);
  return { mask, usedColor };
}

function label(W, H, pred, conn8) {
  const n = W * H, id = new Int32Array(n).fill(-1), q = new Int32Array(n), sizes = [];
  let c = 0;
  for (let s = 0; s < n; s++) {
    if (id[s] >= 0 || !pred(s)) continue;
    let h = 0, t = 0;
    q[t++] = s; id[s] = c;
    while (h < t) {
      const i = q[h++], x = i % W, y = (i / W) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          if (!conn8 && dx && dy) continue;
          const xx = x + dx; if (xx < 0 || xx >= W) continue;
          const k = yy * W + xx;
          if (id[k] < 0 && pred(k)) { id[k] = c; q[t++] = k; }
        }
      }
    }
    sizes.push(t); c++;
  }
  return { id, sizes, count: c };
}

function removeSmall(m, W, H, minSize) {
  const { id, sizes } = label(W, H, (i) => m[i] === 1, true);
  for (let i = 0; i < m.length; i++) if (id[i] >= 0 && sizes[id[i]] < minSize) m[i] = 0;
}

/** 步驟 1：移除水平／垂直外框線與方格網 */
function stripFramesAndGrid(m, W, H) {
  const rowCov = new Float32Array(H);
  const colCov = new Float32Array(W);
  for (let y = 0; y < H; y++) {
    let c = 0;
    const off = y * W;
    for (let x = 0; x < W; x++) c += m[off + x];
    rowCov[y] = c / W;
  }
  for (let x = 0; x < W; x++) {
    let c = 0;
    for (let y = 0; y < H; y++) c += m[y * W + x];
    colCov[x] = c / H;
  }
  const marginY = Math.max(4, Math.round(H * 0.08));
  const marginX = Math.max(4, Math.round(W * 0.08));
  const frameRows = [];
  const frameCols = [];
  const minRunW = Math.round(W * 0.20);
  const minRunH = Math.round(H * 0.20);

  const eraseRow = (y) => {
    let x = 0;
    while (x < W) {
      if (!m[y * W + x]) { x++; continue; }
      let end = x, gap = 0;
      for (let xx = x; xx < W; xx++) {
        if (m[y * W + xx]) { end = xx; gap = 0; }
        else if (++gap > 3) break;
      }
      if (end - x + 1 >= minRunW) {
        for (let xx = x; xx <= end; xx++) {
          for (let dy = -1; dy <= 1; dy++) {
            const yy = y + dy;
            if (yy >= 0 && yy < H) m[yy * W + xx] = 0;
          }
        }
      }
      x = end + 1;
    }
  };
  const eraseCol = (x) => {
    let y = 0;
    while (y < H) {
      if (!m[y * W + x]) { y++; continue; }
      let end = y, gap = 0;
      for (let yy = y; yy < H; yy++) {
        if (m[yy * W + x]) { end = yy; gap = 0; }
        else if (++gap > 3) break;
      }
      if (end - y + 1 >= minRunH) {
        for (let yy = y; yy <= end; yy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx;
            if (xx >= 0 && xx < W) m[yy * W + xx] = 0;
          }
        }
      }
      y = end + 1;
    }
  };

  for (let y = 0; y < H; y++) {
    const isMargin = y < marginY || y >= H - marginY;
    if ((isMargin && rowCov[y] > 0.45) || (!isMargin && rowCov[y] > 0.65)) frameRows.push(y);
  }
  for (let x = 0; x < W; x++) {
    const isMargin = x < marginX || x >= W - marginX;
    if ((isMargin && colCov[x] > 0.45) || (!isMargin && colCov[x] > 0.65)) frameCols.push(x);
  }

  let top = -1, bottom = -1, left = -1, right = -1;
  for (const y of frameRows) {
    eraseRow(y);
    if (y < marginY) top = Math.max(top, y);
    if (y >= H - marginY) bottom = bottom < 0 ? y : Math.min(bottom, y);
  }
  for (const x of frameCols) {
    eraseCol(x);
    if (x < marginX) left = Math.max(left, x);
    if (x >= W - marginX) right = right < 0 ? x : Math.min(right, x);
  }
  if (top >= 0) for (let y = 0; y <= top; y++) for (let x = 0; x < W; x++) m[y * W + x] = 0;
  if (bottom >= 0) for (let y = bottom; y < H; y++) for (let x = 0; x < W; x++) m[y * W + x] = 0;
  if (left >= 0) for (let y = 0; y < H; y++) for (let x = 0; x <= left; x++) m[y * W + x] = 0;
  if (right >= 0) for (let y = 0; y < H; y++) for (let x = right; x < W; x++) m[y * W + x] = 0;
  return { top, bottom, left, right, stripped: frameRows.length + frameCols.length };
}

/**
 * 步驟 2：任意傾角直線移除（Hough 變換）
 * 專門移除手機輕微歪斜拍到的：
 *   1) 穿過多條等高線的剖面線（H1—H2、A—B）或方格線（判定：垂直方向有多個交叉）
 *   2) 虛線投影線（判定：同一直線上有多段等距短線）
 *   3) 傾斜紙張邊緣／地圖外框（判定：位於畫面最外圍 10% 邊界內）
 * 注意：單純的直線型均勻斜坡等高線既無交叉、非虛線、亦不在最外邊界，不會被誤刪。
 */
function stripTiltedStraightLines(m, W, H, frameBox) {
  const pts = [];
  const n = W * H;
  // 取樣線條像素以加速 Hough 累積（約 <= 16,000 點）
  let total = 0;
  for (let i = 0; i < n; i++) total += m[i];
  if (total < 60) return 0;
  const stride = Math.max(1, Math.floor(total / 14000));
  let seen = 0;
  for (let y = 0; y < H; y++) {
    const off = y * W;
    for (let x = 0; x < W; x++) {
      if (!m[off + x]) continue;
      if (seen++ % stride === 0) pts.push(x, y);
    }
  }
  const nPts = pts.length >> 1;
  const diag = Math.ceil(Math.hypot(W, H));
  const rhoStep = 2;
  const nRho = Math.ceil((2 * diag) / rhoStep) + 1;
  const nAng = 180;
  const cosT = new Float32Array(nAng);
  const sinT = new Float32Array(nAng);
  for (let a = 0; a < nAng; a++) {
    const rad = (a * Math.PI) / 180;
    cosT[a] = Math.cos(rad);
    sinT[a] = Math.sin(rad);
  }
  const acc = new Int32Array(nAng * nRho);
  for (let p = 0; p < nPts; p++) {
    const x = pts[p * 2], y = pts[p * 2 + 1];
    for (let a = 0; a < nAng; a++) {
      const rIdx = Math.round((x * cosT[a] + y * sinT[a] + diag) / rhoStep);
      acc[a * nRho + rIdx]++;
    }
  }

  const minSide = Math.min(W, H);
  const minVotes = Math.max(24, Math.round((0.18 * minSide) / stride));
  const peaks = [];
  for (let a = 0; a < nAng; a++) {
    const off = a * nRho;
    for (let r = 1; r < nRho - 1; r++) {
      const v = acc[off + r];
      if (v < minVotes) continue;
      if (v < acc[off + r - 1] || v < acc[off + r + 1]) continue;
      const aPrev = ((a + nAng - 1) % nAng) * nRho;
      const aNext = ((a + 1) % nAng) * nRho;
      if (v < acc[aPrev + r] || v < acc[aNext + r]) continue;
      peaks.push({ a, r, v });
    }
  }
  peaks.sort((p, q) => q.v - p.v);

  // 非極大值抑制，取最多 16 條主要直線候選
  const selected = [];
  for (const pk of peaks) {
    let dup = false;
    for (const s of selected) {
      let da = Math.abs(pk.a - s.a);
      if (da > 90) da = 180 - da;
      const dr = Math.abs(pk.r - s.r) * rhoStep;
      if (da <= 5 && dr <= 14) { dup = true; break; }
    }
    if (!dup) {
      selected.push(pk);
      if (selected.length >= 16) break;
    }
  }

  let removedCount = 0;
  const marginX = Math.round(W * 0.10);
  const marginY = Math.round(H * 0.10);

  for (const pk of selected) {
    const c = cosT[pk.a], s = sinT[pk.a];
    const rho = pk.r * rhoStep - diag;
    // 直線方程 x*c + y*s = rho，切線方向 (-s, c)，法線方向 (c, s)
    const tx = -s, ty = c;
    // 找直線與圖像矩形的交點區間
    const tVals = [];
    const x0 = rho * c, y0 = rho * s;
    if (Math.abs(tx) > 1e-6) {
      for (const bx of [0, W - 1]) {
        const t = (bx - x0) / tx;
        const y = y0 + t * ty;
        if (y >= -0.5 && y <= H - 0.5) tVals.push(t);
      }
    }
    if (Math.abs(ty) > 1e-6) {
      for (const by of [0, H - 1]) {
        const t = (by - y0) / ty;
        const x = x0 + t * tx;
        if (x >= -0.5 && x <= W - 0.5) tVals.push(t);
      }
    }
    if (tVals.length < 2) continue;
    const tMin = Math.min(...tVals), tMax = Math.max(...tVals);
    const len = Math.floor(tMax - tMin);
    if (len < minSide * 0.25) continue;

    const onLine = new Uint8Array(len + 1);
    const sidePos = new Uint8Array(len + 1);
    const sideNeg = new Uint8Array(len + 1);
    const farPos = new Uint8Array(len + 1);
    const farNeg = new Uint8Array(len + 1);
    for (let k = 0; k <= len; k++) {
      const px = x0 + (tMin + k) * tx;
      const py = y0 + (tMin + k) * ty;
      for (let off = -2; off <= 2; off++) {
        const xx = Math.round(px + off * c);
        const yy = Math.round(py + off * s);
        if (xx >= 0 && xx < W && yy >= 0 && yy < H && m[yy * W + xx]) { onLine[k] = 1; break; }
      }
      for (const off of [5, 6, 7]) {
        const xp = Math.round(px + off * c), yp = Math.round(py + off * s);
        if (xp >= 0 && xp < W && yp >= 0 && yp < H && m[yp * W + xp]) sidePos[k] = 1;
        const xn = Math.round(px - off * c), yn = Math.round(py - off * s);
        if (xn >= 0 && xn < W && yn >= 0 && yn < H && m[yn * W + xn]) sideNeg[k] = 1;
      }
      for (const off of [13, 15, 17]) {
        const xp = Math.round(px + off * c), yp = Math.round(py + off * s);
        if (xp >= 0 && xp < W && yp >= 0 && yp < H && m[yp * W + xp]) farPos[k] = 1;
        const xn = Math.round(px - off * c), yn = Math.round(py - off * s);
        if (xn >= 0 && xn < W && yn >= 0 && yn < H && m[yn * W + xn]) farNeg[k] = 1;
      }
    }

    // 找出沿直線上的連續區段（容許虛線間隙 <= 16px）
    let k = 0;
    while (k <= len) {
      if (!onLine[k]) { k++; continue; }
      const start = k;
      let end = k, gap = 0, active = 0, dashes = 1, inDash = true, shortDashes = 0, curDashLen = 0;
      for (let kk = k; kk <= len; kk++) {
        if (onLine[kk]) {
          active++;
          end = kk;
          if (!inDash) { dashes++; inDash = true; curDashLen = 1; }
          else curDashLen++;
          gap = 0;
        } else {
          if (inDash) {
            if (curDashLen >= 3 && curDashLen <= 32) shortDashes++;
            inDash = false;
            curDashLen = 0;
          }
          if (++gap > 16) break;
        }
      }
      if (inDash && curDashLen >= 3 && curDashLen <= 32) shortDashes++;
      const spanLen = end - start + 1;
      if (spanLen >= minSide * 0.25 && active >= minSide * 0.14) {
        const density = active / spanLen;
        // 統計與其他等高線的真實交叉數（兩側皆由 5px 延伸至 15px 以外，排除線上的細小文字字元）
        let crossings = 0;
        let lastCross = -100;
        let flankActive = 0;
        for (let kk = start + 2; kk <= end - 2; kk++) {
          if (onLine[kk] && (sidePos[kk] || sideNeg[kk])) flankActive++;
          if (onLine[kk] && sidePos[kk] && sideNeg[kk]) {
            let hasFarP = false, hasFarN = false;
            for (let dj = -6; dj <= 6; dj++) {
              const idx = kk + dj;
              if (idx < 0 || idx > len) continue;
              if (farPos[idx]) hasFarP = true;
              if (farNeg[idx]) hasFarN = true;
            }
            if (hasFarP && hasFarN && kk - lastCross >= 14) { crossings++; lastCross = kk; }
          }
        }
        const flankFrac = flankActive / Math.max(1, active);
        // 判斷是否位於畫面最外圍 10% 邊緣（傾斜紙邊／框線）
        const mid = (start + end) * 0.5;
        const mx = x0 + (tMin + mid) * tx;
        const my = y0 + (tMin + mid) * ty;
        const sx = x0 + (tMin + start) * tx, sy = y0 + (tMin + start) * ty;
        const ex = x0 + (tMin + end) * tx, ey = y0 + (tMin + end) * ty;
        const nearTop = sy < marginY && ey < marginY && my < marginY;
        const nearBot = sy > H - marginY && ey > H - marginY && my > H - marginY;
        const nearLeft = sx < marginX && ex < marginX && mx < marginX;
        const nearRight = sx > W - marginX && ex > W - marginX && mx > W - marginX;
        const isOuterBorder = (nearTop || nearBot || nearLeft || nearRight) && density > 0.45;
        const isCrossLine = crossings >= 2 && density > 0.48;
        // 虛線特徵：多段短劃（<= 22px）、兩側乾淨無字體高度雜訊（flankFrac < 0.16）
        const isDashedLine = shortDashes >= 5 && dashes >= 6 && density >= 0.22 && density <= 0.78 && flankFrac < 0.16;

        if (isOuterBorder || isCrossLine || isDashedLine) {
          for (let kk = Math.max(0, start - 2); kk <= Math.min(len, end + 2); kk++) {
            const px = x0 + (tMin + kk) * tx;
            const py = y0 + (tMin + kk) * ty;
            for (let off = -2; off <= 2; off++) {
              const xx = Math.round(px + off * c);
              const yy = Math.round(py + off * s);
              if (xx >= 0 && xx < W && yy >= 0 && yy < H) m[yy * W + xx] = 0;
            }
          }
          // 若為傾斜外框，清除外框外側的殘留桌面／紙邊雜訊
          if (isOuterBorder && spanLen >= minSide * 0.45) {
            if (nearTop) {
              frameBox.top = Math.max(frameBox.top, Math.round(Math.max(sy, ey)));
              for (let x = 0; x < W; x++) {
                const yLim = Math.round((rho - x * c) / (Math.abs(s) > 1e-4 ? s : 1));
                if (yLim >= 0 && yLim < marginY + 6) for (let y = 0; y <= yLim; y++) m[y * W + x] = 0;
              }
            } else if (nearBot) {
              frameBox.bottom = frameBox.bottom < 0 ? Math.round(Math.min(sy, ey)) : Math.min(frameBox.bottom, Math.round(Math.min(sy, ey)));
              for (let x = 0; x < W; x++) {
                const yLim = Math.round((rho - x * c) / (Math.abs(s) > 1e-4 ? s : 1));
                if (yLim >= H - marginY - 6 && yLim < H) for (let y = yLim; y < H; y++) m[y * W + x] = 0;
              }
            } else if (nearLeft) {
              frameBox.left = Math.max(frameBox.left, Math.round(Math.max(sx, ex)));
              for (let y = 0; y < H; y++) {
                const xLim = Math.round((rho - y * s) / (Math.abs(c) > 1e-4 ? c : 1));
                if (xLim >= 0 && xLim < marginX + 6) for (let x = 0; x <= xLim; x++) m[y * W + x] = 0;
              }
            } else if (nearRight) {
              frameBox.right = frameBox.right < 0 ? Math.round(Math.min(sx, ex)) : Math.min(frameBox.right, Math.round(Math.min(sx, ex)));
              for (let y = 0; y < H; y++) {
                const xLim = Math.round((rho - y * s) / (Math.abs(c) > 1e-4 ? c : 1));
                if (xLim >= W - marginX - 6 && xLim < W) for (let x = xLim; x < W; x++) m[y * W + x] = 0;
              }
            }
          }
          removedCount++;
        }
      }
      k = end + 1;
    }
  }
  frameBox.stripped += removedCount;
  return removedCount;
}

/** 步驟 3：從遮罩中自動偵測獨立文字字元（如 2,000 米）並聚合成文字框，輔助寬缺口接駁 */
function detectTextBlobs(m, W, H, minLen) {
  const L = Math.max(W, H);
  const { id, sizes, count } = label(W, H, (i) => m[i] === 1, true);
  const x0 = new Int32Array(count).fill(W);
  const y0 = new Int32Array(count).fill(H);
  const x1 = new Int32Array(count).fill(0);
  const y1 = new Int32Array(count).fill(0);
  for (let y = 0; y < H; y++) {
    const off = y * W;
    for (let x = 0; x < W; x++) {
      const c = id[off + x];
      if (c < 0) continue;
      if (x < x0[c]) x0[c] = x;
      if (y < y0[c]) y0[c] = y;
      if (x > x1[c]) x1[c] = x;
      if (y > y1[c]) y1[c] = y;
    }
  }
  const maxCharDim = Math.round(L * 0.045);
  const maxCharSize = Math.round(maxCharDim * maxCharDim * 0.85);
  const chars = [];
  for (let c = 0; c < count; c++) {
    const bw = x1[c] - x0[c] + 1;
    const bh = y1[c] - y0[c] + 1;
    if (sizes[c] < 6 || sizes[c] > maxCharSize) continue;
    if (bw > maxCharDim || bh > maxCharDim) continue;
    if (bw < 2 && bh < 4) continue;
    chars.push({ c, x0: x0[c], y0: y0[c], x1: x1[c], y1: y1[c], size: sizes[c] });
  }
  if (!chars.length) return [];

  // 水平聚合成字詞框（例如 "2", ",", "0", "0", "0", "米" → 單一框）
  const used = new Uint8Array(chars.length);
  const boxes = [];
  const gapX = Math.max(10, Math.round(L * 0.028));
  const gapY = Math.max(6, Math.round(L * 0.014));
  for (let i = 0; i < chars.length; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const grp = [chars[i]];
    let bx0 = chars[i].x0, by0 = chars[i].y0, bx1 = chars[i].x1, by1 = chars[i].y1;
    let grew = true;
    while (grew) {
      grew = false;
      for (let j = 0; j < chars.length; j++) {
        if (used[j]) continue;
        const ch = chars[j];
        const nearX = ch.x0 <= bx1 + gapX && ch.x1 >= bx0 - gapX;
        const nearY = ch.y0 <= by1 + gapY && ch.y1 >= by0 - gapY;
        if (nearX && nearY) {
          used[j] = 1;
          grp.push(ch);
          if (ch.x0 < bx0) bx0 = ch.x0;
          if (ch.y0 < by0) by0 = ch.y0;
          if (ch.x1 > bx1) bx1 = ch.x1;
          if (ch.y1 > by1) by1 = ch.y1;
          grew = true;
        }
      }
    }
    if (grp.length >= 2 && (bx1 - bx0) <= L * 0.25 && (by1 - by0) <= L * 0.08) {
      boxes.push({ x0: bx0, y0: by0, x1: bx1, y1: by1 });
      const cidSet = new Set(grp.map((g) => g.c));
      for (let y = by0; y <= by1; y++) {
        const off = y * W;
        for (let x = bx0; x <= bx1; x++) {
          if (cidSet.has(id[off + x])) m[off + x] = 0;
        }
      }
    }
  }
  return boxes;
}

/** 清除文字框區域內的線條，避免數字筆劃干擾拓撲與等高線 */
function maskTextBoxes(m, W, H, textBoxes) {
  if (!textBoxes || !textBoxes.length) return;
  for (const b of textBoxes) {
    const x0 = Math.max(0, Math.floor(b.x0 - 2));
    const y0 = Math.max(0, Math.floor(b.y0 - 2));
    const x1 = Math.min(W - 1, Math.ceil(b.x1 + 2));
    const y1 = Math.min(H - 1, Math.ceil(b.y1 + 2));
    for (let y = y0; y <= y1; y++) {
      const off = y * W;
      for (let x = x0; x <= x1; x++) m[off + x] = 0;
    }
  }
}

// Zhang–Suen 骨架化
function thin(src, W, H) {
  const im = new Uint8Array(src);
  let changed = true;
  const del = [];
  while (changed) {
    changed = false;
    for (let pass = 0; pass < 2; pass++) {
      del.length = 0;
      for (let y = 1; y < H - 1; y++) {
        for (let x = 1; x < W - 1; x++) {
          const i = y * W + x;
          if (!im[i]) continue;
          const p2 = im[i - W], p3 = im[i - W + 1], p4 = im[i + 1], p5 = im[i + W + 1];
          const p6 = im[i + W], p7 = im[i + W - 1], p8 = im[i - 1], p9 = im[i - W - 1];
          const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (B < 2 || B > 6) continue;
          const A = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6) + (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2);
          if (A !== 1) continue;
          if (pass === 0) { if (p2 && p4 && p6) continue; if (p4 && p6 && p8) continue; }
          else { if (p2 && p4 && p8) continue; if (p2 && p6 && p8) continue; }
          del.push(i);
        }
      }
      for (const i of del) im[i] = 0;
      if (del.length) changed = true;
    }
  }
  return im;
}

function nbCount(sk, W, H, i) {
  const x = i % W, y = (i / W) | 0;
  let c = 0;
  for (let dy = -1; dy <= 1; dy++) {
    const yy = y + dy; if (yy < 0 || yy >= H) continue;
    for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const xx = x + dx; if (xx < 0 || xx >= W) continue;
      c += sk[yy * W + xx];
    }
  }
  return c;
}

/** 只剪除連在分叉點上的短毛刺，保留真實的開放等高線端點及邊界像素 */
function pruneSpurs(sk, W, H, maxLen = 6) {
  const tips = [];
  for (let y = 3; y < H - 3; y++) {
    for (let x = 3; x < W - 3; x++) {
      const i = y * W + x;
      if (sk[i] && nbCount(sk, W, H, i) === 1) tips.push(i);
    }
  }
  const kill = [];
  for (const start of tips) {
    const path = [start];
    let prev = -1, cur = start, hitJunction = false;
    for (let step = 0; step < maxLen; step++) {
      const x = cur % W, y = (cur / W) | 0;
      if (x < 3 || y < 3 || x >= W - 3 || y >= H - 3) break;
      const nbs = [];
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy; if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const xx = x + dx; if (xx < 0 || xx >= W) continue;
          const k = yy * W + xx;
          if (sk[k] && k !== prev) nbs.push(k);
        }
      }
      if (nbs.length >= 2) { hitJunction = true; break; }
      if (nbs.length === 0) break;
      const next = nbs[0];
      if (nbCount(sk, W, H, next) >= 3) { hitJunction = true; break; }
      prev = cur; cur = next; path.push(cur);
    }
    if (hitJunction) {
      for (const p of path) kill.push(p);
    }
  }
  for (const i of kill) sk[i] = 0;
}

function endpoints(sk, W, H) {
  const out = [];
  for (let i = 0; i < sk.length; i++) {
    if (!sk[i]) continue;
    const x = i % W, y = (i / W) | 0;
    if (x === 0 || y === 0 || x === W - 1 || y === H - 1) continue;
    const p2 = sk[i - W], p3 = sk[i - W + 1], p4 = sk[i + 1], p5 = sk[i + W + 1];
    const p6 = sk[i + W], p7 = sk[i + W - 1], p8 = sk[i - 1], p9 = sk[i - W - 1];
    const B = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
    const A = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6) + (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2);
    if (B < 1 || B > 2 || A !== 1) continue;
    // 沿骨架往回走，求線端切線方向
    const path = new Set([i]);
    let cur = i;
    for (let s = 0; s < 14; s++) {
      const cx = cur % W, cy = (cur / W) | 0;
      let next = -1;
      for (let dy = -1; dy <= 1 && next < 0; dy++) {
        const yy = cy + dy; if (yy < 0 || yy >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = cx + dx; if (xx < 0 || xx >= W) continue;
          const k = yy * W + xx;
          if (sk[k] && !path.has(k)) { next = k; break; }
        }
      }
      if (next < 0) break;
      path.add(next); cur = next;
    }
    const dx = x - (cur % W), dy = y - ((cur / W) | 0);
    const len = Math.hypot(dx, dy) || 1;
    out.push({ i, x, y, dx: dx / len, dy: dy / len });
  }
  return out;
}

function drawLine(m, W, H, x0, y0, x1, y1, rad = 1.2) {
  const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, y1 - y0)));
  const r = Math.ceil(rad);
  for (let s = 0; s <= steps; s++) {
    const px = x0 + ((x1 - x0) * s) / steps, py = y0 + ((y1 - y0) * s) / steps;
    for (let yy = Math.round(py) - r; yy <= Math.round(py) + r; yy++) {
      if (yy < 0 || yy >= H) continue;
      for (let xx = Math.round(px) - r; xx <= Math.round(px) + r; xx++) {
        if (xx < 0 || xx >= W) continue;
        if ((xx - px) ** 2 + (yy - py) ** 2 <= rad * rad) m[yy * W + xx] = 1;
      }
    }
  }
}

/** 繪製平滑二次貝茲曲線接駁（適用於略帶彎曲的 U 形文字缺口） */
function drawQuad(m, W, H, x0, y0, cx, cy, x1, y1, rad = 1.2) {
  const approxLen = Math.hypot(cx - x0, cy - y0) + Math.hypot(x1 - cx, y1 - cy);
  const steps = Math.max(2, Math.ceil(approxLen));
  const r = Math.ceil(rad);
  for (let s = 0; s <= steps; s++) {
    const t = s / steps, u = 1 - t;
    const px = u * u * x0 + 2 * u * t * cx + t * t * x1;
    const py = u * u * y0 + 2 * u * t * cy + t * t * y1;
    for (let yy = Math.round(py) - r; yy <= Math.round(py) + r; yy++) {
      if (yy < 0 || yy >= H) continue;
      for (let xx = Math.round(px) - r; xx <= Math.round(px) + r; xx++) {
        if (xx < 0 || xx >= W) continue;
        if ((xx - px) ** 2 + (yy - py) ** 2 <= rad * rad) m[yy * W + xx] = 1;
      }
    }
  }
}

function quadControlPoint(A, B) {
  const vx = B.x - A.x, vy = B.y - A.y, d = Math.hypot(vx, vy);
  const det = A.dx * (-B.dy) - A.dy * (-B.dx);
  if (Math.abs(det) > 0.15) {
    const s = (vx * (-B.dy) - vy * (-B.dx)) / det;
    const t = (A.dx * vy - A.dy * vx) / det;
    if (s > 0 && t > 0 && s < d * 0.85 && t < d * 0.85) {
      return { cx: A.x + A.dx * s, cy: A.y + A.dy * s };
    }
  }
  return { cx: (A.x + B.x) * 0.5, cy: (A.y + B.y) * 0.5 };
}

function curveHitsMask(m, W, H, x0, y0, cx, cy, x1, y1, compId, compSizes, minLen, cidA, cidB) {
  const approxLen = Math.hypot(cx - x0, cy - y0) + Math.hypot(x1 - cx, y1 - cy);
  if (approxLen < 16) return false;
  const steps = Math.max(8, Math.ceil(approxLen));
  for (let s = 1; s < steps; s++) {
    const t = s / steps, u = 1 - t;
    const fx = u * u * x0 + 2 * u * t * cx + t * t * x1;
    const fy = u * u * y0 + 2 * u * t * cy + t * t * y1;
    const d0 = (fx - x0) ** 2 + (fy - y0) ** 2;
    const d1 = (fx - x1) ** 2 + (fy - y1) ** 2;
    if (d0 <= 49 || d1 <= 49) continue;
    const px = Math.round(fx);
    const py = Math.round(fy);
    if (px < 0 || px >= W || py < 0 || py >= H) continue;
    const idx = py * W + px;
    if (!m[idx]) continue;
    if (compId && compSizes) {
      const cid = compId[idx];
      if (cid >= 0 && compSizes[cid] < minLen) continue;
      if ((cid === cidA || cid === cidB) && (d0 <= 256 || d1 <= 256)) continue;
    }
    return true;
  }
  return false;
}

function curveIntersectsBox(x0, y0, cx, cy, x1, y1, b, pad = 12) {
  const bx0 = b.x0 - pad, by0 = b.y0 - pad, bx1 = b.x1 + pad, by1 = b.y1 + pad;
  for (let t = 0.15; t <= 0.85; t += 0.14) {
    const u = 1 - t;
    const px = u * u * x0 + 2 * u * t * cx + t * t * x1;
    const py = u * u * y0 + 2 * u * t * cy + t * t * y1;
    if (px >= bx0 && px <= bx1 && py >= by0 && py <= by1) return true;
  }
  return false;
}

// 接駁斷線（支援短缺口優先修補、寬文字缺口曲線接駁，且保證不橫跨其他等高線）
function bridge(m, eps, W, H, R, textBoxes = [], frameBox = null, shortOnly = false, minLen = 25) {
  const pts = eps.filter((e) => e.x > 0 && e.y > 0 && e.x < W - 1 && e.y < H - 1);
  const L = Math.max(W, H);
  const Rtext = shortOnly ? R : Math.round(L * 0.26);
  const compInfo = label(W, H, (i) => m[i] === 1, true);
  const cand = [];
  for (let a = 0; a < pts.length; a++) {
    for (let b = a + 1; b < pts.length; b++) {
      const A = pts[a], B = pts[b];
      const vx = B.x - A.x, vy = B.y - A.y, d = Math.hypot(vx, vy);
      if (d < 1 || d > Rtext) continue;
      const ux = vx / d, uy = vy / d;
      const a1 = A.dx * ux + A.dy * uy, a2 = -(B.dx * ux + B.dy * uy);
      if (shortOnly) {
        if (a1 < 0.45 || a2 < 0.45) continue;
      } else {
        if (a1 < 0.25 || a2 < 0.25) continue;
        if (d > R && (a1 + a2) < 0.85) continue;
      }
      const { cx, cy } = quadControlPoint(A, B);
      if (!shortOnly && d > R) {
        let hitsText = false;
        if (textBoxes && textBoxes.length) {
          for (const tb of textBoxes) {
            if (curveIntersectsBox(A.x, A.y, cx, cy, B.x, B.y, tb, 16)) { hitsText = true; break; }
          }
        }
        if (!hitsText && !(d <= L * 0.16 && a1 > 0.70 && a2 > 0.70)) continue;
      }
      const cidA = compInfo.id[A.i], cidB = compInfo.id[B.i];
      if (d >= 16 && curveHitsMask(m, W, H, A.x, A.y, cx, cy, B.x, B.y, compInfo.id, compInfo.sizes, minLen, cidA, cidB)) continue;
      cand.push({ a, b, cx, cy, cost: d * (3 - a1 - a2) });
    }
  }
  cand.sort((p, q) => p.cost - q.cost);
  const used = new Uint8Array(pts.length);
  let nb = 0;
  for (const c of cand) {
    if (used[c.a] || used[c.b]) continue;
    const A = pts[c.a], B = pts[c.b];
    const cidA = compInfo.id[A.i], cidB = compInfo.id[B.i];
    if (Math.hypot(B.x - A.x, B.y - A.y) >= 16 && curveHitsMask(m, W, H, A.x, A.y, c.cx, c.cy, B.x, B.y, compInfo.id, compInfo.sizes, minLen, cidA, cidB)) continue;
    used[c.a] = used[c.b] = 1;
    drawQuad(m, W, H, A.x, A.y, c.cx, c.cy, B.x, B.y, 1.3);
    nb++;
  }
  if (shortOnly) return nb;
  // 未能配對、但接近地圖邊界或已移除外框線的線端 → 朝外側延伸至邊界
  const maxExt = R * 0.55;
  for (let k = 0; k < pts.length; k++) {
    if (used[k]) continue;
    const e = pts[k];
    let t = Infinity;
    if (e.dx > 0.2) t = Math.min(t, (W - 1 - e.x) / e.dx);
    if (e.dx < -0.2) t = Math.min(t, -e.x / e.dx);
    if (e.dy > 0.2) t = Math.min(t, (H - 1 - e.y) / e.dy);
    if (e.dy < -0.2) t = Math.min(t, -e.y / e.dy);
    const nearFrame = frameBox && (
      (frameBox.top >= 0 && e.y - frameBox.top <= 16 && e.dy < -0.25) ||
      (frameBox.bottom >= 0 && frameBox.bottom - e.y <= 16 && e.dy > 0.25) ||
      (frameBox.left >= 0 && e.x - frameBox.left <= 16 && e.dx < -0.25) ||
      (frameBox.right >= 0 && frameBox.right - e.x <= 16 && e.dx > 0.25)
    );
    if (t < maxExt || (nearFrame && t < Rtext * 0.5)) {
      drawLine(m, W, H, e.x, e.y, Math.max(0, Math.min(W - 1, e.x + e.dx * (t + 1))), Math.max(0, Math.min(H - 1, e.y + e.dy * (t + 1))), 1.2);
    }
  }
  return nb;
}

function distanceTransform(m, W, H) {
  const n = W * H, d = new Float32Array(n);
  for (let i = 0; i < n; i++) d[i] = m[i] ? 0 : 1e9;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x; let v = d[i];
    if (x > 0) v = Math.min(v, d[i - 1] + 1);
    if (y > 0) { v = Math.min(v, d[i - W] + 1); if (x > 0) v = Math.min(v, d[i - W - 1] + 1.414); if (x < W - 1) v = Math.min(v, d[i - W + 1] + 1.414); }
    d[i] = v;
  }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
    const i = y * W + x; let v = d[i];
    if (x < W - 1) v = Math.min(v, d[i + 1] + 1);
    if (y < H - 1) { v = Math.min(v, d[i + W] + 1); if (x < W - 1) v = Math.min(v, d[i + W + 1] + 1.414); if (x > 0) v = Math.min(v, d[i + W - 1] + 1.414); }
    d[i] = v;
  }
  return d;
}

function median(a) {
  if (!a.length) return 0;
  const s = [...a].sort((p, q) => p - q);
  const k = s.length >> 1;
  return s.length % 2 ? s[k] : (s[k - 1] + s[k]) / 2;
}

const IV_CANDIDATES = [5, 10, 20, 25, 40, 50, 100, 200, 250, 500, 1000, 1, 2, 2.5, 15, 30];

/**
 * @param {object} opt
 *  W, H, mask(Uint8Array 1=線), labels:[{x,y,value,kind:'contour'|'spot'}],
 *  textBoxes?:[{x0,y0,x1,y1}], interval(數字或 null＝自動), fallbackInterval, forceSign(null|1|-1)
 */
export function autoInterpret(opt) {
  const { W, H } = opt, n = W * H, L = Math.max(W, H);
  const m = new Uint8Array(opt.mask);
  const minLen = Math.max(25, Math.round(L / 35));

  // 1. 移除外框線、OCR 文字框、傾斜剖面線（H1-H2）與虛線投影線
  const frameBox = stripFramesAndGrid(m, W, H);
  maskTextBoxes(m, W, H, opt.textBoxes);
  stripTiltedStraightLines(m, W, H, frameBox);

  // 2. 第一輪短缺口修補（只對長度 >= minLen 的真實等高線修補 4..18px 小缺口，不把相鄰文字字元連起來）
  const preLines = label(W, H, (i) => m[i] === 1, true);
  const sk1 = thin(m, W, H);
  pruneSpurs(sk1, W, H, 6);
  const eps1 = endpoints(sk1, W, H).filter((e) => {
    const cid = preLines.id[e.i];
    return cid >= 0 && preLines.sizes[cid] >= minLen;
  });
  const nShortBridges = bridge(m, eps1, W, H, Math.max(18, Math.round(L / 40)), [], frameBox, true, minLen);

  // 3. 自動偵測其餘未標記的細小文字群（如「米」、「H1」），清除並記錄為文字框
  const autoTextBoxes = detectTextBlobs(m, W, H, minLen);
  const allTextBoxes = [...(opt.textBoxes || []), ...autoTextBoxes];
  removeSmall(m, W, H, minLen);

  // 4. 第二輪骨架化與寬文字缺口曲線接駁（如「2,000 米」、「1,500 米」）
  const sk = thin(m, W, H);
  pruneSpurs(sk, W, H, 6);
  const eps = endpoints(sk, W, H);
  const nBridges = nShortBridges + bridge(m, eps, W, H, Math.round(L / 18), allTextBoxes, frameBox, false, minLen);

  // 3. 等高線（8 連通）
  const lines = label(W, H, (i) => m[i] === 1, true);
  for (let i = 0; i < n; i++) {
    const l = lines.id[i];
    if (l >= 0 && lines.sizes[l] < minLen) { m[i] = 0; lines.id[i] = -1; }
  }
  const lid = lines.id, nL = lines.count, lsize = lines.sizes;

  // 4. 區域（4 連通）
  const regs = label(W, H, (i) => m[i] === 0, false);
  const rid = regs.id, nR = regs.count, rsize = regs.sizes;
  const minReg = Math.max(40, Math.round(n * 0.0003));
  const border = new Int32Array(nR);
  for (let x = 0; x < W; x++) { for (const y of [0, H - 1]) { const r = rid[y * W + x]; if (r >= 0) border[r]++; } }
  for (let y = 0; y < H; y++) { for (const x of [0, W - 1]) { const r = rid[y * W + x]; if (r >= 0) border[r]++; } }
  const validR = (r) => rsize[r] >= minReg;

  // 區域–等高線相鄰關係
  const adj = new Map();
  for (let i = 0; i < n; i++) {
    const l = lid[i];
    if (l < 0) continue;
    const x = i % W, y = (i / W) | 0;
    if (x > 0 && !m[i - 1] && validR(rid[i - 1])) { const k = l * nR + rid[i - 1]; adj.set(k, (adj.get(k) || 0) + 1); }
    if (x < W - 1 && !m[i + 1] && validR(rid[i + 1])) { const k = l * nR + rid[i + 1]; adj.set(k, (adj.get(k) || 0) + 1); }
    if (y > 0 && !m[i - W] && validR(rid[i - W])) { const k = l * nR + rid[i - W]; adj.set(k, (adj.get(k) || 0) + 1); }
    if (y < H - 1 && !m[i + W] && validR(rid[i + W])) { const k = l * nR + rid[i + W]; adj.set(k, (adj.get(k) || 0) + 1); }
  }
  const lineRegs = Array.from({ length: nL }, () => []);
  const regLines = Array.from({ length: nR }, () => []);
  for (const [key, c] of adj) {
    if (c < 3) continue;
    const l = Math.floor(key / nR), r = key % nR;
    lineRegs[l].push(r); regLines[r].push(l);
  }

  // 忽略不分割區域的短懸空線段（例如比例尺橫框、指北針、孤立數字或邊角殘留線段）
  const dividingCount = lineRegs.filter((rs) => rs.length >= 2).length;
  if (dividingCount >= 2) {
    const maxDangle = Math.round(L * 0.45);
    for (let l = 0; l < nL; l++) {
      if (lineRegs[l].length < 2 && lsize[l] < maxDangle) {
        for (const r of lineRegs[l]) {
          const idx = regLines[r].indexOf(l);
          if (idx >= 0) regLines[r].splice(idx, 1);
        }
        lineRegs[l] = [];
      }
    }
  }

  const regionOrder = [];
  for (let r = 0; r < nR; r++) if (validR(r) && regLines[r].length) regionOrder.push(r);
  regionOrder.sort((a, b) => border[b] - border[a] || rsize[b] - rsize[a]);

  // 等高線–區域二分圖上的最短路徑
  function contourShortestPath(lStart, lEnd, maxDist = 1000) {
    if (lStart === lEnd) return { d: 0, pathL: [lStart], pathR: [] };
    const dist = new Int32Array(nL).fill(-1);
    const prevL = new Int32Array(nL).fill(-1);
    const prevR = new Int32Array(nL).fill(-1);
    const q = [lStart];
    dist[lStart] = 0;
    let found = false;
    while (q.length) {
      const l = q.shift();
      if (dist[l] >= maxDist) continue;
      for (const r of lineRegs[l]) {
        for (const l2 of regLines[r]) {
          if (dist[l2] >= 0) continue;
          dist[l2] = dist[l] + 1;
          prevL[l2] = l;
          prevR[l2] = r;
          if (l2 === lEnd) { found = true; break; }
          q.push(l2);
        }
        if (found) break;
      }
      if (found) break;
    }
    if (!found) return null;
    const pathL = [];
    const pathR = [];
    let cur = lEnd;
    while (cur !== lStart) {
      pathL.push(cur);
      pathR.push(prevR[cur]);
      cur = prevL[cur];
    }
    pathL.push(lStart);
    pathL.reverse();
    pathR.reverse();
    return { d: pathL.length - 1, pathL, pathR };
  }

  function isEnclosedBehind(l, r) {
    const startRegs = lineRegs[l].filter((x) => x !== r);
    if (!startRegs.length) return false;
    const visR = new Set([r]);
    const q = [];
    for (const sr of startRegs) {
      if (border[sr] > 0) return false;
      visR.add(sr);
      q.push(sr);
    }
    while (q.length) {
      const cur = q.shift();
      if (border[cur] > 0) return false;
      for (const ll of regLines[cur]) {
        if (ll === l) continue;
        for (const rr of lineRegs[ll]) {
          if (visR.has(rr)) continue;
          if (border[rr] > 0) return false;
          visR.add(rr);
          q.push(rr);
        }
      }
    }
    return true;
  }

  function bfsFrom(root, startRegs) {
    const dL = new Int32Array(nL).fill(UNV), dR = new Int32Array(nR).fill(UNV);
    const cL = new Int32Array(nL).fill(-1), cR = new Int32Array(nR).fill(-1);
    let comp = 0;
    const seeds = startRegs || [root, ...regionOrder];
    for (const r0 of seeds) {
      if (r0 == null || r0 < 0 || dR[r0] !== UNV) continue;
      const q = [r0]; dR[r0] = 0; cR[r0] = comp;
      while (q.length) {
        const r = q.shift();
        for (const l of regLines[r]) {
          if (dL[l] !== UNV) continue;
          dL[l] = dR[r] + 1; cL[l] = comp;
          for (const r2 of lineRegs[l]) {
            if (dR[r2] !== UNV) continue;
            dR[r2] = dL[l]; cR[r2] = comp; q.push(r2);
          }
        }
      }
      comp++;
    }
    return { dL, dR, cL, cR, nComp: comp };
  }

  // 讀到的數字 → 對應最近的等高線
  const Rl = Math.round(L / 16);
  const labs = [];
  const spotsIn = [];
  for (const lb of opt.labels || []) {
    const cx = Math.round(lb.x), cy = Math.round(lb.y);
    let best = -1, bd = Infinity;
    for (let y = Math.max(0, cy - Rl); y <= Math.min(H - 1, cy + Rl); y++) {
      for (let x = Math.max(0, cx - Rl); x <= Math.min(W - 1, cx + Rl); x++) {
        const i = y * W + x;
        if (lid[i] < 0 || !lineRegs[lid[i]].length) continue;
        const d = (x - lb.x) ** 2 + (y - lb.y) ** 2;
        if (d < bd) { bd = d; best = i; }
      }
    }
    const rec = { ...lb, line: best >= 0 ? lid[best] : -1, dist: Math.sqrt(bd), status: 'unused' };
    // 排除疑似角落比例尺的孤立 "0"
    const inCorner = (lb.y > H * 0.78 || lb.y < H * 0.12) && (lb.x > W * 0.65 || lb.x < W * 0.35);
    if (lb.value === 0 && inCorner && rec.dist > Rl * 0.25) continue;
    if (lb.kind === 'spot' || best < 0 || rec.dist > Rl * 0.65) spotsIn.push(rec);
    else labs.push(rec);
  }

  // 依每條等高線聚集讀到的中位數
  const byLine = new Map();
  for (const lb of labs) {
    if (!byLine.has(lb.line)) byLine.set(lb.line, []);
    byLine.get(lb.line).push(lb.value);
  }
  const lv = new Map([...byLine].map(([l, a]) => [l, median(a)]));
  const labeledLines = [...lv.keys()];

  // 等高距推斷
  let iv = opt.interval || null;
  let ivSource = opt.interval ? 'ai' : 'setting';
  if (!iv) {
    const pairs = [];
    for (let a = 0; a < labeledLines.length; a++) {
      for (let b = a + 1; b < labeledLines.length; b++) {
        const la = labeledLines[a], lb = labeledLines[b];
        const sp = contourShortestPath(la, lb, 6);
        if (sp && sp.d > 0) pairs.push({ v1: lv.get(la), v2: lv.get(lb), d: sp.d });
      }
    }
    if (pairs.length) {
      let bestIv = null, bestScore = -Infinity;
      for (const cand of IV_CANDIDATES) {
        let score = 0;
        let hasPosMatch = false;
        for (const p of pairs) {
          const diff = Math.abs(p.v1 - p.v2);
          if (diff === 0) continue;
          const q = diff / cand;
          const isInt = Math.abs(q - Math.round(q)) < 0.05;
          if (!isInt) score -= 2;
          else if (p.d === 1 && Math.round(q) === 1) { score += 3; hasPosMatch = true; }
          else if (Math.round(q) <= p.d) { score += 2; hasPosMatch = true; }
          else score -= 2;
        }
        if (hasPosMatch && (score > bestScore || (score === bestScore && cand > bestIv))) {
          bestScore = score;
          bestIv = cand;
        }
      }
      if (bestIv != null && bestScore > 0) {
        iv = bestIv;
        ivSource = 'labels';
      }
    }
    if (!iv) iv = opt.fallbackInterval || 20;
  }

  // 離群值過濾
  const lineLevelRaw = new Map();
  for (const [l, val] of lv) {
    const q = val / iv;
    if (Math.abs(q - Math.round(q)) <= 0.2) lineLevelRaw.set(l, Math.round(q));
  }
  const rawKnown = [...lineLevelRaw.keys()];
  const compatVotes = new Map(rawKnown.map((l) => [l, 0]));
  const pairDistCache = new Map();
  const getSP = (a, b) => {
    const key = a < b ? `${a},${b}` : `${b},${a}`;
    if (pairDistCache.has(key)) {
      const cached = pairDistCache.get(key);
      if (!cached || a < b) return cached;
      return { d: cached.d, pathL: [...cached.pathL].reverse(), pathR: [...cached.pathR].reverse() };
    }
    const sp = a < b ? contourShortestPath(a, b) : contourShortestPath(b, a);
    pairDistCache.set(key, sp);
    if (!sp || a < b) return sp;
    return { d: sp.d, pathL: [...sp.pathL].reverse(), pathR: [...sp.pathR].reverse() };
  };
  for (let a = 0; a < rawKnown.length; a++) {
    for (let b = a + 1; b < rawKnown.length; b++) {
      const la = rawKnown[a], lb = rawKnown[b];
      const sp = getSP(la, lb);
      if (!sp) continue;
      if (Math.abs(lineLevelRaw.get(la) - lineLevelRaw.get(lb)) <= sp.d) {
        compatVotes.set(la, compatVotes.get(la) + 1);
        compatVotes.set(lb, compatVotes.get(lb) + 1);
      }
    }
  }
  let maxVotes = 0;
  for (const v of compatVotes.values()) if (v > maxVotes) maxVotes = v;
  const knownLines = rawKnown.length >= 3 && maxVotes > 0
    ? rawKnown.filter((l) => compatVotes.get(l) >= maxVotes * 0.5)
    : rawKnown;

  // 建立高度解
  const hL = new Float64Array(nL).fill(NaN);
  const kR = new Int32Array(nR).fill(UNV);
  const enteredFrom = new Int32Array(nR).fill(UNV);
  const eL = new Int32Array(nL).fill(UNV);

  const spotAtReg = new Map();
  for (const sp of spotsIn) {
    const sx = Math.max(0, Math.min(W - 1, Math.round(sp.x)));
    const sy = Math.max(0, Math.min(H - 1, Math.round(sp.y)));
    const r = rid[sy * W + sx];
    if (r >= 0) {
      if (!spotAtReg.has(r)) spotAtReg.set(r, []);
      spotAtReg.get(r).push(sp.value);
    }
  }

  let usedIVT = false;
  let relative = false;
  let solvedSign = opt.forceSign || 1;

  if (knownLines.length >= 2) {
    usedIVT = true;
    for (const l of knownLines) eL[l] = lineLevelRaw.get(l);

    for (let a = 0; a < knownLines.length; a++) {
      for (let b = a + 1; b < knownLines.length; b++) {
        const la = knownLines[a], lb = knownLines[b];
        const sp = getSP(la, lb);
        if (!sp || sp.d <= 0) continue;
        const diff = eL[lb] - eL[la];
        if (Math.abs(diff) !== sp.d) continue;
        const step = diff > 0 ? 1 : -1;
        for (let t = 1; t < sp.pathL.length; t++) {
          const lp = sp.pathL[t - 1], lc = sp.pathL[t], rr = sp.pathR[t - 1];
          if (eL[lc] === UNV) eL[lc] = eL[la] + t * step;
          if (kR[rr] === UNV) {
            kR[rr] = Math.min(eL[lp], eL[lc]);
            enteredFrom[rr] = eL[lp];
          }
        }
      }
    }

    const resolveSameRegion = (allowFallback) => {
      let changed = false;
      for (const r of regionOrder) {
        if (kR[r] !== UNV) continue;
        const assigned = regLines[r].filter((l) => eL[l] !== UNV);
        if (assigned.length < 2) continue;
        let mn = Infinity, mx = -Infinity;
        for (const l of assigned) { if (eL[l] < mn) mn = eL[l]; if (eL[l] > mx) mx = eL[l]; }
        if (mx - mn === 1) {
          kR[r] = mn;
          enteredFrom[r] = mn;
          changed = true;
        } else if (mx === mn) {
          const e = mn;
          let decided = false;
          for (const l of assigned) {
            for (const r2 of lineRegs[l]) {
              if (r2 !== r && kR[r2] !== UNV) {
                kR[r] = kR[r2] === e ? e - 1 : e;
                enteredFrom[r] = e;
                decided = true;
                changed = true;
                break;
              }
            }
            if (decided) break;
          }
          if (!decided && spotAtReg.has(r)) {
            const spMed = median(spotAtReg.get(r));
            kR[r] = spMed > e * iv ? e : e - 1;
            enteredFrom[r] = e;
            changed = true;
          } else if (!decided && allowFallback) {
            kR[r] = border[r] > 0 ? e - 1 : e;
            enteredFrom[r] = e;
            changed = true;
          }
        }
      }
      return changed;
    };

    let progress = true;
    while (progress) {
      progress = false;
      if (resolveSameRegion(false)) progress = true;

      for (let l = 0; l < nL; l++) {
        if (eL[l] === UNV) continue;
        let knownSide = -1;
        for (const r of lineRegs[l]) if (kR[r] !== UNV) { knownSide = r; break; }
        if (knownSide < 0) continue;
        const otherBand = kR[knownSide] === eL[l] - 1 ? eL[l] : eL[l] - 1;
        for (const r of lineRegs[l]) {
          if (kR[r] === UNV) {
            kR[r] = otherBand;
            enteredFrom[r] = eL[l];
            progress = true;
          }
        }
      }

      for (const r of regionOrder) {
        if (kR[r] === UNV) continue;
        let eIn = enteredFrom[r];
        if (eIn === UNV) {
          for (const l of regLines[r]) if (eL[l] !== UNV) { eIn = eL[l]; break; }
        }
        if (eIn === UNV) continue;
        for (const l2 of regLines[r]) {
          if (eL[l2] !== UNV) continue;
          if (border[r] > 0 && isEnclosedBehind(l2, r)) {
            eL[l2] = kR[r] + 1;
          } else {
            eL[l2] = eIn === kR[r] ? kR[r] + 1 : kR[r];
          }
          progress = true;
        }
      }

      if (!progress && resolveSameRegion(true)) progress = true;
    }

    for (let l = 0; l < nL; l++) if (eL[l] !== UNV) hL[l] = eL[l] * iv;

    const unresolvedRegions = regionOrder.filter((r) => kR[r] === UNV);
    if (unresolvedRegions.length) {
      const solvedVals = [];
      for (let l = 0; l < nL; l++) if (hL[l] === hL[l]) solvedVals.push(hL[l]);
      const fallbackBase = solvedVals.length ? Math.min(...solvedVals) - iv : 0;
      const B = bfsFrom(null, unresolvedRegions);
      for (let l = 0; l < nL; l++) {
        if (hL[l] !== hL[l] && B.dL[l] !== UNV) {
          eL[l] = Math.round(fallbackBase / iv) + B.dL[l];
          hL[l] = eL[l] * iv;
        }
      }
      for (const r of unresolvedRegions) {
        if (kR[r] === UNV && B.dR[r] !== UNV) {
          kR[r] = Math.round(fallbackBase / iv) + B.dR[r];
        }
      }
    }

    if (opt.forceSign === -1) {
      let mn = Infinity, mx = -Infinity;
      for (let l = 0; l < nL; l++) if (hL[l] === hL[l]) { mn = Math.min(mn, hL[l]); mx = Math.max(mx, hL[l]); }
      if (mn < Infinity) {
        const sum = mn + mx;
        const sumE = Math.round(sum / iv);
        for (let l = 0; l < nL; l++) {
          if (hL[l] === hL[l]) { hL[l] = sum - hL[l]; eL[l] = Math.round(hL[l] / iv); }
        }
        for (let r = 0; r < nR; r++) {
          if (kR[r] !== UNV) kR[r] = sumE - kR[r] - 1;
        }
      }
    }
  } else {
    const sign = opt.forceSign || 1;
    solvedSign = sign;
    const leaves = regionOrder.filter((r) => regLines[r].length === 1 && border[r] > 0);
    const root = leaves.length && !knownLines.length ? leaves[0] : regionOrder[0];
    if (root != null) {
      const B = bfsFrom(root);
      let baseE = 0;
      if (knownLines.length === 1) {
        const l0 = knownLines[0];
        baseE = lineLevelRaw.get(l0) - sign * B.dL[l0];
      } else {
        relative = true;
      }
      for (let l = 0; l < nL; l++) {
        if (B.dL[l] !== UNV) {
          eL[l] = baseE + sign * B.dL[l];
          hL[l] = eL[l] * iv;
        }
      }
      if (relative) {
        let mn = Infinity;
        for (let l = 0; l < nL; l++) if (hL[l] === hL[l]) mn = Math.min(mn, hL[l]);
        const offE = mn === Infinity ? 0 : 1 - Math.round(mn / iv);
        baseE += offE;
        for (let l = 0; l < nL; l++) {
          if (hL[l] === hL[l]) { eL[l] += offE; hL[l] = eL[l] * iv; }
        }
      }
      for (let r = 0; r < nR; r++) {
        if (B.dR[r] !== UNV) kR[r] = sign > 0 ? baseE + B.dR[r] : baseE - B.dR[r] - 1;
      }
    }
  }

  // 建立回傳結構
  const lineHeights = new Float32Array(n).fill(NaN);
  const distinctContourHeights = new Set();
  for (let l = 0; l < nL; l++) if (hL[l] === hL[l]) distinctContourHeights.add(hL[l]);

  const result = {
    lineHeights, spots: [], anchors: [], readLabels: [...labs, ...spotsIn], mask: m,
    interval: iv, ivSource, sign: solvedSign, nLines: 0, nBridges,
    relative, usedLabels: 0, usedIVT, strippedFrames: frameBox.stripped,
    distinctContourCount: distinctContourHeights.size,
  };

  for (const lb of labs) {
    const h = lb.line >= 0 ? hL[lb.line] : NaN;
    lb.status = h === h && Math.abs(h - lb.value) <= iv * 0.3 ? 'used' : 'ignored';
    if (lb.status === 'used') result.usedLabels++;
  }

  const pick = new Int32Array(nL).fill(-1), cnt = new Int32Array(nL);
  for (let i = 0; i < n; i++) {
    const l = lid[i];
    if (l < 0) continue;
    const h = hL[l];
    if (h !== h) continue;
    lineHeights[i] = h;
    if (++cnt[l] === (lsize[l] >> 1)) pick[l] = i;
  }
  const ls = [];
  for (let l = 0; l < nL; l++) {
    if (hL[l] === hL[l]) {
      result.nLines++;
      if (pick[l] >= 0 && lsize[l] >= minLen * 2) ls.push(l);
    }
  }
  ls.sort((a, b) => lsize[b] - lsize[a]);
  for (const l of ls.slice(0, 80)) result.anchors.push({ x: pick[l] % W, y: (pick[l] / W) | 0, h: hL[l] });

  // 山頂／台地高度點：優先採用讀到的高度點；只有在至少有 2 個不同等高線高度時才補圓滑自動山頂
  const dt = distanceTransform(m, W, H);
  const far = new Float32Array(nR).fill(-1), farI = new Int32Array(nR).fill(-1);
  for (let i = 0; i < n; i++) {
    const r = rid[i];
    if (r >= 0 && dt[i] > far[r]) { far[r] = dt[i]; farI[r] = i; }
  }
  let hMin = Infinity, hMax = -Infinity;
  for (let l = 0; l < nL; l++) if (hL[l] === hL[l]) { hMin = Math.min(hMin, hL[l]); hMax = Math.max(hMax, hL[l]); }
  const regHasSpot = new Set();
  for (const sp of spotsIn) {
    const sx = Math.max(0, Math.min(W - 1, Math.round(sp.x)));
    const sy = Math.max(0, Math.min(H - 1, Math.round(sp.y)));
    const r = rid[sy * W + sx];
    const val = (opt.forceSign === -1 && usedIVT && hMin < Infinity) ? (hMin + hMax - sp.value) : sp.value;
    if (r == null || r < 0 || kR[r] === UNV) {
      if (sp.kind === 'spot') { result.spots.push({ x: sx, y: sy, h: val }); sp.status = 'used'; }
      continue;
    }
    const bandLo = kR[r] * iv;
    const bandHi = (kR[r] + 1) * iv;
    if (sp.kind === 'spot' || (val >= bandLo - iv * 0.25 && val <= bandHi + iv * 1.5)) {
      result.spots.push({ x: sx, y: sy, h: val });
      sp.status = 'used';
      regHasSpot.add(r);
    }
  }
  const minPeakArea = Math.max(120, Math.round(n * 0.001));
  if (distinctContourHeights.size >= 2) {
    for (let r = 0; r < nR; r++) {
      if (!validR(r) || border[r] > 0 || regLines[r].length !== 1 || regHasSpot.has(r) || farI[r] < 0) continue;
      if (rsize[r] < minPeakArea || far[r] < 6) continue;
      const l = regLines[r][0];
      if (hL[l] !== hL[l] || kR[r] === UNV) continue;
      const e = Math.round(hL[l] / iv);
      // 大面積平坦山頂（台地）用較寬半徑平滑抬高，避免形成尖針狀
      const isPlateau = far[r] > L * 0.075;
      const rad = Math.max(3, Math.round(far[r] * (isPlateau ? 0.45 : 0.30)));
      const boost = iv * (isPlateau ? 0.30 : 0.45);
      if (kR[r] === e) {
        result.spots.push({ x: farI[r] % W, y: (farI[r] / W) | 0, h: hL[l] + boost, auto: true, rad });
      } else if (kR[r] === e - 1) {
        result.spots.push({ x: farI[r] % W, y: (farI[r] / W) | 0, h: hL[l] - boost, auto: true, rad });
      }
    }
  }

  return result;
}
