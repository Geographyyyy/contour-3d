// app.js — 等高線變 3D 主程式（全自動判讀 + 可選 Gemini Vision AI + 手動微調）
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { solveHeightmap, solveFromGrid, DEMOS, renderDemo } from './terrain.js';
import { autoInterpret, detectLines } from './auto.js';
import { readWithOCR, readWithGemini, getGeminiConfig, saveGeminiConfig, clearGeminiConfig } from './reader.js';

const $ = (id) => document.getElementById(id);
const mapCv = $('map');
const mapCtx = mapCv.getContext('2d', { willReadFrequently: true });

const S = {
  W: 0, H: 0, photo: null, photoData: null,
  det: null, erased: null, pen: null, labels: null,
  stamp: null, vis: null, visId: 0, queue: null,
  spots: [], anchors: [],
  tool: 'profile', lastH: null, highlight: null, zoom: 1,
  A: null, B: null, terrain: null,
  Wu: 100, Hu: 75, unitsPerM: 1,
  stroking: false, lastP: null,
  // 自動判讀狀態
  lastRead: null, forceSign: null, ivOverride: null,
  mode: 'contour', aiGrid: null, landforms: [],
  ocrAbort: null, autoRunning: false, usedColor: 'dark', hasDemo: false,
};

const HINTS = {
  profile: '📏 在地圖上點選 <b>A</b>、<b>B</b> 兩點，下方會畫出<b>剖面圖</b>並判斷兩點能否互相看見（<b>通視度</b>），3D 圖亦會顯示剖面位置。',
  label: '🖱️ <b>點擊地圖上一條等高線</b>（紅色為偵測到的線），修正它的高度，完成後按「重新生成 3D」。',
  spot: '▲ 點擊<b>山頂或高度點</b>位置並輸入高度，完成後按「重新生成 3D」。',
  pen: '✏️ 如等高線<b>斷開或偵測不到</b>，可用手指／滑鼠沿線描畫（使用「進階設定」中的描線高度）。',
  erase: '🧽 擦走錯誤的標記、高度點、文字或方格線，或把<b>黏在一起的兩條線切開</b>。',
};

// ------------------------------------------------------------ 小工具
let toastTimer;
function toast(msg, ms = 3200) {
  const t = $('toast');
  t.innerHTML = msg;
  t.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}
const interval = () => Math.max(0.01, parseFloat($('interval').value) || 20);
const fmt = (v) => (Math.abs(v - Math.round(v)) < 0.05 ? String(Math.round(v)) : v.toFixed(1));
const resetExag = () => { $('exag').value = '1'; $('exTxt').textContent = '1.0×'; };

function askHeight(title, def) {
  return new Promise((resolve) => {
    const dlg = $('dlg'), inp = $('dlgInput');
    $('dlgTitle').innerHTML = title;
    inp.value = def === '' || def == null || Number.isNaN(def) ? '' : def;
    inp.classList.remove('err');
    dlg.classList.remove('hidden');
    setTimeout(() => { inp.focus(); inp.select(); }, 60);
    const done = (v) => {
      dlg.classList.add('hidden');
      $('dlgOk').onclick = $('dlgCancel').onclick = $('dlgPlus').onclick = $('dlgMinus').onclick = inp.onkeydown = null;
      resolve(v);
    };
    const ok = () => { const v = parseFloat(inp.value); if (Number.isNaN(v)) { inp.classList.add('err'); return; } done(v); };
    $('dlgOk').onclick = ok;
    $('dlgCancel').onclick = () => done(null);
    $('dlgPlus').onclick = () => { inp.value = fmt((parseFloat(inp.value) || 0) + interval()); };
    $('dlgMinus').onclick = () => { inp.value = fmt((parseFloat(inp.value) || 0) - interval()); };
    inp.onkeydown = (e) => { if (e.key === 'Enter') ok(); else if (e.key === 'Escape') done(null); };
  });
}

function updateEngineBadge() {
  const cfg = getGeminiConfig();
  const badge = $('engineBadge');
  const wrap = $('useAiWrap');
  if (cfg.apiKey) {
    wrap.classList.remove('hidden');
    $('useAiToggle').checked = cfg.enabled;
  } else {
    wrap.classList.add('hidden');
  }
  if (cfg.enabled && cfg.apiKey) {
    badge.textContent = `🤖 Gemini AI 深度判讀（${cfg.model}）`;
    badge.classList.add('ai-on');
  } else {
    badge.textContent = '⚡ 內置自動判讀（免設定）';
    badge.classList.remove('ai-on');
  }
}

function updateAiCard(summary, landforms) {
  const card = $('aiCard');
  if (!summary && (!landforms || !landforms.length)) {
    card.classList.add('hidden');
    return;
  }
  $('aiSummary').textContent = summary || '';
  $('aiSummary').classList.toggle('hidden', !summary);
  const box = $('aiLandforms');
  box.innerHTML = '';
  for (const lf of landforms || []) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'landform-chip';
    chip.textContent = lf.name;
    chip.title = lf.desc || lf.name;
    chip.onclick = () => {
      toast(`<b>${lf.name}</b>：${lf.desc || '已於 3D 地形標註位置'}`, 4200);
      if (S.terrain && camera && controls) {
        const [x, z] = pxToWorld(lf.x, lf.y);
        const y = localY(heightAtPx(lf.x, lf.y)) * exag();
        controls.target.set(x, y, z);
        camera.position.set(x + 22, y + 36, z + 38);
        controls.update();
      }
    };
    box.appendChild(chip);
  }
  card.classList.remove('hidden');
}

function setAutoProgress(txt, showSkip = false) {
  $('autoStatus').classList.remove('hidden');
  $('autoProgress').classList.remove('hidden');
  $('autoResult').classList.add('hidden');
  $('autoProgTxt').textContent = txt;
  $('skipOcrBtn').classList.toggle('hidden', !showSkip);
}

function setAutoResult(html) {
  $('autoStatus').classList.remove('hidden');
  $('autoProgress').classList.add('hidden');
  $('autoResult').classList.remove('hidden');
  $('autoMsg').innerHTML = html;
}

// ------------------------------------------------------------ 復原
const undoStack = [];
let action = null, stampId = 1;
function beginAction() {
  action = { idx: [], er: [], pn: [], lb: [], spots: S.spots.map((s) => ({ ...s })), anchors: S.anchors.map((a) => ({ ...a })) };
  stampId++;
}
function touch(i) {
  if (S.stamp[i] !== stampId) {
    S.stamp[i] = stampId;
    action.idx.push(i); action.er.push(S.erased[i]); action.pn.push(S.pen[i]); action.lb.push(S.labels[i]);
  }
}
function endAction() {
  if (!action) return;
  undoStack.push(action);
  if (undoStack.length > 40) undoStack.shift();
  action = null;
}
function undo() {
  const a = undoStack.pop();
  if (!a) { toast('沒有可復原的步驟'); return; }
  for (let k = a.idx.length - 1; k >= 0; k--) {
    const i = a.idx[k];
    S.erased[i] = a.er[k]; S.pen[i] = a.pn[k]; S.labels[i] = a.lb[k];
  }
  S.spots = a.spots; S.anchors = a.anchors;
  requestRender();
}

// ------------------------------------------------------------ 載入
function setupFromCanvas(cv) {
  S.W = cv.width; S.H = cv.height; S.photo = cv;
  S.photoData = cv.getContext('2d').getImageData(0, 0, S.W, S.H);
  const n = S.W * S.H;
  S.det = new Uint8Array(n); S.erased = new Uint8Array(n); S.pen = new Uint8Array(n);
  S.labels = new Float32Array(n).fill(NaN);
  S.stamp = new Int32Array(n); S.vis = new Int32Array(n); S.visId = 0; S.queue = new Int32Array(n);
  S.spots = []; S.anchors = []; S.A = S.B = null; S.lastH = null; S.highlight = null;
  undoStack.length = 0;
  mapCv.width = S.W; mapCv.height = S.H;
  $('mapEmpty').classList.add('hidden');
  setZoom(1);
}

function handleFile(file) {
  if (!file) return;
  if (S.ocrAbort) { S.ocrAbort.abort(); S.ocrAbort = null; }
  const url = URL.createObjectURL(file);
  const img = new Image();
  img.onload = () => {
    const sc = Math.min(1, 1000 / Math.max(img.naturalWidth, img.naturalHeight));
    const cv = document.createElement('canvas');
    cv.width = Math.max(2, Math.round(img.naturalWidth * sc));
    cv.height = Math.max(2, Math.round(img.naturalHeight * sc));
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    URL.revokeObjectURL(url);
    setupFromCanvas(cv);
    S.hasDemo = false;
    S.lastRead = null;
    S.forceSign = null;
    S.ivOverride = null;
    S.mode = 'contour';
    S.aiGrid = null;
    S.landforms = [];
    $('quickIv').value = '';
    $('quickColor').value = $('lineColor').value;
    resetExag();
    $('demoDesc').classList.add('hidden');
    updateAiCard(null, []);
    $('manualDetails').open = false;
    runAutoPipeline({ skipRead: false });
  };
  img.onerror = () => toast('無法讀取此圖片，請試另一張');
  img.src = url;
}

function loadDemo() {
  if (S.ocrAbort) { S.ocrAbort.abort(); S.ocrAbort = null; }
  const demo = DEMOS.find((d) => d.id === $('demoSel').value) || DEMOS[0];
  const r = renderDemo(demo);
  setupFromCanvas(r.canvas);
  S.hasDemo = true;
  S.lastRead = null;
  S.forceSign = null;
  S.ivOverride = null;
  S.mode = 'contour';
  S.aiGrid = null;
  S.landforms = [];
  S.det.set(r.mask);
  S.labels.set(r.labels);
  S.spots = r.spots;
  $('interval').value = demo.interval;
  $('lineColor').value = 'brown';
  $('quickColor').value = 'brown';
  resetExag();
  $('autoStatus').classList.add('hidden');
  updateAiCard(null, []);
  $('demoDesc').innerHTML = `<b>${demo.name}</b>：${demo.desc}`;
  $('demoDesc').classList.remove('hidden');
  S.A = { x: Math.round(S.W * 0.06), y: Math.round(S.H * 0.5) };
  S.B = { x: Math.round(S.W * 0.94), y: Math.round(S.H * 0.5) };
  if (demo.id === 'concave') {
    S.A = { x: Math.round(S.W * 0.5), y: Math.round(S.H * 0.06) };
    S.B = { x: Math.round(S.W * 0.5), y: Math.round(S.H * 0.94) };
  }
  setTool('profile');
  render();
  generate(true);
}

// ------------------------------------------------------------ 自動判讀管線
function setDefaultProfile() {
  if (S.A && S.B) return;
  let py = S.H * 0.5;
  if (S.spots.length) {
    const highest = S.spots.reduce((b, c) => (c.h > b.h ? c : b), S.spots[0]);
    py = Math.max(S.H * 0.12, Math.min(S.H * 0.88, highest.y));
  } else if (S.terrain) {
    let best = -Infinity, by = Math.floor(S.terrain.h / 2);
    for (let y = 0; y < S.terrain.h; y++) {
      for (let x = 0; x < S.terrain.w; x++) {
        const v = S.terrain.data[y * S.terrain.w + x];
        if (v > best) { best = v; by = y; }
      }
    }
    py = (by / Math.max(1, S.terrain.h - 1)) * S.H;
  }
  S.A = { x: Math.round(S.W * 0.08), y: Math.round(py) };
  S.B = { x: Math.round(S.W * 0.92), y: Math.round(py) };
}

function flipGridValues(grid) {
  let mn = Infinity, mx = -Infinity;
  for (const row of grid) for (const v of row) { if (v < mn) mn = v; if (v > mx) mx = v; }
  const sum = mn + mx;
  return grid.map((row) => row.map((v) => sum - v));
}

async function runAutoPipeline({ skipRead = false } = {}) {
  if (!S.photoData) return;
  S.autoRunning = true;

  try {
    // 階段 1：自動讀取地圖文字／AI 深度判讀
    if (!skipRead) {
      const cfg = getGeminiConfig();
      let readRes = null;
      if (cfg.enabled && cfg.apiKey) {
        setAutoProgress(`🤖 Gemini AI（${cfg.model}）正在判讀地圖…`, false);
        try {
          readRes = await readWithGemini(S.photo, cfg.apiKey, cfg.model, (msg) => setAutoProgress(msg, false));
        } catch (err) {
          toast(`⚠️ ${err.message}，已自動改用內置辨識`, 4500);
          readRes = null;
        }
      }
      if (!readRes) {
        const ctrl = new AbortController();
        S.ocrAbort = ctrl;
        setAutoProgress('正在準備內置自動判讀…', true);
        readRes = await readWithOCR(S.photo, (msg) => setAutoProgress(msg, true), ctrl.signal);
        S.ocrAbort = null;
      }
      S.lastRead = readRes;
      if (readRes.realWidthKm && readRes.realWidthKm > 0) {
        $('realW').value = readRes.realWidthKm;
      }
    }

    setAutoProgress('正在分析等高線拓撲及生成 3D 地形…', false);
    // 讓瀏覽器有機會更新進度 UI
    await new Promise((r) => setTimeout(r, 20));

    const res = S.lastRead || { source: 'none', labels: [], textBoxes: [], interval: null, lineColor: null, mapType: 'simple', grid: null, landforms: [], summary: null };

    // 階段 2：線條偵測與拓撲求解
    const uiColor = $('lineColor').value;
    const colorPref = uiColor === 'auto' && res.lineColor ? res.lineColor : uiColor;
    const detRes = detectLines(S.photoData, S.W, S.H, colorPref, +$('sens').value);
    S.usedColor = detRes.usedColor;
    S.erased.fill(0);
    S.pen.fill(0);
    S.det.set(detRes.mask);

    const reqIv = S.ivOverride != null ? S.ivOverride : (res.interval || null);
    const autoRes = autoInterpret({
      W: S.W,
      H: S.H,
      mask: S.det,
      labels: res.labels || [],
      textBoxes: res.textBoxes || [],
      interval: reqIv,
      fallbackInterval: interval(),
      forceSign: S.forceSign,
    });

    // 階段 3：混合模式選擇（複雜地形圖優先用 Gemini 網格，簡單等高線圖優先用精確線條重建）
    const contourLabelCount = (res.labels || []).filter((l) => l.kind !== 'spot').length;
    const useGrid = res.source === 'gemini' && Array.isArray(res.grid) && (
      res.mapType === 'topo' ||
      autoRes.nLines < 3 ||
      (contourLabelCount >= 2 && autoRes.usedLabels < Math.max(1, contourLabelCount * 0.4))
    );

    let generated = false;
    let msgHtml = '';

    if (useGrid) {
      S.mode = 'grid';
      S.aiGrid = res.grid;
      const gridToUse = S.forceSign === -1 ? flipGridValues(res.grid) : res.grid;
      S.labels.fill(NaN);
      const rawSpots = (res.labels || []).filter((l) => l.kind === 'spot').map((l) => ({ x: Math.round(l.x), y: Math.round(l.y), h: l.value }));
      S.spots = S.forceSign === -1 ? (() => {
        let mn = Infinity, mx = -Infinity;
        for (const row of res.grid) for (const v of row) { if (v < mn) mn = v; if (v > mx) mx = v; }
        return rawSpots.map((sp) => ({ ...sp, h: mn + mx - sp.h }));
      })() : rawSpots;
      S.anchors = (res.labels || []).filter((l) => l.kind === 'contour').map((l) => ({ x: Math.round(l.x), y: Math.round(l.y), h: l.value }));
      $('interval').value = S.ivOverride || res.interval || 20;
      S.terrain = solveFromGrid(gridToUse, S.spots, S.W, S.H, +$('quality').value, +$('smooth').value);
      $('surface').value = 'photoContour';
      generated = true;
      msgHtml = `✅ <b>Gemini AI 深度地形重建完成</b>（複雜地形圖模式・採用 ${S.spots.length} 個高度點・等高距 ${fmt(interval())} 米・已套用原圖）`;
    } else {
      S.mode = 'contour';
      S.aiGrid = null;
      S.det.set(autoRes.mask);
      S.labels.set(autoRes.lineHeights);
      S.spots = autoRes.spots;
      S.anchors = autoRes.anchors;
      $('interval').value = autoRes.interval;

      const distinct = new Set();
      let last = NaN;
      for (let i = 0; i < S.labels.length; i++) {
        const v = S.labels[i];
        if (v === v && v !== last) { distinct.add(v); last = v; if (distinct.size >= 2) break; }
      }
      for (const sp of S.spots) if (!sp.auto) distinct.add(sp.h);

      if (distinct.size >= 2) {
        S.terrain = solveHeightmap(S.labels, S.W, S.H, S.spots, +$('quality').value, +$('smooth').value);
        $('surface').value = 'hyps';
        generated = true;
        const engName = res.source === 'gemini' ? 'Gemini AI' : res.source === 'ocr' ? '內置自動判讀' : '純結構自動判讀';
        const colorTxt = S.usedColor === 'brown' ? '棕色線' : '深色線';
        const ivTxt = `${fmt(autoRes.interval)} 米` + (autoRes.ivSource === 'ai' ? '（AI 讀出）' : autoRes.ivSource === 'labels' ? '（自動推斷）' : '');
        const relTxt = autoRes.relative
          ? '・<b>相對高度模式</b>（未讀到清晰數字，如方向相反請按「🔄 反轉高低」）'
          : `・採用 ${autoRes.usedLabels} 個高度標示`;
        const noteErr = res.source === 'none' && res.error ? `<br><small style="color:#5f706c">ℹ️ ${res.error}</small>` : '';
        msgHtml = `✅ <b>${engName}完成</b>（偵測到 ${autoRes.nLines} 條${colorTxt}・等高距 ${ivTxt}${relTxt}）${noteErr}`;
      } else {
        S.terrain = null;
        msgHtml = `⚠️ <b>暫時未能自動偵測足夠的等高線</b>（只找到 ${autoRes.nLines} 條）。建議切換「線色」、到「進階設定」調整靈敏度，或啟用 <b>🤖 Gemini AI</b> 處理複雜／陰影地圖。`;
      }
    }

    // 階段 4：地形標註、預設剖面與 3D 繪製
    S.landforms = res.landforms || [];
    updateAiCard(res.summary, S.landforms);
    setAutoResult(msgHtml);
    setTool('profile');

    if (generated) {
      setDefaultProfile();
      build3D(true);
      updateProfile();
      if (window.innerWidth < 1000) $('sec3').scrollIntoView({ behavior: 'smooth' });
    } else {
      updateProfile();
    }
    render();
  } catch (err) {
    console.error(err);
    setAutoResult(`❌ 自動判讀失敗：${err.message || err}`);
  } finally {
    S.autoRunning = false;
  }
}

// ------------------------------------------------------------ 手動重新偵測（供進階設定／手動微調）
function detect() {
  if (!S.photoData) return;
  const detRes = detectLines(S.photoData, S.W, S.H, $('lineColor').value, +$('sens').value);
  S.usedColor = detRes.usedColor;
  S.det.set(detRes.mask);
}

const isLine = (i) => (S.det[i] && !S.erased[i]) || S.pen[i];

function nearestLine(p, R) {
  const { W, H } = S;
  let best = -1, bd = Infinity;
  const cx = Math.round(p.x), cy = Math.round(p.y);
  for (let y = Math.max(0, cy - R); y <= Math.min(H - 1, cy + R); y++) {
    for (let x = Math.max(0, cx - R); x <= Math.min(W - 1, cx + R); x++) {
      const i = y * W + x;
      if (!isLine(i)) continue;
      const dd = (x - p.x) ** 2 + (y - p.y) ** 2;
      if (dd < bd) { bd = dd; best = i; }
    }
  }
  return best;
}

function flood(start) {
  const { W, H } = S, q = S.queue, vis = S.vis, id = ++S.visId;
  let head = 0, tail = 0;
  q[tail++] = start; vis[start] = id;
  while (head < tail) {
    const i = q[head++], x = i % W, y = (i / W) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy; if (yy < 0 || yy >= H) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx; if (xx < 0 || xx >= W) continue;
        const k = yy * W + xx;
        if (vis[k] !== id && isLine(k)) { vis[k] = id; q[tail++] = k; }
      }
    }
  }
  return q.slice(0, tail);
}

// ------------------------------------------------------------ 2D 地圖繪製
function hsl(h, s, l) {
  const a = s * Math.min(l, 1 - l);
  const f = (n) => { const k = (n + h / 30) % 12; return l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1)); };
  return [f(0) * 255, f(8) * 255, f(4) * 255];
}

let rq = false;
function requestRender() {
  if (rq) return;
  rq = true;
  requestAnimationFrame(() => { rq = false; render(); });
}

function render() {
  if (!S.photoData) return;
  const { W, H } = S, n = W * H;
  const out = mapCtx.createImageData(W, H), o = out.data, p = S.photoData.data;
  const showDet = $('showDet').checked && S.mode !== 'grid';
  let lmin = Infinity, lmax = -Infinity, lastV = NaN;
  const heights = new Set();
  for (let i = 0; i < n; i++) {
    const v = S.labels[i];
    if (v === v) { if (v < lmin) lmin = v; if (v > lmax) lmax = v; if (v !== lastV) { heights.add(v); lastV = v; } }
  }
  for (const s of S.spots) { if (s.h < lmin) lmin = s.h; if (s.h > lmax) lmax = s.h; }
  const range = Math.max(1e-6, lmax - lmin);
  const dim = S.mode === 'grid' ? 0.92 : 0.7;
  const lift = S.mode === 'grid' ? 20 : 76;
  for (let i = 0, j = 0; i < n; i++, j += 4) {
    o[j] = p[j] * dim + lift; o[j + 1] = p[j + 1] * dim + lift; o[j + 2] = p[j + 2] * dim + lift; o[j + 3] = 255;
    if (showDet && isLine(i)) { o[j] = 235; o[j + 1] = 70; o[j + 2] = 70; }
  }
  if (S.mode !== 'grid') {
    for (let i = 0; i < n; i++) {
      const v = S.labels[i];
      if (v !== v) continue;
      const [r, g, b] = hsl(240 * (1 - (v - lmin) / range), 0.95, 0.42);
      for (const k of [i, i + 1, i + W]) {
        if (k >= n) continue;
        const j = k * 4; o[j] = r; o[j + 1] = g; o[j + 2] = b;
      }
    }
  }
  if (S.highlight) for (const i of S.highlight) { const j = i * 4; o[j] = 255; o[j + 1] = 200; o[j + 2] = 0; }
  mapCtx.putImageData(out, 0, 0);

  const fs = Math.max(12, Math.round(W / 55));
  mapCtx.textAlign = 'center'; mapCtx.textBaseline = 'middle';
  mapCtx.font = `bold ${fs}px sans-serif`;
  for (const a of S.anchors) {
    const t = fmt(a.h) + ' 米', tw = mapCtx.measureText(t).width;
    mapCtx.fillStyle = 'rgba(255,255,255,0.88)';
    mapCtx.fillRect(a.x - tw / 2 - 3, a.y - fs * 1.6 - fs * 0.6, tw + 6, fs * 1.2);
    mapCtx.fillStyle = '#0d47a1';
    mapCtx.fillText(t, a.x, a.y - fs * 1.6);
  }
  for (const s of S.spots) {
    const r = fs * 0.55;
    mapCtx.fillStyle = s.auto ? '#ef6c00' : '#d50000';
    mapCtx.beginPath(); mapCtx.moveTo(s.x, s.y - r); mapCtx.lineTo(s.x - r, s.y + r * 0.8); mapCtx.lineTo(s.x + r, s.y + r * 0.8); mapCtx.closePath(); mapCtx.fill();
    const t = '▲' + fmt(s.h), tw = mapCtx.measureText(t).width;
    mapCtx.fillStyle = 'rgba(255,255,255,0.88)';
    mapCtx.fillRect(s.x - tw / 2 - 3, s.y + r + 2, tw + 6, fs * 1.2);
    mapCtx.fillStyle = s.auto ? '#e65100' : '#b71c1c';
    mapCtx.fillText(t, s.x, s.y + r + 2 + fs * 0.6);
  }
  if (S.A) drawAB();

  $('stats').textContent = S.mode === 'grid'
    ? `AI 網格重建・${S.anchors.length} 個參考標籤・${S.spots.length} 個高度點`
    : `已判讀 ${heights.size} 個高度・${S.spots.length} 個高度點`;
}

function drawAB() {
  const fs = Math.max(14, Math.round(S.W / 45));
  mapCtx.lineWidth = Math.max(2, S.W / 350);
  if (S.B) {
    mapCtx.strokeStyle = '#d50000';
    mapCtx.setLineDash([fs * 0.6, fs * 0.4]);
    mapCtx.beginPath(); mapCtx.moveTo(S.A.x, S.A.y); mapCtx.lineTo(S.B.x, S.B.y); mapCtx.stroke();
    mapCtx.setLineDash([]);
  }
  for (const [pt, name] of [[S.A, 'A'], [S.B, 'B']]) {
    if (!pt) continue;
    mapCtx.fillStyle = '#d50000';
    mapCtx.beginPath(); mapCtx.arc(pt.x, pt.y, fs * 0.35, 0, Math.PI * 2); mapCtx.fill();
    mapCtx.font = `bold ${fs}px sans-serif`;
    mapCtx.strokeStyle = '#fff'; mapCtx.lineWidth = 4;
    mapCtx.strokeText(name, pt.x + fs * 0.8, pt.y - fs * 0.6);
    mapCtx.fillText(name, pt.x + fs * 0.8, pt.y - fs * 0.6);
  }
}

// ------------------------------------------------------------ 工具及指標事件
function setTool(t) {
  S.tool = t;
  document.querySelectorAll('.tool').forEach((b) => b.classList.toggle('active', b.dataset.tool === t));
  $('hint').innerHTML = HINTS[t] || '';
  mapCv.style.touchAction = t === 'pen' || t === 'erase' ? 'none' : 'manipulation';
}

function setZoom(z) {
  S.zoom = Math.max(1, Math.min(4, z));
  mapCv.style.width = S.zoom * 100 + '%';
  $('zoomTxt').textContent = Math.round(S.zoom * 100) + '%';
}

function toImg(e) {
  const r = mapCv.getBoundingClientRect();
  return { x: ((e.clientX - r.left) * S.W) / r.width, y: ((e.clientY - r.top) * S.H) / r.height, scale: S.W / r.width };
}

function stamp(p, rad, fn) {
  const { W, H } = S;
  const r = Math.ceil(rad);
  for (let y = Math.max(0, Math.round(p.y) - r); y <= Math.min(H - 1, Math.round(p.y) + r); y++) {
    for (let x = Math.max(0, Math.round(p.x) - r); x <= Math.min(W - 1, Math.round(p.x) + r); x++) {
      if ((x - p.x) ** 2 + (y - p.y) ** 2 <= rad * rad) fn(y * W + x);
    }
  }
}

function applyStroke(a, b) {
  const dist = Math.hypot(b.x - a.x, b.y - a.y);
  const steps = Math.max(1, Math.ceil(dist));
  const isPen = S.tool === 'pen';
  const rad = isPen ? 1.6 : 12 * a.scale;
  const ph = parseFloat($('penH').value);
  for (let s = 0; s <= steps; s++) {
    const p = { x: a.x + ((b.x - a.x) * s) / steps, y: a.y + ((b.y - a.y) * s) / steps };
    stamp(p, rad, (i) => {
      touch(i);
      if (isPen) { S.pen[i] = 1; S.labels[i] = ph; }
      else { S.erased[i] = 1; S.pen[i] = 0; S.labels[i] = NaN; }
    });
    if (!isPen) {
      const r2 = rad * rad * 2;
      S.spots = S.spots.filter((sp) => (sp.x - p.x) ** 2 + (sp.y - p.y) ** 2 > r2);
      S.anchors = S.anchors.filter((an) => (an.x - p.x) ** 2 + (an.y - p.y) ** 2 > r2);
    }
  }
}

let downInfo = null;
mapCv.addEventListener('pointerdown', async (e) => {
  if (!S.photoData) return;
  const p = toImg(e);
  downInfo = { cx: e.clientX, cy: e.clientY };
  if (S.tool === 'pen' || S.tool === 'erase') {
    S.mode = 'contour';
    if (S.tool === 'pen' && Number.isNaN(parseFloat($('penH').value))) {
      const h = await askHeight('描線前，請先輸入這條線的高度：', S.lastH ?? '');
      if (h == null) return;
      $('penH').value = h;
      return;
    }
    mapCv.setPointerCapture(e.pointerId);
    beginAction();
    S.stroking = true; S.lastP = p;
    applyStroke(p, p);
    requestRender();
  }
});
mapCv.addEventListener('pointermove', (e) => {
  if (!S.stroking) return;
  const p = toImg(e);
  applyStroke(S.lastP, p);
  S.lastP = p;
  requestRender();
});
mapCv.addEventListener('pointerup', (e) => {
  if (S.stroking) {
    S.stroking = false;
    if (S.tool === 'pen') {
      const ph = parseFloat($('penH').value);
      S.anchors.push({ x: S.lastP.x, y: S.lastP.y, h: ph });
      S.lastH = ph;
    }
    endAction();
    requestRender();
    return;
  }
  if (!downInfo || !S.photoData) return;
  const moved = Math.hypot(e.clientX - downInfo.cx, e.clientY - downInfo.cy);
  downInfo = null;
  if (moved > 10) return;
  handleClick(toImg(e));
});
mapCv.addEventListener('pointercancel', () => { if (S.stroking) { S.stroking = false; endAction(); } downInfo = null; });

async function handleClick(p) {
  if (S.tool === 'label') {
    S.mode = 'contour';
    const idx = nearestLine(p, Math.max(4, Math.round(14 * p.scale)));
    if (idx < 0) { toast('附近找不到線條：可放大地圖、調高偵測靈敏度，或用 ✏️ 描線'); return; }
    const comp = flood(idx);
    S.highlight = comp;
    render();
    const existing = S.labels[idx];
    const def = existing === existing ? existing : S.lastH != null ? S.lastH + interval() : '';
    let total = 0;
    for (let i = 0; i < S.det.length; i += 7) if (isLine(i)) total++;
    const warn = comp.length / 7 > total * 0.35 && total > 200
      ? '<br><small style="color:#c62828">⚠️ 這條線好像連住了其他線／文字，可先用 🧽 擦除工具切開。</small>' : '';
    const h = await askHeight(`這條等高線（黃色）的高度是多少？${warn}`, def);
    S.highlight = null;
    if (h == null) { render(); return; }
    beginAction();
    for (const i of comp) { touch(i); S.labels[i] = h; }
    const ix = idx % S.W, iy = (idx / S.W) | 0;
    S.anchors = S.anchors.filter((a) => S.stamp[Math.round(a.y) * S.W + Math.round(a.x)] !== stampId);
    S.anchors.push({ x: ix, y: iy, h });
    endAction();
    S.lastH = h;
    render();
  } else if (S.tool === 'spot') {
    const h = await askHeight('這個高度點（山頂）的高度是多少？', S.lastH != null ? S.lastH : '');
    if (h == null) return;
    beginAction();
    S.spots.push({ x: Math.round(p.x), y: Math.round(p.y), h });
    endAction();
    render();
  } else if (S.tool === 'profile') {
    if (!S.A || S.B) { S.A = { x: p.x, y: p.y }; S.B = null; }
    else S.B = { x: p.x, y: p.y };
    render();
    updateProfile();
    if (S.B && !S.terrain) toast('已選好 A、B，請等待或按「重新生成 3D」');
  }
}

// ------------------------------------------------------------ 手動重新生成
function generate(silent = false) {
  if (!S.photoData) { toast('請先載入地圖'); return; }
  const set = new Set();
  let last = NaN;
  for (let i = 0; i < S.labels.length; i++) {
    const v = S.labels[i];
    if (v === v && v !== last) { set.add(v); last = v; if (set.size > 2) break; }
  }
  for (const s of S.spots) set.add(s.h);
  if (set.size < 2) { toast('最少需要 <b>兩個不同高度</b> 的等高線／高度點，才可生成 3D 地形'); return; }
  S.mode = 'contour';
  $('genBtn').textContent = '⏳ 計算中…';
  setTimeout(() => {
    try {
      S.terrain = solveHeightmap(S.labels, S.W, S.H, S.spots, +$('quality').value, +$('smooth').value);
      build3D(true);
      updateProfile();
      if (!silent) {
        toast('已重新生成 3D 地形！');
        if (window.innerWidth < 1000) $('sec3').scrollIntoView({ behavior: 'smooth' });
      }
    } catch (err) {
      console.error(err);
      toast('生成失敗：' + err.message);
    }
    $('genBtn').textContent = '🏔️ 重新生成 3D';
  }, 30);
}

// ------------------------------------------------------------ 3D
let renderer, scene, camera, controls, group, terrainMesh, compass, abSprites = [], landformSprites = [], profileGroup, clickMarker;
const raycaster = new THREE.Raycaster();

function init3D() {
  if (renderer) return true;
  const el = $('view3d');
  try {
    renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
  } catch (e) {
    $('viewEmpty').textContent = '你的瀏覽器不支援 WebGL，無法顯示 3D。';
    return false;
  }
  renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  el.appendChild(renderer.domElement);
  scene = new THREE.Scene();
  scene.background = new THREE.Color(0xe8eef5);
  camera = new THREE.PerspectiveCamera(40, 1, 0.1, 5000);
  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.maxPolarAngle = Math.PI * 0.495;
  controls.autoRotateSpeed = 1.2;
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a7f6a, 1.6));
  const dl = new THREE.DirectionalLight(0xffffff, 2.2);
  dl.position.set(-80, 120, -60);
  scene.add(dl);
  group = new THREE.Group();
  scene.add(group);
  new ResizeObserver(resize3D).observe(el);
  resize3D();
  renderer.setAnimationLoop(() => { controls.update(); renderer.render(scene, camera); });

  let down = null;
  renderer.domElement.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
  renderer.domElement.addEventListener('pointerup', (e) => {
    if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) { down = null; return; }
    down = null;
    pick3D(e);
  });
  return true;
}

function resize3D() {
  const el = $('view3d');
  const w = el.clientWidth, h = el.clientHeight;
  if (!w || !h) return;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}

function disposeObj(o) {
  o.traverse((c) => {
    if (c.geometry) c.geometry.dispose();
    if (c.material) (Array.isArray(c.material) ? c.material : [c.material]).forEach((m) => { if (m.map) m.map.dispose(); m.dispose(); });
  });
}

function sampleGrid(gx, gy) {
  const t = S.terrain, w = t.w, h = t.h, d = t.data;
  gx = Math.min(w - 1, Math.max(0, gx)); gy = Math.min(h - 1, Math.max(0, gy));
  const x0 = Math.floor(gx), y0 = Math.floor(gy), x1 = Math.min(w - 1, x0 + 1), y1 = Math.min(h - 1, y0 + 1);
  const fx = gx - x0, fy = gy - y0;
  return (d[y0 * w + x0] * (1 - fx) + d[y0 * w + x1] * fx) * (1 - fy) + (d[y1 * w + x0] * (1 - fx) + d[y1 * w + x1] * fx) * fy;
}
const heightAtPx = (px, py) => sampleGrid((px * (S.terrain.w - 1)) / (S.W - 1), (py * (S.terrain.h - 1)) / (S.H - 1));
const pxToWorld = (px, py) => [-S.Wu / 2 + (px / (S.W - 1)) * S.Wu, -S.Hu / 2 + (py / (S.H - 1)) * S.Hu];
const localY = (h) => (h - S.terrain.min) * S.unitsPerM;
const exag = () => parseFloat($('exag').value);

const HYPS = [[0, [64, 145, 75]], [0.25, [150, 196, 100]], [0.5, [240, 228, 140]], [0.72, [214, 162, 96]], [0.88, [160, 112, 72]], [1, [245, 245, 245]]];
function hypsColor(t) {
  t = Math.min(1, Math.max(0, t));
  for (let k = 1; k < HYPS.length; k++) {
    if (t <= HYPS[k][0]) {
      const [t0, c0] = HYPS[k - 1], [t1, c1] = HYPS[k];
      const f = (t - t0) / (t1 - t0);
      return [c0[0] + (c1[0] - c0[0]) * f, c0[1] + (c1[1] - c0[1]) * f, c0[2] + (c1[2] - c0[2]) * f];
    }
  }
  return HYPS[HYPS.length - 1][1];
}

function makeTexture() {
  const mode = $('surface').value;
  const tw = S.W, th = S.H, t = S.terrain;
  const cv = document.createElement('canvas');
  cv.width = tw; cv.height = th;
  const ctx = cv.getContext('2d');
  const out = ctx.createImageData(tw, th), o = out.data, p = S.photoData.data;
  const hh = new Float32Array(tw * th);
  for (let y = 0; y < th; y++) {
    const gy = (y * (t.h - 1)) / (th - 1);
    for (let x = 0; x < tw; x++) hh[y * tw + x] = sampleGrid((x * (t.w - 1)) / (tw - 1), gy);
  }
  const iv = interval(), range = Math.max(1e-6, t.max - t.min);
  const drawContours = mode !== 'photo';
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      const i = y * tw + x, j = i * 4;
      let r, g, b;
      if (mode === 'photo' || mode === 'photoContour') { r = p[j]; g = p[j + 1]; b = p[j + 2]; }
      else if (mode === 'hyps') [r, g, b] = hypsColor((hh[i] - t.min) / range);
      else { r = 232; g = 230; b = 224; }
      if (drawContours) {
        const k = Math.floor(hh[i] / iv);
        const kr = x < tw - 1 ? Math.floor(hh[i + 1] / iv) : k;
        const kd = y < th - 1 ? Math.floor(hh[i + tw] / iv) : k;
        if (k !== kr || k !== kd) {
          const lev = Math.max(k, kr, kd);
          const index = lev % 5 === 0;
          const a = index ? 0.95 : 0.7;
          const c = mode === 'photoContour' ? [200, 30, 30] : [95, 52, 20];
          r = r * (1 - a) + c[0] * a; g = g * (1 - a) + c[1] * a; b = b * (1 - a) + c[2] * a;
        }
      }
      o[j] = r; o[j + 1] = g; o[j + 2] = b; o[j + 3] = 255;
    }
  }
  ctx.putImageData(out, 0, 0);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
  updateLegend();
  return tex;
}

function updateLegend() {
  const lg = $('legend'), t = S.terrain;
  if (!t || $('surface').value !== 'hyps') { lg.classList.add('hidden'); return; }
  const stops = HYPS.map(([p, c]) => `rgb(${c.join(',')}) ${p * 100}%`).join(',');
  lg.innerHTML = `高度（米）<div class="bar" style="background:linear-gradient(90deg,${stops})"></div><div class="lbl"><span>${fmt(t.min)}</span><span>${fmt(t.max)}</span></div>`;
  lg.classList.remove('hidden');
}

function textSprite(txt, color = '#c62828', size = 5, widthMul = 2) {
  const c = document.createElement('canvas');
  c.width = Math.max(256, Math.round(128 * widthMul)); c.height = 128;
  const ctx = c.getContext('2d');
  ctx.fillStyle = 'rgba(255,255,255,0.9)';
  ctx.beginPath(); ctx.roundRect(8, 14, c.width - 16, 100, 30); ctx.fill();
  ctx.fillStyle = color;
  let fs = 68;
  ctx.font = `bold ${fs}px "Noto Sans TC", sans-serif`;
  while (ctx.measureText(txt).width > c.width - 42 && fs > 30) {
    fs -= 4;
    ctx.font = `bold ${fs}px "Noto Sans TC", sans-serif`;
  }
  ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
  ctx.fillText(txt, c.width / 2, 66);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false }));
  sp.scale.set(size * widthMul, size, 1);
  sp.renderOrder = 10;
  return sp;
}

function build3D(resetView) {
  if (!init3D()) return;
  $('viewEmpty').classList.add('hidden');
  for (const c of [...group.children]) { group.remove(c); disposeObj(c); }
  if (compass) { scene.remove(compass); disposeObj(compass); }
  if (clickMarker) { scene.remove(clickMarker); clickMarker = null; }
  $('tooltip').classList.add('hidden');

  const t = S.terrain;
  S.Wu = 100; S.Hu = (100 * S.H) / S.W;
  const range = Math.max(1, t.max - t.min);
  const km = parseFloat($('realW').value);
  S.unitsPerM = km > 0 ? S.Wu / (km * 1000) : 16 / range;

  const geom = new THREE.PlaneGeometry(S.Wu, S.Hu, t.w - 1, t.h - 1);
  geom.rotateX(-Math.PI / 2);
  const pos = geom.attributes.position;
  for (let i = 0; i < pos.count; i++) pos.setY(i, localY(t.data[i]));
  geom.computeVertexNormals();
  terrainMesh = new THREE.Mesh(geom, new THREE.MeshStandardMaterial({ map: makeTexture(), roughness: 0.92, metalness: 0 }));
  group.add(terrainMesh);

  // 底座（側面）
  const base = -Math.max(1.2, range * S.unitsPerM * 0.12);
  const wallPos = [];
  const vx = (ix) => -S.Wu / 2 + (ix * S.Wu) / (t.w - 1);
  const vz = (iy) => -S.Hu / 2 + (iy * S.Hu) / (t.h - 1);
  const edge = (pts) => {
    for (let k = 0; k < pts.length - 1; k++) {
      const [x0, y0, z0] = pts[k], [x1, y1, z1] = pts[k + 1];
      wallPos.push(x0, y0, z0, x0, base, z0, x1, y1, z1, x1, y1, z1, x0, base, z0, x1, base, z1);
    }
  };
  const N = [], Sx = [], Wx = [], Ex = [];
  for (let ix = 0; ix < t.w; ix++) { N.push([vx(ix), localY(t.data[ix]), vz(0)]); Sx.push([vx(ix), localY(t.data[(t.h - 1) * t.w + ix]), vz(t.h - 1)]); }
  for (let iy = 0; iy < t.h; iy++) { Wx.push([vx(0), localY(t.data[iy * t.w]), vz(iy)]); Ex.push([vx(t.w - 1), localY(t.data[iy * t.w + t.w - 1]), vz(iy)]); }
  edge(N); edge(Sx); edge(Wx); edge(Ex);
  const hw = S.Wu / 2, hz = S.Hu / 2;
  wallPos.push(-hw, base, -hz, hw, base, -hz, hw, base, hz, -hw, base, -hz, hw, base, hz, -hw, base, hz);
  const wg = new THREE.BufferGeometry();
  wg.setAttribute('position', new THREE.Float32BufferAttribute(wallPos, 3));
  wg.computeVertexNormals();
  group.add(new THREE.Mesh(wg, new THREE.MeshLambertMaterial({ color: 0x9c7b5b, side: THREE.DoubleSide })));

  // 方位
  compass = new THREE.Group();
  const dirs = [['北 N', 0, -hz - 7], ['南 S', 0, hz + 7], ['東 E', hw + 10, 0], ['西 W', -hw - 10, 0]];
  for (const [txt, x, z] of dirs) {
    const sp = textSprite(txt, txt.startsWith('北') ? '#c62828' : '#37474f', 4.5);
    sp.position.set(x, 2, z);
    compass.add(sp);
  }
  const cone = new THREE.Mesh(new THREE.ConeGeometry(1.6, 4, 16), new THREE.MeshLambertMaterial({ color: 0xc62828 }));
  cone.geometry.rotateX(-Math.PI / 2);
  cone.position.set(0, 0.5, -hz - 2.5);
  compass.add(cone);
  scene.add(compass);

  group.scale.y = exag();
  profileGroup = null;
  placeLandformSprites();
  updateProfile3D();
  if (resetView) setView('default');
}

function setView(v) {
  if (!S.terrain || !camera) return;
  const d = Math.max(S.Wu, S.Hu) * 1.35;
  const ty = (S.terrain.max - S.terrain.min) * S.unitsPerM * exag() * 0.3;
  controls.target.set(0, ty, 0);
  const P = {
    default: [d * 0.3, d * 0.75, d * 0.9],
    top: [0, d * 1.45, 0.01],
    N: [0, d * 0.42, -d * 1.05],
    S: [0, d * 0.42, d * 1.05],
    E: [d * 1.05, d * 0.42, 0],
    W: [-d * 1.05, d * 0.42, 0],
  }[v];
  camera.position.set(P[0], P[1] + ty, P[2]);
  controls.update();
}

function pick3D(e) {
  if (!terrainMesh) return;
  const r = renderer.domElement.getBoundingClientRect();
  const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  raycaster.setFromCamera(ndc, camera);
  const hit = raycaster.intersectObject(terrainMesh)[0];
  const tip = $('tooltip');
  if (clickMarker) { scene.remove(clickMarker); clickMarker.geometry.dispose(); clickMarker = null; }
  if (!hit) { tip.classList.add('hidden'); return; }
  const local = terrainMesh.worldToLocal(hit.point.clone());
  const h = local.y / S.unitsPerM + S.terrain.min;
  clickMarker = new THREE.Mesh(new THREE.SphereGeometry(0.8, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffd600 }));
  clickMarker.position.copy(hit.point);
  scene.add(clickMarker);
  tip.textContent = `高度約 ${Math.round(h)} 米`;
  tip.style.left = e.clientX - r.left + 'px';
  tip.style.top = e.clientY - r.top + 'px';
  tip.classList.remove('hidden');
}

function clearProfile3D() {
  if (profileGroup) { group.remove(profileGroup); disposeObj(profileGroup); profileGroup = null; }
  for (const s of abSprites) { scene.remove(s); disposeObj(s); }
  abSprites = [];
}

function placeLandformSprites() {
  for (const s of landformSprites) { scene.remove(s); disposeObj(s); }
  landformSprites = [];
  if (!S.terrain || !scene || !$('showLandforms').checked || !S.landforms.length) return;
  for (const lf of S.landforms) {
    const sp = textSprite(lf.name, '#243e8a', 4.2, Math.max(2.2, Math.min(4.2, lf.name.length * 0.72 + 1)));
    const [x, z] = pxToWorld(lf.x, lf.y);
    sp.position.set(x, localY(heightAtPx(lf.x, lf.y)) * exag() + 5.5, z);
    scene.add(sp);
    landformSprites.push(sp);
  }
}

let lastProfile = null;
function updateProfile3D() {
  clearProfile3D();
  if (!group || !S.terrain || !S.A || !S.B || !lastProfile) return;
  const { hs, block } = lastProfile;
  const N = hs.length;
  profileGroup = new THREE.Group();
  const base = -Math.max(1.2, (S.terrain.max - S.terrain.min) * S.unitsPerM * 0.12);
  const cur = [], pts = [];
  for (let i = 0; i < N; i++) {
    const t = i / (N - 1);
    const [x, z] = pxToWorld(S.A.x + (S.B.x - S.A.x) * t, S.A.y + (S.B.y - S.A.y) * t);
    const y = localY(hs[i]);
    pts.push(new THREE.Vector3(x, y + 0.12, z));
    cur.push([x, y, z]);
  }
  const cp = [];
  for (let i = 0; i < N - 1; i++) {
    const [x0, y0, z0] = cur[i], [x1, y1, z1] = cur[i + 1];
    cp.push(x0, y0, z0, x0, base, z0, x1, y1, z1, x1, y1, z1, x0, base, z0, x1, base, z1);
  }
  const cg = new THREE.BufferGeometry();
  cg.setAttribute('position', new THREE.Float32BufferAttribute(cp, 3));
  profileGroup.add(new THREE.Mesh(cg, new THREE.MeshBasicMaterial({ color: 0xff3d00, transparent: true, opacity: 0.28, side: THREE.DoubleSide, depthWrite: false })));
  profileGroup.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 200, 0.28, 6), new THREE.MeshBasicMaterial({ color: 0xd50000 })));
  const a = pts[0].clone(), b = pts[N - 1].clone();
  a.y += 0.3; b.y += 0.3;
  profileGroup.add(new THREE.Mesh(new THREE.TubeGeometry(new THREE.LineCurve3(a, b), 1, 0.18, 6), new THREE.MeshBasicMaterial({ color: block < 0 ? 0x2e7d32 : 0xd50000, transparent: true, opacity: 0.85 })));
  group.add(profileGroup);
  placeABSprites();
}

function placeABSprites() {
  for (const s of abSprites) { scene.remove(s); disposeObj(s); }
  abSprites = [];
  if (!S.terrain || !S.A || !S.B || !scene) return;
  for (const [pt, name] of [[S.A, 'A'], [S.B, 'B']]) {
    const sp = textSprite(name, '#d50000', 4);
    const [x, z] = pxToWorld(pt.x, pt.y);
    sp.position.set(x, localY(heightAtPx(pt.x, pt.y)) * exag() + 4, z);
    scene.add(sp);
    abSprites.push(sp);
  }
}

// ------------------------------------------------------------ 剖面圖
function niceStep(range, target) {
  const raw = range / target, p = Math.pow(10, Math.floor(Math.log10(raw)));
  for (const m of [1, 2, 2.5, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

function updateProfile() {
  const cv = $('profile');
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const cw = cv.clientWidth || 600, ch = cv.clientHeight || 280;
  cv.width = cw * dpr; cv.height = ch * dpr;
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, cw, ch);
  const info = $('profInfo');
  if (!S.terrain || !S.A || !S.B) {
    lastProfile = null;
    ctx.fillStyle = '#78909c'; ctx.font = '15px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(!S.terrain ? '載入地圖後會自動生成 3D 地形，再用「📏 剖面 A→B」點選兩點' : '用「📏 剖面 A→B」工具在地圖上點選 A、B 兩點', cw / 2, ch / 2);
    info.innerHTML = '';
    clearProfile3D();
    return;
  }
  const N = 300, { A, B } = S, hs = new Float32Array(N);
  for (let i = 0; i < N; i++) { const t = i / (N - 1); hs[i] = heightAtPx(A.x + (B.x - A.x) * t, A.y + (B.y - A.y) * t); }
  let hmin = Infinity, hmax = -Infinity;
  for (let i = 0; i < N; i++) { if (hs[i] < hmin) hmin = hs[i]; if (hs[i] > hmax) hmax = hs[i]; }
  const km = parseFloat($('realW').value);
  const pxLen = Math.hypot(B.x - A.x, B.y - A.y);
  const distM = km > 0 ? (pxLen * km * 1000) / (S.W - 1) : null;

  const tol = Math.max(0.5, (hmax - hmin) * 0.004);
  let block = -1, worst = 0;
  for (let i = 1; i < N - 1; i++) {
    const los = hs[0] + ((hs[N - 1] - hs[0]) * i) / (N - 1);
    const ex = hs[i] - los;
    if (ex > tol && ex > worst) { worst = ex; block = i; }
  }
  lastProfile = { hs, block };

  const iv = interval();
  let y0 = Math.floor(hmin / iv) * iv, y1 = Math.ceil(hmax / iv) * iv;
  if (y1 - y0 < iv * 2) { y0 -= iv; y1 += iv; }
  const L = 56, R = 18, T = 20, Bm = 38, pw = cw - L - R, ph = ch - T - Bm;
  const X = (i) => L + (pw * i) / (N - 1);
  const Y = (h) => T + ph * (1 - (h - y0) / (y1 - y0));

  ctx.font = '12px sans-serif'; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  const step = niceStep(y1 - y0, 6);
  for (let h = Math.ceil(y0 / step) * step; h <= y1 + 1e-6; h += step) {
    ctx.strokeStyle = '#e3e8e6'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(L, Y(h)); ctx.lineTo(L + pw, Y(h)); ctx.stroke();
    ctx.fillStyle = '#546e7a'; ctx.fillText(fmt(h), L - 6, Y(h));
  }
  ctx.save(); ctx.translate(14, T + ph / 2); ctx.rotate(-Math.PI / 2); ctx.textAlign = 'center'; ctx.fillText('高度（米）', 0, 0); ctx.restore();

  const grad = ctx.createLinearGradient(0, T, 0, T + ph);
  grad.addColorStop(0, '#c8a27a'); grad.addColorStop(1, '#efe3d2');
  ctx.beginPath(); ctx.moveTo(X(0), Y(y0));
  for (let i = 0; i < N; i++) ctx.lineTo(X(i), Y(hs[i]));
  ctx.lineTo(X(N - 1), Y(y0)); ctx.closePath();
  ctx.fillStyle = grad; ctx.fill();
  ctx.beginPath();
  for (let i = 0; i < N; i++) (i ? ctx.lineTo(X(i), Y(hs[i])) : ctx.moveTo(X(i), Y(hs[i])));
  ctx.strokeStyle = '#5d4037'; ctx.lineWidth = 2.2; ctx.stroke();

  ctx.setLineDash([7, 5]);
  ctx.strokeStyle = block < 0 ? '#2e7d32' : '#d32f2f'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(X(0), Y(hs[0])); ctx.lineTo(X(N - 1), Y(hs[N - 1])); ctx.stroke();
  ctx.setLineDash([]);
  if (block >= 0) {
    const bx = X(block), by = Y(hs[block]);
    ctx.strokeStyle = '#d32f2f'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(bx - 7, by - 7); ctx.lineTo(bx + 7, by + 7); ctx.moveTo(bx + 7, by - 7); ctx.lineTo(bx - 7, by + 7); ctx.stroke();
  }
  ctx.fillStyle = '#d50000'; ctx.font = 'bold 15px sans-serif'; ctx.textAlign = 'center';
  ctx.fillText('A', X(0) + 8, Y(hs[0]) - 14);
  ctx.fillText('B', X(N - 1) - 8, Y(hs[N - 1]) - 14);

  ctx.fillStyle = '#546e7a'; ctx.font = '12px sans-serif'; ctx.textBaseline = 'top';
  ctx.strokeStyle = '#90a4ae'; ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(L, T + ph); ctx.lineTo(L + pw, T + ph); ctx.stroke();
  if (distM) {
    const useKm = distM >= 2000, unit = useKm ? '公里' : '米', total = useKm ? distM / 1000 : distM;
    const st = niceStep(total, 6);
    for (let d = 0; d <= total + 1e-9; d += st) {
      const x = L + (pw * d) / total;
      ctx.fillText(fmt(d), x, T + ph + 5);
    }
    ctx.fillText(`距離（${unit}）`, L + pw / 2, T + ph + 21);
  } else {
    ctx.fillText('A', L, T + ph + 5); ctx.fillText('B', L + pw, T + ph + 5);
    ctx.fillText('水平距離（填寫「地圖實際闊度」可顯示真實距離）', L + pw / 2, T + ph + 18);
  }

  const pills = [
    `<span class="pill">A 高度約 <b>${Math.round(hs[0])}</b> 米</span>`,
    `<span class="pill">B 高度約 <b>${Math.round(hs[N - 1])}</b> 米</span>`,
    `<span class="pill">沿線最高點約 <b>${Math.round(hmax)}</b> 米</span>`,
  ];
  if (distM) {
    pills.push(`<span class="pill">水平距離約 <b>${distM >= 1000 ? (distM / 1000).toFixed(2) + ' 公里' : Math.round(distM) + ' 米'}</b></span>`);
    const dh = hs[N - 1] - hs[0];
    if (Math.abs(dh) > 0.5) pills.push(`<span class="pill">A→B 平均坡度 <b>1 : ${Math.round(distM / Math.abs(dh))}</b>（${dh > 0 ? '上坡' : '下坡'}）</span>`);
  }
  pills.push(block < 0
    ? '<span class="pill ok">✅ A 與 B 可以互相看見（通視）</span>'
    : `<span class="pill no">❌ A 與 B 不能互相看見：視線被約 ${Math.round(hs[block])} 米高的地形阻擋（圖中 ✕）</span>`);
  info.innerHTML = pills.join('');
  updateProfile3D();
}

// ------------------------------------------------------------ Gemini AI 設定對話框
function openAiDialog() {
  const cfg = getGeminiConfig();
  $('aiKeyInput').value = cfg.apiKey;
  $('aiModelSel').value = cfg.model;
  $('aiEnableChk').checked = cfg.apiKey ? cfg.enabled : true;
  $('aiDlg').classList.remove('hidden');
  setTimeout(() => $('aiKeyInput').focus(), 60);
}
$('aiCfgBtn').onclick = openAiDialog;
$('aiCancelBtn').onclick = () => $('aiDlg').classList.add('hidden');
$('aiClearBtn').onclick = () => {
  clearGeminiConfig();
  $('aiKeyInput').value = '';
  $('aiDlg').classList.add('hidden');
  updateEngineBadge();
  toast('已清除 Gemini API 金鑰，改用內置自動判讀');
};
$('aiSaveBtn').onclick = () => {
  const key = $('aiKeyInput').value.trim();
  const model = $('aiModelSel').value;
  const enabled = $('aiEnableChk').checked;
  if (!key) {
    toast('請輸入 API 金鑰，或按「清除金鑰」');
    return;
  }
  saveGeminiConfig({ apiKey: key, model, enabled });
  $('aiDlg').classList.add('hidden');
  updateEngineBadge();
  toast('已儲存 Gemini AI 設定！');
  if (S.photoData && !S.hasDemo && enabled) {
    S.forceSign = null;
    runAutoPipeline({ skipRead: false });
  }
};
$('useAiToggle').onchange = (e) => {
  const cfg = getGeminiConfig();
  saveGeminiConfig({ ...cfg, enabled: e.target.checked });
  updateEngineBadge();
};

// ------------------------------------------------------------ 綁定介面
for (const d of DEMOS) {
  const o = document.createElement('option');
  o.value = d.id; o.textContent = d.name;
  $('demoSel').appendChild(o);
}
$('demoBtn').onclick = loadDemo;
$('fileCam').onchange = (e) => { handleFile(e.target.files[0]); e.target.value = ''; };
$('fileImg').onchange = (e) => { handleFile(e.target.files[0]); e.target.value = ''; };
document.querySelectorAll('.tool').forEach((b) => (b.onclick = () => setTool(b.dataset.tool)));
$('zoomIn').onclick = () => setZoom(S.zoom + 0.5);
$('zoomOut').onclick = () => setZoom(S.zoom - 0.5);
$('undoBtn').onclick = undo;
$('clearBtn').onclick = () => {
  if (!S.photoData || !confirm('確定清除所有高度標記、描線及高度點？')) return;
  beginAction();
  for (let i = 0; i < S.labels.length; i++) if (S.labels[i] === S.labels[i] || S.pen[i]) { touch(i); S.labels[i] = NaN; S.pen[i] = 0; }
  S.spots = []; S.anchors = []; S.lastH = null;
  endAction();
  render();
};

// 自動判讀快速控制列
$('flipBtn').onclick = () => {
  if (!S.photoData || S.hasDemo) return;
  S.forceSign = S.forceSign === -1 ? 1 : -1;
  runAutoPipeline({ skipRead: true });
};
$('quickIv').onchange = (e) => {
  S.ivOverride = e.target.value ? parseFloat(e.target.value) : null;
  if (S.photoData && !S.hasDemo) runAutoPipeline({ skipRead: true });
};
$('quickColor').onchange = (e) => {
  $('lineColor').value = e.target.value;
  if (S.photoData && !S.hasDemo) runAutoPipeline({ skipRead: true });
  else { detect(); render(); }
};
$('reautoBtn').onclick = () => {
  if (!S.photoData || S.hasDemo) return;
  S.forceSign = null;
  runAutoPipeline({ skipRead: false });
};
$('skipOcrBtn').onclick = () => {
  if (S.ocrAbort) S.ocrAbort.abort();
};

$('lineColor').onchange = () => {
  $('quickColor').value = $('lineColor').value;
  if (S.photoData && !S.hasDemo && S.tool === 'profile') runAutoPipeline({ skipRead: true });
  else { detect(); render(); }
};
$('sens').onchange = () => {
  if (S.photoData && !S.hasDemo && S.tool === 'profile') runAutoPipeline({ skipRead: true });
  else { detect(); render(); }
};
$('showDet').onchange = render;
$('genBtn').onclick = () => generate(false);
$('surface').onchange = () => { if (terrainMesh) { terrainMesh.material.map.dispose(); terrainMesh.material.map = makeTexture(); terrainMesh.material.needsUpdate = true; } };
$('interval').onchange = () => { if (terrainMesh) $('surface').onchange(); updateProfile(); };
$('realW').onchange = () => { if (S.terrain) { build3D(true); updateProfile(); } };
$('exag').oninput = () => {
  $('exTxt').textContent = exag().toFixed(1) + '×';
  if (group) { group.scale.y = exag(); placeABSprites(); placeLandformSprites(); }
  if (clickMarker) { scene.remove(clickMarker); clickMarker = null; $('tooltip').classList.add('hidden'); }
};
$('autoRot').onchange = (e) => { if (controls) controls.autoRotate = e.target.checked; };
$('showLandforms').onchange = placeLandformSprites;
document.querySelectorAll('[data-view]').forEach((b) => (b.onclick = () => setView(b.dataset.view)));
$('shotBtn').onclick = () => {
  if (!renderer || !S.terrain) { toast('請先生成 3D 地形'); return; }
  const a = document.createElement('a');
  a.href = renderer.domElement.toDataURL('image/png');
  a.download = '3D地形.png';
  a.click();
};
let rz;
window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(updateProfile, 150); });

updateEngineBadge();
setTool('profile');
updateProfile();
// 首次打開時自動載入示範；亦支援 ?img=圖片網址 直接載入並自動判讀
const imgParam = new URLSearchParams(location.search).get('img');
if (imgParam) {
  fetch(imgParam).then((r) => r.blob()).then((b) => handleFile(b)).catch(() => { toast('無法載入指定圖片'); });
} else {
  $('demoSel').value = 'island';
  loadDemo();
}
