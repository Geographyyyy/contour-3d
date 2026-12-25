// reader.js — 自動文字／AI 地圖判讀模組
// 1. 內置免費瀏覽器 OCR（Tesseract.js v5，懶載入、無需設定金鑰）
// 2. 可選 Gemini Vision AI 深度判讀（適用於香港 1:20 000 地形圖、斜向數字、地形解說）

const GEMINI_KEY = 'contour3d_gemini_v1';
const DEFAULT_MODEL = 'gemini-2.5-flash';

export function getGeminiConfig() {
  try {
    const raw = localStorage.getItem(GEMINI_KEY);
    if (!raw) return { apiKey: '', model: DEFAULT_MODEL, enabled: false };
    const cfg = JSON.parse(raw);
    return {
      apiKey: typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '',
      model: cfg.model || DEFAULT_MODEL,
      enabled: Boolean(cfg.enabled && cfg.apiKey && cfg.apiKey.trim()),
    };
  } catch {
    return { apiKey: '', model: DEFAULT_MODEL, enabled: false };
  }
}

export function saveGeminiConfig({ apiKey, model, enabled }) {
  const cleanKey = (apiKey || '').trim();
  const cfg = {
    apiKey: cleanKey,
    model: model || DEFAULT_MODEL,
    enabled: Boolean(enabled && cleanKey),
  };
  try {
    localStorage.setItem(GEMINI_KEY, JSON.stringify(cfg));
  } catch {
    // 忽略私人模式或容量限制錯誤
  }
  return cfg;
}

export function clearGeminiConfig() {
  try {
    localStorage.removeItem(GEMINI_KEY);
  } catch {
    // ignore
  }
}

// ------------------------------------------------------------ 內置 OCR（Tesseract.js）
let tesseractLoadPromise = null;
let ocrWorkerPromise = null;
let ocrLogger = null;

function loadTesseractScript(timeoutMs = 8000) {
  if (window.Tesseract) return Promise.resolve(window.Tesseract);
  if (tesseractLoadPromise) return tesseractLoadPromise;
  tesseractLoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
    script.async = true;
    const timer = setTimeout(() => {
      script.onload = script.onerror = null;
      tesseractLoadPromise = null;
      reject(new Error('載入文字辨識元件逾時'));
    }, timeoutMs);
    script.onload = () => {
      clearTimeout(timer);
      if (window.Tesseract) resolve(window.Tesseract);
      else {
        tesseractLoadPromise = null;
        reject(new Error('文字辨識元件未正確初始化'));
      }
    };
    script.onerror = () => {
      clearTimeout(timer);
      tesseractLoadPromise = null;
      reject(new Error('無法連線載入文字辨識元件'));
    };
    document.head.appendChild(script);
  });
  return tesseractLoadPromise;
}

async function getOcrWorker() {
  if (ocrWorkerPromise) return ocrWorkerPromise;
  ocrWorkerPromise = (async () => {
    const Tesseract = await loadTesseractScript(8000);
    const worker = await Tesseract.createWorker('eng', 1, {
      logger: (m) => { if (ocrLogger) ocrLogger(m); },
    });
    await worker.setParameters({
      tessedit_pageseg_mode: '11', // SPARSE_TEXT：適合散落各地圖位置的數字（不設純數字白名單，避免把「米／公里」強行扭曲成數字或丟失千位逗號）
    });
    return worker;
  })().catch((err) => {
    ocrWorkerPromise = null;
    throw err;
  });
  return ocrWorkerPromise;
}

function makeOcrCanvas(srcCanvas) {
  const sw = srcCanvas.width, sh = srcCanvas.height;
  const maxSide = Math.max(sw, sh);
  const target = Math.max(1200, Math.min(1600, maxSide < 1200 ? 1400 : maxSide));
  const sc = target / maxSide;
  const w = Math.max(2, Math.round(sw * sc));
  const h = Math.max(2, Math.round(sh * sc));
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.drawImage(srcCanvas, 0, 0, w, h);
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  // 轉灰階並提升對比，令細小等高線數字更清晰
  for (let i = 0; i < d.length; i += 4) {
    const g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const c = Math.max(0, Math.min(255, (g - 135) * 1.65 + 140));
    d[i] = d[i + 1] = d[i + 2] = c;
  }
  ctx.putImageData(img, 0, 0);
  return { cv, scaleBackX: sw / w, scaleBackY: sh / h };
}

function emptyReadResult(error = null) {
  return {
    source: 'none',
    interval: null,
    lineColor: null,
    realWidthKm: null,
    mapType: 'simple',
    labels: [],
    textBoxes: [],
    grid: null,
    landforms: [],
    summary: null,
    error,
  };
}

/** 合併同一行相鄰文字框（例如「2,000」與「米」合成單一完整缺口框） */
function mergeTextBoxes(boxes) {
  const merged = boxes.map((b) => ({ ...b }));
  let changed = true;
  while (changed) {
    changed = false;
    for (let i = 0; i < merged.length; i++) {
      for (let j = i + 1; j < merged.length; j++) {
        const a = merged[i], b = merged[j];
        const ha = a.y1 - a.y0, hb = b.y1 - b.y0;
        const h = Math.max(ha, hb, 8);
        const yOverlap = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
        const xGap = Math.max(a.x0 - b.x1, b.x0 - a.x1);
        if (yOverlap >= -h * 0.2 && xGap <= h * 1.6) {
          a.x0 = Math.min(a.x0, b.x0);
          a.y0 = Math.min(a.y0, b.y0);
          a.x1 = Math.max(a.x1, b.x1);
          a.y1 = Math.max(a.y1, b.y1);
          merged.splice(j, 1);
          changed = true;
          break;
        }
      }
      if (changed) break;
    }
  }
  return merged;
}

/** 從 OCR 詞彙中安全抽出海拔數值（支援千位逗號如 2,000 及尾隨單位 m/米，排除 H1/H2 等編號） */
function parseElevationWord(rawText) {
  const s = (rawText || '').trim();
  if (!s) return null;
  // 若以英文字母開頭（如 H1, H2, A1, P2, N）→ 地點代號，不是海拔數字
  if (/^[A-Za-z]/.test(s)) return null;
  // 去掉結尾常見單位或符號（m, M, 米, °）
  const cleaned = s.replace(/[mM米°]+$/, '').replace(/^[~≈▲△]+/, '').trim();
  // 嚴格匹配純數字或標準千位逗號格式（2,000 / 1,500 / 500 / 123.5）
  if (!/^(\d{1,3}(?:,\d{3})+|\d{1,4}(?:\.\d)?)$/.test(cleaned)) return null;
  const val = parseFloat(cleaned.replace(/,/g, ''));
  if (!Number.isFinite(val) || val < 0 || val > 8850) return null;
  if (val === 10000 || val === 20000 || val === 50000) return null;
  return val;
}

export async function readWithOCR(canvas, onProgress, abortSignal) {
  if (abortSignal?.aborted) return emptyReadResult('已跳過文字辨識');

  const W = canvas.width, H = canvas.height;
  let timer = null;
  let abortListener = null;

  try {
    if (onProgress) onProgress('正在載入內置文字辨識元件…');
    ocrLogger = (m) => {
      if (!onProgress || !m) return;
      if (m.status === 'recognizing text') {
        const pct = Math.round((m.progress || 0) * 100);
        onProgress(`正在辨識地圖高度數字（${pct}%）…`);
      } else if (m.status === 'loading language traineddata') {
        const pct = Math.round((m.progress || 0) * 100);
        onProgress(`正在下載辨識字庫（${pct}%）…`);
      }
    };

    const guardPromise = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('文字辨識逾時，已改用純地形結構自動重建')), 20000);
      if (abortSignal) {
        abortListener = () => reject(new Error('已跳過文字辨識'));
        abortSignal.addEventListener('abort', abortListener, { once: true });
      }
    });

    const runPromise = (async () => {
      const worker = await getOcrWorker();
      if (abortSignal?.aborted) throw new Error('已跳過文字辨識');
      const { cv, scaleBackX, scaleBackY } = makeOcrCanvas(canvas);
      const res = await worker.recognize(cv);
      return { res, scaleBackX, scaleBackY };
    })();

    const { res, scaleBackX, scaleBackY } = await Promise.race([runPromise, guardPromise]);
    const words = res?.data?.words || [];
    const rawBoxes = [];
    const allWords = [];

    for (const w of words) {
      const bb = w.bbox;
      if (!bb) continue;
      const x0 = bb.x0 * scaleBackX;
      const y0 = bb.y0 * scaleBackY;
      const x1 = bb.x1 * scaleBackX;
      const y1 = bb.y1 * scaleBackY;
      const bw = x1 - x0;
      const bh = y1 - y0;
      if (bw <= 0 || bh <= 0 || bw > W * 0.22 || bh > H * 0.14) continue;
      if ((w.confidence || 0) >= 20) {
        rawBoxes.push({ x0, y0, x1, y1 });
      }
      allWords.push({
        x0, y0, x1, y1,
        cx: (x0 + x1) * 0.5,
        cy: (y0 + y1) * 0.5,
        bh,
        text: (w.text || '').trim(),
        conf: w.confidence || 0,
      });
    }

    const textBoxes = mergeTextBoxes(rawBoxes);

    // 辨識可能屬於比例尺的區域（例如底部／角落出現 km / 公里，或 "0" 橫向鄰近 "100"/"50"/"10"/"1"/"2"）
    const scaleWords = allWords.filter((w) => /km|公里|scale|比例/i.test(w.text));
    const isNearScaleBar = (w, val) => {
      for (const sw of scaleWords) {
        if (Math.abs(sw.cy - w.cy) < Math.max(w.bh, sw.bh) * 2.2 && Math.abs(sw.cx - w.cx) < W * 0.30) {
          return true;
        }
      }
      // 底部或頂部 24% 邊緣出現「0」且同一水平行附近另有整數（如比例尺 0  100 公里，其中文「公里」在 eng OCR 中未必能辨識）
      const inEdgeBand = w.cy > H * 0.74 || w.cy < H * 0.14;
      if (inEdgeBand && val === 0) {
        for (const other of allWords) {
          if (other === w) continue;
          const ov = parseElevationWord(other.text);
          if (ov != null && ov > 0 && Math.abs(other.cy - w.cy) < Math.max(w.bh, other.bh) * 1.6 && other.cx > w.cx && other.cx - w.cx < W * 0.30) {
            return true;
          }
        }
      }
      if (inEdgeBand && val > 0) {
        for (const other of allWords) {
          if (other === w) continue;
          const ov = parseElevationWord(other.text);
          if (ov === 0 && Math.abs(other.cy - w.cy) < Math.max(w.bh, other.bh) * 1.6 && w.cx > other.cx && w.cx - other.cx < W * 0.30) {
            return true;
          }
        }
      }
      return false;
    };

    const labels = [];
    for (const w of allWords) {
      if (w.conf < 40) continue;
      const val = parseElevationWord(w.text);
      if (val == null) continue;
      if (isNearScaleBar(w, val)) continue;
      const kind = Math.abs(val % 5) > 1e-6 ? 'spot' : 'contour';
      labels.push({
        x: w.cx,
        y: w.cy,
        value: val,
        kind,
        text: w.text,
      });
    }

    return {
      source: 'ocr',
      interval: null,
      lineColor: null,
      realWidthKm: null,
      mapType: 'simple',
      labels,
      textBoxes,
      grid: null,
      landforms: [],
      summary: null,
      error: null,
    };
  } catch (err) {
    return emptyReadResult(err?.message || '無法完成文字辨識');
  } finally {
    ocrLogger = null;
    if (timer) clearTimeout(timer);
    if (abortSignal && abortListener) abortSignal.removeEventListener('abort', abortListener);
  }
}

// ------------------------------------------------------------ Gemini Vision AI
const GEMINI_PROMPT = `你是香港中學地理科（HKDSE）地形圖判讀專家。請分析這張等高線地圖，並嚴格只輸出 JSON（不要附加 Markdown 標記），包含以下欄位：
{
  "interval": 等高距數字（米，若無法確定則填 null）,
  "mapType": "simple"（簡單黑白或雙色等高線圖）或 "topo"（複雜彩色地形圖如香港 1:20 000 地圖、有大量道路／植被／等高線極密）,
  "lineColor": "brown"（棕色等高線）或 "dark"（黑色／深色等高線）,
  "realWidthKm": 地圖實際東西闊度（公里，若圖中有比例尺可推算則填數字，否則填 null）,
  "labels": [
    { "x": 0到1000之間的橫坐標（左0右1000）, "y": 0到1000之間的縱坐標（上0下1000）, "value": 數字（米）, "kind": "contour"（等高線數值，包括旋轉／倒置數字）或 "spot"（▲高度點／山頂／測量站） }
  ],
  "grid": 12列×16欄的二維數字陣列（由北至南12列、由西至東16欄），代表每個網格位置的估計海拔高度（米），需與圖中等高線及高度點一致，海洋／水面填 0,
  "landforms": [
    { "name": "簡短香港地理術語（例如：山峰、鞍部、山谷、山脊、陡坡、緩坡、陡崖）", "x": 0到1000, "y": 0到1000, "desc": "1句解釋等高線特徵" }
  ],
  "summary": "2至3句繁體中文總結這幅地圖的整體地勢起伏、最高點及坡度變化，幫助中學生理解。"
}
要求：
1. 請仔細讀出所有旋轉或倒置的等高線數字及三角點／高度點數字。
2. grid 必須精確為 12 列，每列 16 個有限數字。
3. landforms 最多列出 2 至 6 個最明顯地形。`;

function canvasToJpegBase64(canvas, maxSide = 1024) {
  const sw = canvas.width, sh = canvas.height;
  const sc = Math.min(1, maxSide / Math.max(sw, sh));
  const w = Math.max(2, Math.round(sw * sc));
  const h = Math.max(2, Math.round(sh * sc));
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  cv.getContext('2d').drawImage(canvas, 0, 0, w, h);
  const dataUrl = cv.toDataURL('image/jpeg', 0.85);
  return dataUrl.replace(/^data:image\/jpeg;base64,/, '');
}

export async function readWithGemini(canvas, apiKey, model = DEFAULT_MODEL, onProgress) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error('未設定 Gemini API 金鑰');
  }
  if (onProgress) onProgress('🤖 Gemini AI 正在判讀等高線、旋轉數字及地勢…');

  const base64 = canvasToJpegBase64(canvas, 1024);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey.trim())}`;

  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: GEMINI_PROMPT },
            { inline_data: { mime_type: 'image/jpeg', data: base64 } },
          ],
        }],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.1,
        },
      }),
    });
  } catch {
    throw new Error('無法連線至 Gemini AI 伺服器，請檢查網絡連線');
  }

  if (!resp.ok) {
    if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
      throw new Error('Gemini API 金鑰無效或未啟用，請檢查設定');
    }
    if (resp.status === 429) {
      throw new Error('Gemini API 使用配額已滿，請稍後再試');
    }
    throw new Error(`Gemini AI 回應錯誤（HTTP ${resp.status}）`);
  }

  const data = await resp.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  if (!rawText) throw new Error('Gemini AI 未回傳有效分析內容');

  let parsed;
  try {
    const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
    parsed = JSON.parse(cleaned);
  } catch {
    throw new Error('Gemini AI 回傳格式無法解析');
  }

  const W = canvas.width, H = canvas.height;
  const padX = Math.max(14, Math.round(W * 0.022));
  const padY = Math.max(9, Math.round(H * 0.016));
  const labels = [];
  const textBoxes = [];
  if (Array.isArray(parsed.labels)) {
    for (const lb of parsed.labels) {
      const val = Number(lb?.value);
      const nx = Number(lb?.x);
      const ny = Number(lb?.y);
      if (!Number.isFinite(val) || !Number.isFinite(nx) || !Number.isFinite(ny)) continue;
      if (nx < 0 || nx > 1000 || ny < 0 || ny > 1000) continue;
      const px = (nx / 1000) * W;
      const py = (ny / 1000) * H;
      const kind = lb.kind === 'spot' ? 'spot' : 'contour';
      labels.push({ x: px, y: py, value: val, kind });
      if (kind === 'contour') {
        textBoxes.push({ x0: px - padX, y0: py - padY, x1: px + padX, y1: py + padY });
      }
    }
  }

  let grid = null;
  if (Array.isArray(parsed.grid) && parsed.grid.length >= 3 && Array.isArray(parsed.grid[0]) && parsed.grid[0].length >= 3) {
    const cols = parsed.grid[0].length;
    const valid = parsed.grid.every((row) => Array.isArray(row) && row.length === cols && row.every((v) => Number.isFinite(Number(v))));
    if (valid) grid = parsed.grid.map((row) => row.map((v) => Number(v)));
  }

  const landforms = [];
  if (Array.isArray(parsed.landforms)) {
    for (const lf of parsed.landforms.slice(0, 6)) {
      if (!lf?.name) continue;
      const nx = Number(lf.x), ny = Number(lf.y);
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) continue;
      landforms.push({
        name: String(lf.name).slice(0, 20),
        x: Math.max(0, Math.min(W - 1, (nx / 1000) * W)),
        y: Math.max(0, Math.min(H - 1, (ny / 1000) * H)),
        desc: lf.desc ? String(lf.desc) : '',
      });
    }
  }

  const iv = Number(parsed.interval);
  const rw = Number(parsed.realWidthKm);
  return {
    source: 'gemini',
    interval: Number.isFinite(iv) && iv > 0 ? iv : null,
    lineColor: parsed.lineColor === 'brown' || parsed.lineColor === 'dark' ? parsed.lineColor : null,
    realWidthKm: Number.isFinite(rw) && rw > 0 ? rw : null,
    mapType: parsed.mapType === 'topo' ? 'topo' : 'simple',
    labels,
    textBoxes,
    grid,
    landforms,
    summary: parsed.summary ? String(parsed.summary) : null,
    error: null,
  };
}
