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

export async function extractTextFromFileObj(file) {
  const fileName = file.name;
  const ext = fileName.split('.').pop().toLowerCase();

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
 * 透過 Canvas 將圖片等比縮放至最長邊 <= 1600px 並轉為高清晰 JPEG (0.9)，
 * 兼顧 OCR 辨識清晰度與避免 Cloudflare 524 逾時。
 */
export function optimizeImageFile(file, defaultName = 'uploaded_image.jpg') {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('圖片讀取失敗'));
    reader.onload = ev => {
      const imgObj = new Image();
      imgObj.onerror = () => reject(new Error('圖片解碼失敗'));
      imgObj.onload = () => {
        const maxDim = 1600;
        let w = imgObj.width;
        let h = imgObj.height;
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

        const dataUrl = canvas.toDataURL('image/jpeg', 0.9);
        resolve({
          dataUrl,
          base64: dataUrl.split(',')[1],
          mimeType: 'image/jpeg',
          name: file.name || defaultName
        });
      };
      imgObj.src = ev.target.result;
    };
    reader.readAsDataURL(file);
  });
}
