/**
 * 結果複製與 Word (.doc) 報告書匯出模組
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

export function exportAuditToWord() {
  if (!appState.lastAuditResult) {
    showToast('請先執行檢核後再匯出 Word 報告');
    return;
  }

  const spec = MODE_SPECS[appState.currentMode];
  const r = appState.lastAuditResult;

  const alertsHtml =
    r.securityAlerts && r.securityAlerts.length > 0
      ? `<h3>【步驟一：安全與視覺異常告警】</h3>` +
        r.securityAlerts
          .map(
            a =>
              `<p style="color:#b91c1c;background:#fef2f2;padding:10px;border:1px solid #f87171;"><strong>${escapeHtml(a.alertType)}</strong><br>${escapeHtml(a.message)}</p>`
          )
          .join('')
      : '';

  const imgRowsHtml =
    r.imageAnomalies && r.imageAnomalies.length > 0
      ? `<h3>【步驟二：圖片／圖說異常檢核表】</h3>
         <table border="1" cellspacing="0" cellpadding="6" style="width:100%;border-collapse:collapse;font-size:11pt;">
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
              `<tr><td>${escapeHtml(t.location)}</td><td>${escapeHtml(t.original)}</td><td>${escapeHtml(t.suggested)}</td><td>${escapeHtml(t.errorCategory)}</td></tr>`
          )
          .join('')
      : `<tr><td colspan="4" style="text-align:center;">未發現錯別字、語境誤用、簡體字或大陸用語</td></tr>`;

  const htmlDoc = `
    <html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40">
    <head><meta charset="utf-8"><title>檢核審查報告</title></head>
    <body style="font-family:'標楷體','Microsoft JhengHei',sans-serif;line-height:1.6;color:#1e293b;">
      <p style="background:#fef3c7;border:1px solid #f59e0b;padding:8px 12px;font-weight:bold;color:#92400e;">
        ※ 此成果為AI檢核，提送前請務必再次檢視確認
      </p>
      <h2 style="color:#1e3a8a;">AI 內容檢核審辦報告（功能：${escapeHtml(spec.title)}）</h2>
      <p><strong>${escapeHtml(r.openingGreeting)}</strong></p>
      <p><strong>綜合評分：</strong>${escapeHtml(r.score)} / 100 分（${escapeHtml(r.status)}）</p>
      <p><strong>檢核摘要：</strong>${escapeHtml(r.summary)}</p>
      ${alertsHtml}
      ${imgRowsHtml}
      <h3>【文字與圖片 OCR 勘誤對照表】</h3>
      <table border="1" cellspacing="0" cellpadding="6" style="width:100%;border-collapse:collapse;font-size:11pt;">
        <tr style="background:#f1f5f9;"><th>位置/欄位</th><th>原字/詞</th><th>建議修正字/詞</th><th>錯誤分類與說明</th></tr>
        ${typoRowsHtml}
      </table>
      <h3>${escapeHtml(spec.improvedTitle)}</h3>
      <div style="border:1px solid #cbd5e1;padding:14px;background:#f8fafc;white-space:pre-wrap;">${escapeHtml(formatImprovedText(r.improvedText, appState.currentMode))}</div>
      ${r.procurementNote ? `<p style="color:#3730a3;font-weight:bold;">${escapeHtml(r.procurementNote)}</p>` : ''}
      <hr style="margin-top:24px;">
      <p style="font-weight:bold;color:#b45309;font-size:12pt;">此成果為AI檢核，提送前請務必再次檢視確認</p>
    </body>
    </html>
  `;

  const blob = new Blob(['\ufeff', htmlDoc], { type: 'application/msword' });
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
