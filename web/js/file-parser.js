/**
 * 檔案解析與圖片壓縮模組
 * 支援 .docx (Mammoth)、.pptx (JSZip)、.txt 與圖片 Canvas 壓縮（防 524 逾時）
 */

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
