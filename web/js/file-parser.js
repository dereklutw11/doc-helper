/**
 * 檔案解析與圖片壓縮模組
 * 支援 .pdf (pdf.js)、.docx (Mammoth)、.pptx (JSZip)、ODF (.odt / .ods / .odp)、.txt、
 * 內嵌圖片偵測＋AI OCR 辨識，以及圖片 Canvas 高解析處理（防 524 逾時）
 */

import { DEFAULT_MODEL, STORAGE_KEYS } from './config.js';
import { requestCloudAiProxy } from './api-client.js';

export const MAX_DOC_FILE_BYTES = 50 * 1024 * 1024; // 單檔上限 50MB
export const OFFICE_IMAGE_OCR_EXTS = new Set(['odt', 'ods', 'odp', 'docx', 'pptx', 'xlsx']);
const SKIPPED_NOTE_HEADER = '【未執行 OCR 圖片備註】';

export function validateDocFileSize(file) {
  if (!file) return { ok: false, message: '未選擇檔案' };
  if (file.size > MAX_DOC_FILE_BYTES) {
    const mb = (file.size / (1024 * 1024)).toFixed(1);
    return { ok: false, message: `檔案「${file.name}」大小為 ${mb}MB，超過單檔 50MB 上限。` };
  }
  return { ok: true };
}

export function isPdfFile(file) {
  const ext = (file?.name || '').split('.').pop().toLowerCase();
  return file?.type === 'application/pdf' || ext === 'pdf';
}

export async function extractPdfTextWithPages(file) {
  if (typeof window.pdfjsLib === 'undefined') {
    throw new Error('PDF 解析元件尚未載入，請重新整理頁面');
  }
  const arrayBuffer = await file.arrayBuffer();
  const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const pageTexts = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    const str = content.items.map(it => it.str || '').join(' ').replace(/\s+/g, ' ').trim();
    if (str) {
      pageTexts.push(`【第 ${i} 頁】${str}`);
    }
  }
  return {
    numPages: pdf.numPages,
    text: pageTexts.join('\n').trim()
  };
}

function getOdfNodeText(node) {
  return String(node?.textContent || '').replace(/\s+/g, ' ').trim();
}

function extractOdfTableRows(tableEl, maxRepeat = 20) {
  const rows = [];
  const rowNodes = Array.from(tableEl.children || []).filter(
    el => el.localName === 'table-row' || el.localName === 'table-header-rows'
  );
  const flatRows = [];
  for (const node of rowNodes) {
    if (node.localName === 'table-header-rows') {
      flatRows.push(...Array.from(node.children || []).filter(c => c.localName === 'table-row'));
    } else {
      flatRows.push(node);
    }
  }
  for (const rowEl of flatRows) {
    const cells = [];
    for (const child of Array.from(rowEl.children || [])) {
      if (child.localName !== 'table-cell' && child.localName !== 'covered-table-cell') continue;
      const repeatAttr = child.getAttribute('table:number-columns-repeated');
      const repeat = repeatAttr ? Math.min(maxRepeat, Math.max(1, parseInt(repeatAttr, 10) || 1)) : 1;
      const txt = getOdfNodeText(child);
      if (txt) {
        for (let i = 0; i < repeat; i++) cells.push(txt);
      }
    }
    if (cells.length > 0) rows.push(cells.join(' | '));
  }
  return rows;
}

function collectOdtContainerLines(containerEl, lines) {
  for (const child of Array.from(containerEl?.children || [])) {
    const tag = child.localName;
    if (tag === 'p' || tag === 'h') {
      // 保留段落文字（含内嵌 text-box 內的文字）
      const ownText = getOdfNodeText(child);
      if (ownText) lines.push(ownText);
    } else if (tag === 'table') {
      lines.push(...extractOdfTableRows(child));
    } else if (tag === 'list') {
      for (const item of Array.from(child.children || [])) {
        if (item.localName === 'list-item') collectOdtContainerLines(item, lines);
      }
    } else if (tag === 'section' || tag === 'frame' || tag === 'text-box' || tag === 'text') {
      collectOdtContainerLines(child, lines);
    }
  }
}

async function extractOdfText(arrayBuffer, ext) {
  const zip = await JSZip.loadAsync(arrayBuffer);
  const contentEntry = zip.files['content.xml'];
  if (!contentEntry) {
    throw new Error('ODF 檔案缺少 content.xml，可能已損毀或格式不正確');
  }
  const xmlStr = await contentEntry.async('string');
  const doc = new DOMParser().parseFromString(xmlStr, 'application/xml');
  const parseErr = doc.getElementsByTagName('parsererror')[0];
  if (parseErr) {
    throw new Error('ODF XML 解析失敗，請確認檔案未損毀');
  }

  const lines = [];
  if (ext === 'ods') {
    const tables = Array.from(doc.getElementsByTagName('table:table'));
    for (const tableEl of tables) {
      const sheetName = tableEl.getAttribute('table:name') || '工作表';
      const rows = extractOdfTableRows(tableEl);
      if (rows.length > 0) {
        lines.push(`【工作表：${sheetName}】`);
        lines.push(...rows);
      }
    }
    return lines.join('\n').trim();
  }

  if (ext === 'odp') {
    const pages = Array.from(doc.getElementsByTagName('draw:page'));
    pages.forEach((pageEl, idx) => {
      const pageLines = [];
      collectOdtContainerLines(pageEl, pageLines);
      if (pageLines.length > 0) {
        lines.push(`【第 ${idx + 1} 頁】${pageLines.join(' ')}`);
      }
    });
    return lines.join('\n').trim();
  }

  // .odt 文字文件（含段落、標題、表格、清單與可編輯文字方塊）
  const bodyText = doc.getElementsByTagName('office:text')[0] || doc.documentElement;
  collectOdtContainerLines(bodyText, lines);
  return lines.join('\n').trim();
}

async function extractXlsxText(arrayBuffer) {
  const zip = await JSZip.loadAsync(arrayBuffer);
  const sharedStrings = [];
  const sstEntry = zip.files['xl/sharedStrings.xml'];
  if (sstEntry) {
    const sstXml = await sstEntry.async('string');
    const sstDoc = new DOMParser().parseFromString(sstXml, 'application/xml');
    const siNodes = Array.from(sstDoc.getElementsByTagName('si'));
    for (const si of siNodes) {
      const tNodes = Array.from(si.getElementsByTagName('t'));
      sharedStrings.push(tNodes.map(t => t.textContent || '').join('').trim());
    }
  }

  const sheetNames = [];
  const wbEntry = zip.files['xl/workbook.xml'];
  if (wbEntry) {
    const wbXml = await wbEntry.async('string');
    const wbDoc = new DOMParser().parseFromString(wbXml, 'application/xml');
    const sheets = Array.from(wbDoc.getElementsByTagName('sheet'));
    for (const sh of sheets) {
      sheetNames.push(sh.getAttribute('name') || '');
    }
  }

  const sheetPaths = Object.keys(zip.files)
    .filter(k => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = parseInt(a.match(/sheet(\d+)\.xml/i)?.[1] || '0', 10);
      const nb = parseInt(b.match(/sheet(\d+)\.xml/i)?.[1] || '0', 10);
      return na - nb;
    });

  const sections = [];
  for (let idx = 0; idx < sheetPaths.length; idx++) {
    const path = sheetPaths[idx];
    const xmlStr = await zip.files[path].async('string');
    const doc = new DOMParser().parseFromString(xmlStr, 'application/xml');
    const rowNodes = Array.from(doc.getElementsByTagName('row'));
    const lines = [];
    for (const row of rowNodes) {
      const cells = [];
      for (const c of Array.from(row.getElementsByTagName('c'))) {
        const cellType = c.getAttribute('t') || '';
        let val = '';
        if (cellType === 's') {
          const vNode = c.getElementsByTagName('v')[0];
          const ssIdx = parseInt(vNode?.textContent || '', 10);
          if (Number.isFinite(ssIdx) && sharedStrings[ssIdx] !== undefined) {
            val = sharedStrings[ssIdx];
          }
        } else if (cellType === 'inlineStr') {
          const isNode = c.getElementsByTagName('is')[0];
          val = isNode ? String(isNode.textContent || '').trim() : '';
        } else {
          const vNode = c.getElementsByTagName('v')[0];
          val = vNode ? String(vNode.textContent || '').trim() : '';
        }
        if (val) cells.push(val.replace(/\s+/g, ' '));
      }
      if (cells.length > 0) lines.push(cells.join(' | '));
    }
    if (lines.length > 0) {
      const name = sheetNames[idx] || `工作表 ${idx + 1}`;
      sections.push(`【工作表：${name}】\n${lines.join('\n')}`);
    }
  }
  return sections.join('\n\n').trim();
}

export async function extractTextFromFileObj(file) {
  const fileName = file.name;
  const ext = fileName.split('.').pop().toLowerCase();

  if (ext === 'pdf') {
    const { text } = await extractPdfTextWithPages(file);
    return text;
  }

  if (ext === 'docx') {
    const arrayBuffer = await file.arrayBuffer();
    const result = await mammoth.extractRawText({ arrayBuffer });
    return (result.value || '').trim();
  }

  if (ext === 'xlsx') {
    const arrayBuffer = await file.arrayBuffer();
    return extractXlsxText(arrayBuffer);
  }

  if (ext === 'odt' || ext === 'ods' || ext === 'odp') {
    const arrayBuffer = await file.arrayBuffer();
    return extractOdfText(arrayBuffer, ext);
  }

  if (ext === 'pptx') {
    const arrayBuffer = await file.arrayBuffer();
    const zip = await JSZip.loadAsync(arrayBuffer);
    const slideFiles = Object.keys(zip.files).filter(k => /^ppt\/slides\/slide\d+\.xml$/.test(k));
    slideFiles.sort((a, b) => {
      const numA = parseInt(a.match(/slide(\d+)\.xml/)[1], 10);
      const numB = parseInt(b.match(/slide(\d+)\.xml/)[1], 10);
      return numA - numB;
    });

    const extractedSlides = [];
    for (const slidePath of slideFiles) {
      const slideNum = slidePath.match(/slide(\d+)\.xml/)[1];
      const xmlContent = await zip.files[slidePath].async('string');
      const matches = [...xmlContent.matchAll(/<a:t>([^<]*)<\/a:t>/g)].map(m => m[1]);
      if (matches.length > 0) {
        extractedSlides.push(`【第 ${slideNum} 頁】${matches.join(' ')}`);
      }
    }
    return extractedSlides.join('\n').trim();
  }

  if (['xls', 'doc', 'ppt', 'zip', 'rar', '7z', 'exe'].includes(ext)) {
    throw new Error(`不支援舊版或壓縮二進位格式 .${ext}，請另存為 .docx / .xlsx / .odt / .ods / .pdf 後再上傳`);
  }

  const text = await file.text();
  return text.trim();
}

function guessMimeFromExt(name) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.bmp')) return 'image/bmp';
  return 'image/jpeg';
}

function buildThumbnailDataUrl(imgObj, maxDim = 360) {
  let w = imgObj.width || 1;
  let h = imgObj.height || 1;
  if (w > maxDim || h > maxDim) {
    if (w > h) {
      h = Math.max(1, Math.round((h * maxDim) / w));
      w = maxDim;
    } else {
      w = Math.max(1, Math.round((w * maxDim) / h));
      h = maxDim;
    }
  }
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(imgObj, 0, 0, w, h);
  return canvas.toDataURL('image/jpeg', 0.78);
}

/**
 * 瀏覽器端快速 3 層圖片分類（每張約 2ms、零 AI 成本）：
 * 1. tiny_icon：< 6KB 或寬/高 < 80px 的裝飾圖示／分隔線
 * 2. photo：JPEG 且背景非白底、色彩豐富度高之疑似現場照片
 * 3. document：螢幕截圖、表格、文字方塊、流程圖或白紙翻拍文件
 */
export async function classifyEmbeddedImage(file, { minBytes = 6000 } = {}) {
  if (!file || file.size < minBytes) {
    return { width: 0, height: 0, category: 'tiny_icon', reason: '裝飾小圖示', dataUrl: '' };
  }
  const isJpeg = file.type === 'image/jpeg' || /\.jpe?g$/i.test(file.name || '');
  const objUrl = URL.createObjectURL(file);
  try {
    const imgObj = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('圖片解碼失敗'));
      img.src = objUrl;
    });
    const width = imgObj.naturalWidth || imgObj.width || 0;
    const height = imgObj.naturalHeight || imgObj.height || 0;
    if (width < 80 || height < 80) {
      return { width, height, category: 'tiny_icon', reason: '裝飾小圖示', dataUrl: '' };
    }

    const sampleSize = 96;
    const canvas = document.createElement('canvas');
    canvas.width = sampleSize;
    canvas.height = sampleSize;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    let brightNeutralRatio = 0;
    let saturatedRatio = 0;
    let uniqueBuckets = 0;
    if (ctx) {
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, sampleSize, sampleSize);
      ctx.drawImage(imgObj, 0, 0, sampleSize, sampleSize);
      const { data } = ctx.getImageData(0, 0, sampleSize, sampleSize);
      const total = sampleSize * sampleSize;
      let brightNeutral = 0;
      let saturated = 0;
      const buckets = new Set();
      for (let i = 0; i < data.length; i += 4) {
        const r = data[i];
        const g = data[i + 1];
        const b = data[i + 2];
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const spread = maxC - minC;
        if (r >= 210 && g >= 210 && b >= 210 && spread <= 28) brightNeutral += 1;
        if (spread >= 48) saturated += 1;
        buckets.add(((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4));
      }
      brightNeutralRatio = brightNeutral / total;
      saturatedRatio = saturated / total;
      uniqueBuckets = buckets.size;
    }

    const isLikelyPhoto = isJpeg && brightNeutralRatio < 0.18 && (saturatedRatio > 0.25 || uniqueBuckets > 320);
    const dataUrl = buildThumbnailDataUrl(imgObj);
    if (isLikelyPhoto) {
      return { width, height, category: 'photo', reason: '疑似現場照片', dataUrl };
    }
    return { width, height, category: 'document', reason: '文件／表格／截圖', dataUrl };
  } catch {
    return { width: 0, height: 0, category: 'document', reason: '文件／表格／截圖', dataUrl: '' };
  } finally {
    URL.revokeObjectURL(objUrl);
  }
}

/**
 * 偵測並擷取 ODF / Office 編輯檔內嵌的圖片或截圖，並執行 3 層自動分類：
 * - ocrTargets：通過篩選且在單檔上限（預設 24 張）內之文字／表格／截圖
 * - skippedPhotos：疑似現場照片（預設不跑自動 OCR，保留縮圖與備註供補辨識）
 * - skippedOverCap：超過單檔上限的文字圖片（保留縮圖與備註供補辨識）
 * - skippedTinyCount：略過之小圖示／分隔線數量
 */
export async function extractEmbeddedImagesFromOfficeFile(file, { maxImages = 24, minBytes = 6000 } = {}) {
  const ext = (file?.name || '').split('.').pop().toLowerCase();
  let prefixRegex = null;
  if (ext === 'odt' || ext === 'ods' || ext === 'odp') {
    prefixRegex = /^Pictures\/.+\.(png|jpe?g|webp|bmp)$/i;
  } else if (ext === 'docx') {
    prefixRegex = /^word\/media\/.+\.(png|jpe?g|webp|bmp)$/i;
  } else if (ext === 'pptx') {
    prefixRegex = /^ppt\/media\/.+\.(png|jpe?g|webp|bmp)$/i;
  } else if (ext === 'xlsx') {
    prefixRegex = /^xl\/media\/.+\.(png|jpe?g|webp|bmp)$/i;
  } else {
    return {
      totalFound: 0,
      images: [],
      ocrTargets: [],
      skippedPhotos: [],
      skippedOverCap: [],
      skippedImages: [],
      skippedTinyCount: 0
    };
  }

  const arrayBuffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(arrayBuffer);
  const candidates = Object.keys(zip.files)
    .filter(k => !zip.files[k].dir && prefixRegex.test(k))
    .sort();

  const ocrTargets = [];
  const skippedPhotos = [];
  const skippedOverCap = [];
  let skippedTinyCount = 0;

  for (const entryPath of candidates) {
    const blob = await zip.files[entryPath].async('blob');
    if (blob.size < minBytes) {
      skippedTinyCount += 1;
      continue;
    }
    const baseName = entryPath.split('/').pop() || `image_${ocrTargets.length + skippedPhotos.length + skippedOverCap.length + 1}.png`;
    const imgFile = new File([blob], baseName, { type: guessMimeFromExt(baseName) });
    const info = await classifyEmbeddedImage(imgFile, { minBytes });
    if (info.category === 'tiny_icon') {
      skippedTinyCount += 1;
      continue;
    }
    const id = `emb_${ocrTargets.length + skippedPhotos.length + skippedOverCap.length + 1}_${baseName}`;
    if (info.category === 'photo') {
      skippedPhotos.push({
        id,
        name: baseName,
        file: imgFile,
        dataUrl: info.dataUrl,
        reason: '疑似現場照片',
        ocrDone: false
      });
    } else if (ocrTargets.length < maxImages) {
      ocrTargets.push({ id, name: baseName, file: imgFile, dataUrl: info.dataUrl });
    } else {
      skippedOverCap.push({
        id,
        name: baseName,
        file: imgFile,
        dataUrl: info.dataUrl,
        reason: `超過單檔自動 OCR 上限（${maxImages} 張）`,
        ocrDone: false
      });
    }
  }

  const skippedImages = [...skippedPhotos, ...skippedOverCap];
  return {
    totalFound: ocrTargets.length + skippedImages.length,
    images: ocrTargets,
    ocrTargets,
    skippedPhotos,
    skippedOverCap,
    skippedImages,
    skippedTinyCount
  };
}

export function formatSkippedImagesNote(skippedImages = [], skippedTinyCount = 0) {
  const pending = (skippedImages || []).filter(item => item && !item.ocrDone);
  if (pending.length === 0 && !skippedTinyCount) return '';
  const lines = [SKIPPED_NOTE_HEADER];
  for (const item of pending) {
    lines.push(`- ${item.name}（${item.reason || '未執行自動 OCR'}，未執行自動 OCR）`);
  }
  if (skippedTinyCount > 0) {
    lines.push(`（另略過 ${skippedTinyCount} 張裝飾小圖示）`);
  }
  return `\n\n${lines.join('\n')}`;
}

export function updateTextWithSkippedImagesNote(baseText, skippedImages = [], skippedTinyCount = 0) {
  const raw = String(baseText || '');
  const markerIdx = raw.indexOf(SKIPPED_NOTE_HEADER);
  const stripped = (markerIdx >= 0 ? raw.slice(0, markerIdx) : raw).trimEnd();
  const nextNote = formatSkippedImagesNote(skippedImages, skippedTinyCount);
  return `${stripped}${nextNote}`.trim();
}

/**
 * 批次將內嵌圖片送交 Gemini 執行繁體中文 OCR 辨識（平行批次加速 + 強化公文常見錯字校對）
 */
export async function ocrEmbeddedImages(images, { onProgress, concurrency = 2 } = {}) {
  if (!Array.isArray(images) || images.length === 0) return '';
  const userApiKey = localStorage.getItem(STORAGE_KEYS.CUSTOM_API_KEY) || '';
  const batchSize = 3;
  const chunks = [];
  for (let i = 0; i < images.length; i += batchSize) {
    chunks.push({ startIndex: i, batch: images.slice(i, i + batchSize) });
  }

  const chunkResults = new Array(chunks.length).fill(null);
  let done = 0;
  let cursor = 0;

  const processChunk = async chunkIdx => {
    const { startIndex, batch } = chunks[chunkIdx];
    const optimized = await Promise.all(
      batch.map((item, idx) => optimizeImageFile(item.file, item.name || `image_${startIndex + idx + 1}.png`))
    );

    const parts = [
      {
        text: `請對以下 ${optimized.length} 張文件內嵌圖片執行高精度繁體中文 OCR 文字辨識：
1. 若圖片為純裝飾圖示、Logo、印章或無意義背景，請回傳空字串 ""。
2. 若包含條文、表格、數據、流程圖文字、黑板標示或掃描頁面，請忠實轉錄完整繁體中文文字與數字（保留表格欄位邏輯與換行）。
3. 針對台灣公務公文常見形近／同音 OCR 誤讀進行二次語境校對（如：陳請核示≠陳請核心、擬辦≠擬版、鈞長≠均長、私事待辦≠私事代辦、計畫≠計晝、請查照、請鑒核、惠復、檢附）。
4. 僅輸出 JSON 格式，items 陣列每筆包含 index（從 1 起算）與 text。`
      }
    ];
    for (const img of optimized) {
      parts.push({
        inlineData: {
          mimeType: img.mimeType || 'image/jpeg',
          data: img.base64
        }
      });
    }

    const payload = {
      contents: [{ role: 'user', parts }],
      generationConfig: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: 'OBJECT',
          properties: {
            items: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  index: { type: 'NUMBER' },
                  text: { type: 'STRING' }
                },
                required: ['index', 'text']
              }
            }
          },
          required: ['items']
        }
      }
    };

    const { parsed } = await requestCloudAiProxy(DEFAULT_MODEL, payload, userApiKey);
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    const localOut = [];
    batch.forEach((orig, bIdx) => {
      const matched = items.find(x => Number(x.index) === bIdx + 1) || items[bIdx];
      const txt = String(matched?.text || '').trim();
      if (txt) {
        localOut.push(`【圖片 OCR：${orig.name}】\n${txt}`);
      }
    });
    chunkResults[chunkIdx] = localOut;

    done += batch.length;
    if (typeof onProgress === 'function') {
      onProgress(done, images.length);
    }
  };

  const workerCount = Math.min(Math.max(1, concurrency), chunks.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (cursor < chunks.length) {
        const idx = cursor;
        cursor += 1;
        await processChunk(idx);
      }
    })
  );

  const results = chunkResults.flatMap(arr => (Array.isArray(arr) ? arr : []));
  if (results.length === 0) return '';
  return `\n\n【內嵌圖片 OCR 辨識內容】\n${results.join('\n\n')}`;
}

export async function ocrSingleImageFile(file, name = '') {
  if (!file) return '';
  const targetName = name || file.name || 'image.png';
  const block = await ocrEmbeddedImages([{ name: targetName, file }]);
  return block.trim();
}

export async function ocrScannedPdfViaGemini(file, uploadPdfFn, { onProgress } = {}) {
  if (typeof uploadPdfFn !== 'function') {
    throw new Error('尚未提供 PDF 雲端上傳元件');
  }
  const report = (pct, msg) => {
    if (typeof onProgress === 'function') onProgress(pct, msg);
  };
  const pdfMeta = await uploadPdfFn(file, (pct, stage) => {
    report(Math.min(85, Math.round(pct * 0.85)), stage);
  });
  report(90, '正在透過 AI 執行掃描 PDF 繁體中文 OCR...');
  const userApiKey = localStorage.getItem(STORAGE_KEYS.CUSTOM_API_KEY) || '';
  const payload = {
    contents: [
      {
        role: 'user',
        parts: [
          {
            text: `請對這份掃描型 PDF 文件的每一頁執行高精度繁體中文 OCR 轉錄：
1. 依頁次加上「【第 1 頁】」「【第 2 頁】」標記。
2. 完整保留條款編號、表格欄位結構與數字。
3. 針對台灣公務公文常見 OCR 誤讀進行二次語境校對（如：陳請核示≠陳請核心、擬辦≠擬版、鈞長≠均長、私事待辦≠私事代辦、計畫≠計晝、請查照、請鑒核、惠復、檢附）。
4. 僅輸出 JSON，包含 text 欄位。`
          },
          {
            fileData: {
              mimeType: pdfMeta.mimeType || 'application/pdf',
              fileUri: pdfMeta.fileUri
            }
          }
        ]
      }
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          text: { type: 'STRING' }
        },
        required: ['text']
      }
    }
  };
  const { parsed } = await requestCloudAiProxy(DEFAULT_MODEL, payload, userApiKey);
  report(100, '掃描 PDF OCR 辨識完成');
  return String(parsed?.text || '').trim();
}

export function isImageFile(file) {
  const ext = (file.name || '').split('.').pop().toLowerCase();
  return file.type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'bmp'].includes(ext);
}

/**
 * 高解析圖片處理：
 * - PNG 螢幕截圖若 <= 2MB 且最長邊 <= 2560px，直接保留無損原圖 PNG（避免小字壓縮糊化造成 OCR 誤讀如「核示→核心」）。
 * - 超大圖片等比縮放至最長邊 <= 2560px；PNG 維持無損或高品質輸出，JPEG 照片以 0.94 品質輸出。
 */
export function optimizeImageFile(file, defaultName = 'uploaded_image.png') {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('圖片讀取失敗'));
    reader.onload = ev => {
      const originalDataUrl = ev.target.result;
      const isPng = file.type === 'image/png' || /\.png$/i.test(file.name || defaultName);
      const imgObj = new Image();
      imgObj.onerror = () => reject(new Error('圖片解碼失敗'));
      imgObj.onload = () => {
        const maxDim = 2560;
        let w = imgObj.width;
        let h = imgObj.height;

        // 小於 2MB 且解析度未超標的 PNG 截圖，直接無損原圖傳送以確保細小中文 OCR 最高精準度
        if (isPng && file.size <= 2 * 1024 * 1024 && w <= maxDim && h <= maxDim) {
          resolve({
            dataUrl: originalDataUrl,
            base64: originalDataUrl.split(',')[1],
            mimeType: 'image/png',
            name: file.name || defaultName
          });
          return;
        }

        if (w > maxDim || h > maxDim) {
          if (w > h) {
            h = Math.round((h * maxDim) / w);
            w = maxDim;
          } else {
            w = Math.round((w * maxDim) / h);
            h = maxDim;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(imgObj, 0, 0, w, h);

        const outMime = isPng ? 'image/png' : 'image/jpeg';
        const dataUrl = isPng ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', 0.94);
        resolve({
          dataUrl,
          base64: dataUrl.split(',')[1],
          mimeType: outMime,
          name: file.name || defaultName
        });
      };
      imgObj.src = originalDataUrl;
    };
    reader.readAsDataURL(file);
  });
}
