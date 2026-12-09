/**
 * 結果複製、Word (.doc) 報告書與 PDF (A4 向量排版) 匯出模組
 */

import { MODE_SPECS } from './modes.js';
import { appState } from './state.js';
import { escapeHtml, formatImprovedText, showToast } from './ui-renderer.js';

async function copyTextToClipboard(text) {
  if (navigator.clipboard && window.isSecureContext) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const temp = document.createElement('textarea');
  temp.value = text;
  temp.style.position = 'fixed';
  temp.style.opacity = '0';
  document.body.appendChild(temp);
  temp.select();
  document.execCommand('copy');
  document.body.removeChild(temp);
}

export async function copySelectedPortion() {
  const selection = window.getSelection();
  const selectedStr = selection ? selection.toString().trim() : '';
  if (!selectedStr) {
    showToast('請先用滑鼠反白選取要複製的部分文字！');
    return;
  }
  await copyTextToClipboard(selectedStr);
  showToast(`已複製選取文字（共 ${selectedStr.length} 字）！`);
}

export async function copyImprovedVersion() {
  const text = document.getElementById('improved-text-box').textContent.trim();
  if (!text || text === '尚未產出修訂內容。') {
    showToast('尚無可複製的修訂文稿');
    return;
  }
  await copyTextToClipboard(text);
  showToast('已複製修訂後完整內容！');
}

/**
 * 將格式化後的修訂全文轉為真正的 <p> 段落 HTML，
 * 解決 Microsoft Word 忽略 white-space: pre-wrap 導致主旨/說明/擬辦黏在一起的問題，
 * 並同步提供 PDF 列印時清晰一致的 A4 段落層次。
 */
function buildFormattedParagraphsHtml(rawText, mode) {
  const formatted = formatImprovedText(rawText, mode);
  if (!formatted) {
    return '<p style="margin:0;color:#64748b;">（無修訂文字內容）</p>';
  }

  const lines = formatted.split('\n');
  const htmlParts = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      continue;
    }

    let style = 'margin:0 0 6pt 0;line-height:1.75;font-size:12pt;';
    if (/^(受文者|發文日期|發文字號|速別|密等|附件|主旨|說明|擬辦|正本|副本|會議名稱|時間|地點|主席|紀錄|出列席人員|出席人員|列席人員)[：:]/.test(trimmed)) {
      style = 'margin:10pt 0 4pt 0;line-height:1.75;font-size:12pt;';
    } else if (/^[壹貳參肆伍陸柒捌玖拾]、/.test(trimmed)) {
      style = 'margin:10pt 0 4pt 0;line-height:1.75;font-size:12pt;font-weight:bold;';
    } else if (/^[一二三四五六七八九十]+、/.test(trimmed)) {
      style = 'margin:0 0 5pt 0;padding-left:1.5em;text-indent:-1.5em;line-height:1.75;font-size:12pt;';
    } else if (/^[（(][一二三四五六七八九十]+[）)]/.test(trimmed)) {
      style = 'margin:0 0 4pt 0;padding-left:3em;text-indent:-1.5em;line-height:1.7;font-size:12pt;';
    } else if (/^\d+\./.test(trimmed)) {
      style = 'margin:0 0 4pt 0;padding-left:4em;text-indent:-1.2em;line-height:1.7;font-size:11.5pt;';
    }

    // 將公文關鍵字頭（如「主旨：」「說明：」「擬辦：」）加粗提升閱讀性
    const escaped = escapeHtml(trimmed).replace(
      /^((?:受文者|發文日期|發文字號|速別|密等及解密條件或保密期限|附件|主旨|說明|擬辦|正本|副本|會議名稱|時間|地點|主席|紀錄|出列席人員|出席人員|列席人員)[：:])/,
      '<strong>$1</strong>'
    );

    htmlParts.push(`<p style="${style}">${escaped}</p>`);
  }

  return htmlParts.join('\n');
}

function buildAuditReportHtml({ forWord = false } = {}) {
  const spec = MODE_SPECS[appState.currentMode];
  const r = appState.lastAuditResult;

  const alertsHtml =
    r.securityAlerts && r.securityAlerts.length > 0
      ? `<h3 style="color:#991b1b;font-size:13pt;margin:14pt 0 6pt 0;">【安全與視覺異常告警】</h3>` +
        r.securityAlerts
          .map(
            a =>
              `<p style="color:#991b1b;background:#fef2f2;padding:8pt 10pt;border:1px solid #f87171;margin:0 0 8pt 0;page-break-inside:avoid;"><strong>${escapeHtml(a.alertType)}</strong><br>${escapeHtml(a.message)}</p>`
          )
          .join('')
      : '';

  const imgRowsHtml =
    r.imageAnomalies && r.imageAnomalies.length > 0
      ? `<h3 style="color:#991b1b;font-size:13pt;margin:14pt 0 6pt 0;">【圖片／圖說異常檢核表】</h3>
         <table border="1" cellspacing="0" cellpadding="6" style="width:100%;border-collapse:collapse;font-size:10.5pt;margin-bottom:10pt;">
           <tr style="background:#fee2e2;"><th>圖片位置/欄位</th><th>異常內容描述</th><th>嚴重等級</th><th>修正與替換建議</th></tr>
           ${r.imageAnomalies
             .map(
               i =>
                 `<tr><td>${escapeHtml(i.location)}</td><td>${escapeHtml(i.description)}</td><td>${escapeHtml(i.severity)}</td><td>${escapeHtml(i.suggestion)}</td></tr>`
             )
             .join('')}
         </table>`
      : '';

  const typoRowsHtml =
    r.typos && r.typos.length > 0
      ? r.typos
          .map(
            t =>
              `<tr><td>${escapeHtml(t.location)}</td><td style="color:#b91c1c;text-decoration:line-through;">${escapeHtml(t.original)}</td><td style="color:#047857;font-weight:bold;">${escapeHtml(t.suggested)}</td><td>${escapeHtml(t.errorCategory)}</td></tr>`
          )
          .join('')
      : `<tr><td colspan="4" style="text-align:center;color:#047857;">未發現錯別字、語境誤用、簡體字或大陸用語</td></tr>`;

  const improvedParagraphsHtml = buildFormattedParagraphsHtml(r.improvedText, appState.currentMode);

  const wordNamespaces = forWord
    ? ' xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"'
    : '';

  return `<!DOCTYPE html>
<html lang="zh-TW"${wordNamespaces}>
<head>
  <meta charset="utf-8">
  <title>檢核報告_${escapeHtml(spec.title)}_${new Date().toISOString().slice(0, 10)}</title>
  <style>
    @page { size: A4; margin: 18mm 18mm 18mm 18mm; }
    body {
      font-family: "DFKai-SB", "標楷體", "BiauKai", "Noto Sans TC", "Microsoft JhengHei", serif;
      color: #0f172a;
      font-size: 12pt;
      line-height: 1.7;
      margin: 0;
      padding: ${forWord ? '0' : '4mm'};
    }
    table { width: 100%; border-collapse: collapse; margin-bottom: 12pt; page-break-inside: auto; }
    tr { page-break-inside: avoid; page-break-after: auto; }
    th, td { border: 1px solid #cbd5e1; padding: 5pt 7pt; text-align: left; vertical-align: top; }
    th { background: #f1f5f9; font-weight: bold; }
  </style>
</head>
<body>
  <p style="background:#fef3c7;border:1px solid #f59e0b;padding:7pt 10pt;font-weight:bold;color:#92400e;margin:0 0 12pt 0;font-size:11pt;">
    ※ 此成果為AI檢核，提送前請務必再次檢視確認
  </p>
  <h2 style="color:#1e3a8a;font-size:16pt;margin:0 0 8pt 0;">公文小老師 AI 檢核報告（${escapeHtml(spec.title)}）</h2>
  <p style="margin:0 0 4pt 0;"><strong>綜合評分：</strong>${escapeHtml(r.score)} / 100 分（${escapeHtml(r.status || '已完成')}）</p>
  <p style="margin:0 0 10pt 0;"><strong>檢核摘要：</strong>${escapeHtml(r.summary || '')}</p>
  ${alertsHtml}
  ${imgRowsHtml}
  <h3 style="color:#1e293b;font-size:13pt;margin:14pt 0 6pt 0;">【文字與圖片 OCR 勘誤對照表】</h3>
  <table border="1" cellspacing="0" cellpadding="6" style="font-size:10.5pt;">
    <tr><th>位置/欄位</th><th>原字/詞</th><th>建議修正字/詞</th><th>錯誤分類與說明</th></tr>
    ${typoRowsHtml}
  </table>
  <h3 style="color:#1e293b;font-size:13pt;margin:14pt 0 6pt 0;">${escapeHtml(spec.improvedTitle)}</h3>
  <table border="1" cellspacing="0" cellpadding="12" style="width:100%;border-collapse:collapse;margin-bottom:10pt;">
    <tr>
      <td style="border:1px solid #cbd5e1;background:#f8fafc;padding:12pt 14pt;">
        ${improvedParagraphsHtml}
      </td>
    </tr>
  </table>
  ${r.procurementNote && !/^無採購相關法規適用[。.]?$/.test(r.procurementNote.trim()) ? `<p style="color:#3730a3;font-weight:bold;margin:10pt 0 0 0;font-size:11pt;">※ ${escapeHtml(r.procurementNote)}</p>` : ''}
  <hr style="border:none;border-top:1px solid #cbd5e1;margin:18pt 0 8pt 0;">
  <p style="font-weight:bold;color:#b45309;font-size:11pt;margin:0;">※ 此成果為AI檢核，提送前請務必再次檢視確認</p>
</body>
</html>`;
}

export function exportAuditToWord() {
  if (!appState.lastAuditResult) {
    showToast('請先執行檢核後再匯出 Word 報告');
    return;
  }

  const spec = MODE_SPECS[appState.currentMode];
  const htmlDoc = buildAuditReportHtml({ forWord: true });

  const blob = new Blob(['\ufeff', htmlDoc], { type: 'application/msword;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `檢核報告_${spec.title}_${new Date().toISOString().slice(0, 10)}.doc`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  showToast('已匯出 Word 檢核報告書！');
}

export async function exportAuditToPdf() {
  if (!appState.lastAuditResult) {
    showToast('請先執行檢核後再匯出 PDF 報告');
    return;
  }

  const spec = MODE_SPECS[appState.currentMode];
  const fileName = `檢核報告_${spec.title}_${new Date().toISOString().slice(0, 10)}.pdf`;
  const htmlDoc = buildAuditReportHtml({ forWord: false });

  // 優先使用 html2pdf 一鍵直接下載 .pdf 檔案
  if (typeof html2pdf === 'function') {
    showToast('正在產生 PDF 檔案，請稍候...');
    const parser = new DOMParser();
    const parsed = parser.parseFromString(htmlDoc, 'text/html');
    const wrapper = document.createElement('div');
    wrapper.style.width = '180mm';
    wrapper.style.padding = '4mm';
    wrapper.style.background = '#ffffff';
    wrapper.style.color = '#0f172a';
    wrapper.style.fontFamily = '"Noto Sans TC", "Microsoft JhengHei", "DFKai-SB", sans-serif';
    wrapper.innerHTML = parsed.body.innerHTML;

    const host = document.createElement('div');
    host.style.position = 'fixed';
    host.style.left = '-9999px';
    host.style.top = '0';
    host.appendChild(wrapper);
    document.body.appendChild(host);

    try {
      await html2pdf()
        .set({
          margin: [12, 12, 12, 12],
          filename: fileName,
          image: { type: 'jpeg', quality: 0.98 },
          html2canvas: { scale: 2, useCORS: true, backgroundColor: '#ffffff' },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
          pagebreak: { mode: ['avoid-all', 'css', 'legacy'] }
        })
        .from(wrapper)
        .save();
      showToast('已下載 PDF 檢核報告書！');
      return;
    } catch (err) {
      console.error('PDF 產生異常，改用列印備援:', err);
    } finally {
      if (host.parentNode) document.body.removeChild(host);
    }
  }

  // 備援：若套件未載入則改開列印另存 PDF
  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  document.body.appendChild(iframe);

  const doc = iframe.contentWindow?.document;
  if (!doc) {
    document.body.removeChild(iframe);
    showToast('無法開啟 PDF 匯出視窗，請重試');
    return;
  }

  doc.open();
  doc.write(htmlDoc);
  doc.close();

  setTimeout(() => {
    try {
      iframe.contentWindow.focus();
      iframe.contentWindow.print();
    } finally {
      setTimeout(() => {
        if (iframe.parentNode) document.body.removeChild(iframe);
      }, 1500);
    }
  }, 250);
}
