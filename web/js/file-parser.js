/**
 * 檔案解析與圖片壓縮模組
 * 支援 .pdf (pdf.js)、.docx (Mammoth)、.pptx (JSZip)、ODF (.odt / .ods / .odp)、.txt、
 * 內嵌圖片偵測＋AI OCR 辨識，以及圖片 Canvas 高解析處理（防 524 逾時）
 */

import { DEFAULT_MODEL, STORAGE_KEYS } from './config.js';
import { requestCloudAiProxy } from './api-client.js';

export const MAX_DOC_FILE_BYTES = 50 * 1024 * 1024; // 單檔上限 50MB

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

/**
 * 偵測並擷取 ODF / Office 編輯檔內嵌的圖片或截圖（自動略過過小裝飾圖示）
 */
export async function extractEmbeddedImagesFromOfficeFile(file, { maxImages = 12, minBytes = 6000 } = {}) {
  const ext = (file?.name || '').split('.').pop().toLowerCase();
  let prefixRegex = null;
  if (ext === 'odt' || ext === 'ods' || ext === 'odp') {
    prefixRegex = /^Pictures\/.+\.(png|jpe?g|webp|bmp)$/i;
  } else if (ext === 'docx') {
    prefixRegex = /^word\/media\/.+\.(png|jpe?g|webp|bmp)$/i;
  } else if (ext === 'pptx') {
    prefixRegex = /^ppt\/media\/.+\.(png|jpe?g|webp|bmp)$/i;
  } else {
    return { totalFound: 0, images: [] };
  }

  const arrayBuffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(arrayBuffer);
  const candidates = Object.keys(zip.files)
    .filter(k => !zip.files[k].dir && prefixRegex.test(k))
    .sort();

  const valid = [];
  for (const entryPath of candidates) {
    const blob = await zip.files[entryPath].async('blob');
    if (blob.size < minBytes) continue;
    const baseName = entryPath.split('/').pop() || `image_${valid.length + 1}.png`;
    const imgFile = new File([blob], baseName, { type: guessMimeFromExt(baseName) });
    valid.push({ name: baseName, file: imgFile });
  }

  return {
    totalFound: valid.length,
    images: valid.slice(0, maxImages)
  };
}

/**
 * 批次將內嵌圖片送交 Gemini 執行繁體中文 OCR 辨識
 */
export async function ocrEmbeddedImages(images, { onProgress } = {}) {
  if (!Array.isArray(images) || images.length === 0) return '';
  const userApiKey = localStorage.getItem(STORAGE_KEYS.CUSTOM_API_KEY) || '';
  const batchSize = 3;
  const results = [];
  let done = 0;

  for (let i = 0; i < images.length; i += batchSize) {
    const batch = images.slice(i, i + batchSize);
    const optimized = await Promise.all(
      batch.map((item, idx) => optimizeImageFile(item.file, item.name || `image_${i + idx + 1}.png`))
    );

    const parts = [
      {
        text: `請對以下 ${optimized.length} 張文件內嵌圖片執行高精度繁體中文 OCR 文字辨識：
1. 若圖片為純裝飾圖示、Logo、印章或無意義背景，請回傳空字串 ""。
2. 若包含條文、表格、數據、流程圖文字或掃描頁面，請忠實轉錄完整繁體中文文字與數字（保留表格欄位邏輯與換行）。
3. 僅輸出 JSON 格式，items 陣列每筆包含 index（從 1 起算）與 text。`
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
    batch.forEach((orig, bIdx) => {
      const matched = items.find(x => Number(x.index) === bIdx + 1) || items[bIdx];
      const txt = String(matched?.text || '').trim();
      if (txt) {
        results.push(`【內嵌圖片 ${i + bIdx + 1}：${orig.name}】\n${txt}`);
      }
    });

    done += batch.length;
    if (typeof onProgress === 'function') {
      onProgress(done, images.length);
    }
  }

  if (results.length === 0) return '';
  return `\n\n【內嵌圖片 OCR 辨識內容】\n${results.join('\n\n')}`;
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
