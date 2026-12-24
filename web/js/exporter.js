/**
 * 結果複製、Word (.doc) 與 PDF (A4 向量排版) 匯出模組
 * - 挑異常 (anomaly)：套用台灣世曦 04208 工程報告書體例（無計畫名稱自動省略頁首）
 * - 函稿 (letter)：套用《文書處理手冊》標準函稿格式（機關全銜／檔號／保存年限留白）
 * - 簽辦 (memo)：套用《文書處理手冊》標準機關內部簽格式（機關全銜／檔號／保存年限留白）
 * - 紀錄 (minutes)：套用《文書處理手冊》標準會議紀錄格式
 */

import { MODE_SPECS } from './modes.js';
import { appState } from './state.js';
import { composeTextFromCompanyForm, escapeHtml, formatImprovedText, showToast } from './ui-renderer.js';
import { formatRocDate, todayIsoTw } from './roc-date.js';
import { buildTranscriptPlainText } from './audio-transcriber.js';

function isViewingTranscriptTab() {
  return (
    appState.currentMode === 'minutes' &&
    appState.activeResultTab === 'transcript' &&
    Array.isArray(appState.transcriptSegments) &&
    appState.transcriptSegments.length > 0
  );
}

function buildTranscriptExportHtml({ forWord = false } = {}) {
  const today = formatRocDate(todayIsoTw());
  const fileLabel = appState.audioFile?.name || '會議錄音逐字稿';
  const rowsHtml = appState.transcriptSegments
    .map(seg => {
      const displayName = (appState.speakerMap[seg.speakerId] || '').trim() || seg.speakerId;
      return `<tr>
        <td style="width:14%;text-align:center;font-family:Consolas,monospace;color:#0f172a;vertical-align:top;">${escapeHtml(seg.timestamp)}</td>
        <td style="width:18%;font-weight:bold;color:#065f46;vertical-align:top;">${escapeHtml(displayName)}</td>
        <td style="width:68%;line-height:1.7;vertical-align:top;">${escapeHtml(seg.text)}</td>
      </tr>`;
    })
    .join('\n');

  const officeXml = forWord
    ? `xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"`
    : '';

  const wordFooterCss = forWord
    ? `@page WordSection1 { size: 595.3pt 841.9pt; margin: 18mm 18mm 20mm 18mm; mso-footer: f1; }
    div.WordSection1 { page: WordSection1; }
    p.MsoFooter { margin: 0; text-align: center; font-size: 9.5pt; color: #475569; }`
    : `@page { size: A4; margin: 14mm 14mm 16mm 14mm; }`;

  const wordFooterHtml = forWord
    ? `<div style="mso-element:footer" id="f1"><p class="MsoFooter">- <span style="mso-field-code:' PAGE '"></span> / <span style="mso-field-code:' NUMPAGES '"></span> -</p></div>`
    : '';

  return `<html ${officeXml} xmlns="http://www.w3.org/1999/xhtml">
<head>
  <meta charset="utf-8">
  <title>會議語音逐字稿</title>
  <style>
    ${wordFooterCss}
    body { font-family: "DFKai-SB", "標楷體", "Noto Sans TC", "Microsoft JhengHei", serif; color: #0f172a; font-size: 11.5pt; line-height: 1.65; margin: 0; }
    table { width: 100%; border-collapse: collapse; margin-top: 8pt; }
    th, td { border: 1px solid #cbd5e1; padding: 6pt 7pt; text-align: left; }
    th { background: #f1f5f9; font-weight: bold; }
  </style>
</head>
<body>
  <div class="WordSection1">
  <h2 style="text-align:center;font-size:16pt;margin:0 0 6pt 0;letter-spacing:2pt;">會議語音逐字稿</h2>
  <p style="text-align:center;font-size:10pt;color:#475569;margin:0 0 12pt 0;">來源檔案：${escapeHtml(fileLabel)}&#12288;｜&#12288;匯出日期：${escapeHtml(today)}&#12288;｜&#12288;共 ${appState.transcriptSegments.length} 段發言</p>
  <table border="1" cellspacing="0" cellpadding="6">
    <thead>
      <tr>
        <th style="text-align:center;">時間</th>
        <th>發言人</th>
        <th>逐字內容</th>
      </tr>
    </thead>
    <tbody>
      ${rowsHtml}
    </tbody>
  </table>
  ${wordFooterHtml}
  </div>
</body>
</html>`;
}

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

export async function copySingleFormField(idx) {
  const fields = appState.lastAuditResult?.companyForm?.fields || [];
  const field = fields[idx];
  if (!field) return;
  const val = String(field.value || '').trim();
  if (!val) {
    showToast(`「${field.label}」欄位目前為空白`);
    return;
  }
  await copyTextToClipboard(val);
  showToast(`已複製「${field.label}」欄位內容！`);
}

export async function copyImprovedVersion() {
  if (isViewingTranscriptTab()) {
    const transcriptText = buildTranscriptPlainText(appState.transcriptSegments, appState.speakerMap);
    await copyTextToClipboard(transcriptText);
    showToast(`已複製會議逐字稿（共 ${appState.transcriptSegments.length} 段發言）！`);
    return;
  }

  if (appState.lastAuditResult?.companyForm?.fields?.length > 0) {
    const txt = composeTextFromCompanyForm(appState.lastAuditResult.companyForm, { includeInternal: true });
    if (txt) {
      await copyTextToClipboard(txt);
      showToast(`已複製完整「${appState.lastAuditResult.companyForm.formTitle || '表單'}」內容！`);
      return;
    }
  }

  if (appState.currentMode === 'review' && appState.lastAuditResult?.reviewSheet) {
    const s = appState.lastAuditResult.reviewSheet;
    const lines = [
      `計畫審查意見表`,
      `工程名稱：${s.projectName || ''}`,
      `主辦機關：${s.agencyName || ''} ｜ 監造單位：${s.supervisorUnit || ''} ｜ 承攬廠商：${s.contractorName || ''}`,
      `審查項目：${s.reviewItem || ''} ｜ 送審日期：${s.submitDate || ''} ｜ 送審版次：${s.submitVersion || ''}`,
      `----------------------------------------`,
      ...(s.items || []).map(
        (it, i) => `${i + 1}. [${it.pageRef || '全文'}] ${it.comment || ''}${it.remark ? `（${it.remark}）` : ''}`
      )
    ];
    await copyTextToClipboard(lines.join('\n'));
    showToast(`已複製計畫審查意見表（共 ${(s.items || []).length} 筆意見）！`);
    return;
  }

  const text = document.getElementById('improved-text-box').textContent.trim();
  if (!text || text === '尚未產出修訂內容。') {
    showToast('尚無可複製的修訂文稿');
    return;
  }
  await copyTextToClipboard(text);
  showToast('已複製修訂後完整內容！');
}

function renderLinesAsParagraphs(rawText, mode, baseFontPt = 12) {
  const formatted = formatImprovedText(rawText, mode);
  if (!formatted) {
    return `<p style="margin:0;color:#64748b;font-size:${baseFontPt}pt;">（無修訂文字內容）</p>`;
  }

  const lines = formatted.split('\n');
  const htmlParts = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    let style = `margin:0 0 6pt 0;line-height:1.75;font-size:${baseFontPt}pt;`;
    if (/^第[一二三四五六七八九十]+章/.test(trimmed)) {
      style = 'margin:14pt 0 8pt 0;line-height:1.5;font-size:16pt;font-weight:bold;text-align:center;';
    } else if (/^\d+\.\d+/.test(trimmed)) {
      style = 'margin:10pt 0 5pt 0;line-height:1.6;font-size:14pt;font-weight:bold;';
    } else if (/^(受文者|發文日期|發文字號|速別|密等|附件|主旨|說明|擬辦|正本|副本|會議名稱|時間|地點|主席|紀錄|出列席人員|出席人員|列席人員)[：:]/.test(trimmed)) {
      style = `margin:9pt 0 4pt 0;line-height:1.75;font-size:${baseFontPt}pt;`;
    } else if (/^[壹貳參肆伍陸柒捌玖拾]、/.test(trimmed)) {
      style = `margin:10pt 0 4pt 0;line-height:1.75;font-size:${baseFontPt}pt;font-weight:bold;`;
    } else if (/^[一二三四五六七八九十]+、/.test(trimmed)) {
      style = `margin:0 0 5pt 0;padding-left:2em;text-indent:-2em;line-height:1.75;font-size:${baseFontPt}pt;`;
    } else if (/^[（(][一二三四五六七八九十]+[）)]/.test(trimmed)) {
      style = `margin:0 0 4pt 0;padding-left:3.5em;text-indent:-1.5em;line-height:1.7;font-size:${baseFontPt}pt;`;
    } else if (/^\d+\./.test(trimmed)) {
      style = `margin:0 0 4pt 0;padding-left:4.5em;text-indent:-1.2em;line-height:1.7;font-size:${baseFontPt}pt;`;
    }

    const escaped = escapeHtml(trimmed).replace(
      /^((?:受文者|發文日期|發文字號|速別|密等及解密條件或保密期限|附件|主旨|說明|擬辦|正本|副本|會議名稱|時間|地點|主席|紀錄|出列席人員|出席人員|列席人員)[：:])/,
      '<strong>$1</strong>'
    );

    htmlParts.push(`<p style="${style}">${escaped}</p>`);
  }

  return htmlParts.join('\n');
}

/**
 * 1. 挑異常模式：台灣世曦 04208 工程報告書體例
 */
function build04208ReportBody(r) {
  const alertsHtml =
    r.securityAlerts && r.securityAlerts.length > 0
      ? `<p style="margin:12pt 0 6pt 0;font-size:14pt;font-weight:bold;color:#991b1b;">1.1 安全與視覺異常告警</p>` +
        r.securityAlerts
          .map(
            a =>
              `<table border="1" cellspacing="0" cellpadding="8" style="width:100%;border-collapse:collapse;margin-bottom:8pt;"><tr><td style="border:1px solid #f87171;background:#fef2f2;color:#991b1b;"><strong>${escapeHtml(a.alertType)}</strong><br>${escapeHtml(a.message)}</td></tr></table>`
          )
          .join('')
      : '';

  const typoRowsHtml =
    r.typos && r.typos.length > 0
      ? r.typos
          .map(
            (t, idx) =>
              `<tr><td style="text-align:center;">${idx + 1}</td><td>${escapeHtml(t.location)}</td><td style="color:#b91c1c;text-decoration:line-through;">${escapeHtml(t.original)}</td><td style="color:#047857;font-weight:bold;">${escapeHtml(t.suggested)}</td><td>${escapeHtml(t.errorCategory)}</td></tr>`
          )
          .join('')
      : `<tr><td colspan="5" style="text-align:center;color:#047857;">未發現錯別字、語境誤用、簡體字或大陸用語</td></tr>`;

  const imgTableHtml =
    r.imageAnomalies && r.imageAnomalies.length > 0
      ? `<p style="margin:12pt 0 4pt 0;font-size:11pt;font-weight:bold;text-align:center;">表1-2 圖片／圖說異常檢核表</p>
         <table border="1" cellspacing="0" cellpadding="6" style="width:100%;border-collapse:collapse;font-size:10.5pt;margin-bottom:4pt;">
           <tr style="background:#f1f5f9;"><th>圖片位置/欄位</th><th>異常內容描述</th><th>嚴重等級</th><th>修正與替換建議</th></tr>
           ${r.imageAnomalies
             .map(
               i =>
                 `<tr><td>${escapeHtml(i.location)}</td><td>${escapeHtml(i.description)}</td><td>${escapeHtml(i.severity)}</td><td>${escapeHtml(i.suggestion)}</td></tr>`
             )
             .join('')}
         </table>
         <p style="margin:0 0 10pt 0;font-size:9.5pt;color:#475569;">資料來源：公文小老師 AI 檢核系統整理。</p>`
      : '';

  const improvedHtml = renderLinesAsParagraphs(r.improvedText, 'anomaly', 12);

  return `
    <p style="margin:0 0 12pt 0;font-size:16pt;font-weight:bold;text-align:center;letter-spacing:2pt;">第一章&nbsp;&nbsp;內容異常檢核與校對報告</p>
    <p style="margin:0 0 8pt 0;font-size:12pt;text-indent:2em;line-height:1.75;">本報告係依據正體字語境邏輯、法律統一用字表、大陸用語在地化對照及機敏防護規範完成檢核，綜合健全度評分為 <strong>${escapeHtml(r.score)}</strong> 分（${escapeHtml(r.status || '已完成')}）。${escapeHtml(r.summary || '')}</p>
    ${alertsHtml}
    <p style="margin:12pt 0 6pt 0;font-size:14pt;font-weight:bold;">1.1 勘誤對照彙整</p>
    <p style="margin:4pt 0 4pt 0;font-size:11pt;font-weight:bold;text-align:center;">表1-1 文字與圖片 OCR 勘誤對照表</p>
    <table border="1" cellspacing="0" cellpadding="6" style="width:100%;border-collapse:collapse;font-size:10.5pt;margin-bottom:4pt;">
      <tr style="background:#f1f5f9;"><th style="width:8%;text-align:center;">項次</th><th style="width:18%;">位置/欄位</th><th style="width:20%;">原字/詞</th><th style="width:20%;">建議修正</th><th>錯誤分類與說明</th></tr>
      ${typoRowsHtml}
    </table>
    <p style="margin:0 0 4pt 0;font-size:9.5pt;color:#475569;">資料來源：公文小老師 AI 檢核系統整理。</p>
    <p style="margin:0 0 12pt 0;font-size:9.5pt;color:#475569;">註：此成果為 AI 檢核，提送前請務必再次檢視確認。</p>
    ${imgTableHtml}
    <p style="margin:12pt 0 6pt 0;font-size:14pt;font-weight:bold;">1.2 校對修正後全文</p>
    <table border="1" cellspacing="0" cellpadding="12" style="width:100%;border-collapse:collapse;margin-bottom:10pt;">
      <tr>
        <td style="border:1px solid #cbd5e1;background:#ffffff;padding:12pt 14pt;">
          ${improvedHtml}
        </td>
      </tr>
    </table>
  `;
}

function buildCompanyFormExportBody(r, { includeInternal = false } = {}) {
  const form = r.companyForm;
  const fields = Array.isArray(form?.fields) ? form.fields : [];
  const internalFields = fields.filter(f => f && f.isInternal && String(f.value || '').trim());
  const publicFields = fields.filter(f => f && !f.isInternal);
  const shortKeys = new Set(['docType', 'attachments', 'to', 'cc', 'replyRequired', 'externalSend', 'meetingTime', 'meetingPlace', 'host', 'memoType', 'time', 'place', 'participants']);
  const metaRows = publicFields.filter(f => shortKeys.has(f.key) && String(f.value || '').trim());
  const bodyFields = publicFields.filter(f => !shortKeys.has(f.key) && String(f.value || '').trim());

  const internalHtml =
    includeInternal && internalFields.length > 0
      ? internalFields
          .map(
            f => `<table border="1" cellspacing="0" cellpadding="6" style="width:100%;border-collapse:collapse;margin-bottom:8pt;font-size:10.5pt;">
                    <tr style="background:#fef3c7;">
                      <th style="width:22%;text-align:center;color:#92400e;">${escapeHtml(f.label)}<br><span style="font-size:8.5pt;font-weight:normal;">內部簽核用</span></th>
                      <td style="width:78%;background:#fffbeb;line-height:1.6;">${escapeHtml(String(f.value || '')).replace(/\n/g, '<br>')}</td>
                    </tr>
                  </table>`
          )
          .join('')
      : '';

  const metaTableHtml =
    metaRows.length > 0
      ? `<table border="1" cellspacing="0" cellpadding="5" style="width:100%;border-collapse:collapse;margin-bottom:8pt;font-size:11pt;">
          ${metaRows
            .map(
              f => `<tr>
                      <th style="width:22%;text-align:center;background:#f1f5f9;">${escapeHtml(f.label)}</th>
                      <td style="width:78%;line-height:1.55;">${escapeHtml(String(f.value || '')).replace(/\n/g, '<br>')}</td>
                    </tr>`
            )
            .join('')}
        </table>`
      : '';

  const bodyHtml = bodyFields
    .map(
      f => `<p style="margin:6pt 0 2pt 0;font-size:12pt;font-weight:bold;">${escapeHtml(f.label)}：</p>
            <div style="margin:0 0 8pt 0;font-size:12pt;line-height:1.7;padding-left:0.5em;">${escapeHtml(String(f.value || '')).replace(/\n/g, '<br>')}</div>`
    )
    .join('');

  return `
    <p style="margin:0 0 8pt 0;font-size:16pt;font-weight:bold;text-align:center;letter-spacing:3pt;">${escapeHtml(form?.formTitle || '公司創稿表單')}</p>
    ${internalHtml}
    ${metaTableHtml}
    ${bodyHtml}
    ${
      r.procurementNote && !/^無採購相關法規適用[。.]?$/.test(r.procurementNote.trim())
        ? `<p style="color:#065f46;font-size:10pt;line-height:1.5;margin:8pt 0 0 0;">※ 備註：${escapeHtml(r.procurementNote)}</p>`
        : ''
    }
    <hr style="border:none;border-top:1px solid #cbd5e1;margin:10pt 0 4pt 0;">
    <p style="font-size:9pt;color:#64748b;margin:0;">※ 此成果為 AI 檢核生成，提送陳核前請務必再次檢視確認。</p>
  `;
}

/**
 * 2. 函稿模式：緊湊排版避免表頭留白過大與底部裁切
 */
function buildOfficialLetterBody(r) {
  const formatted = formatImprovedText(r.improvedText, 'letter');
  const hasHeaderMeta = /發文日期[：:]/.test(formatted);
  const bodyHtml = renderLinesAsParagraphs(formatted, 'letter', 12);

  return `
    <table border="0" cellspacing="0" cellpadding="0" style="width:100%;border:none;margin-bottom:2pt;">
      <tr>
        <td style="border:none;width:58%;padding:0;vertical-align:bottom;">
          <span style="font-size:16pt;font-weight:bold;letter-spacing:3pt;">函（稿）</span>
        </td>
        <td style="border:none;width:42%;padding:0;font-size:9.5pt;line-height:1.4;text-align:left;">
          檔&#12288;&#12288;號：<br>
          保存年限：
        </td>
      </tr>
    </table>
    ${
      hasHeaderMeta
        ? ''
        : `<p style="margin:2pt 0 4pt 0;font-size:9.5pt;color:#334155;line-height:1.45;">發文日期：中華民國&#12288;年&#12288;月&#12288;日&#12288;｜&#12288;發文字號：&#12288;&#12288;字第&#12288;&#12288;&#12288;號&#12288;｜&#12288;速別：普通件</p>`
    }
    <div style="margin-top:4pt;">
      ${bodyHtml}
    </div>
    ${
      r.procurementNote && !/^無採購相關法規適用[。.]?$/.test(r.procurementNote.trim())
        ? `<p style="color:#065f46;font-size:9.5pt;line-height:1.5;margin:8pt 0 0 0;">※ 備註：${escapeHtml(r.procurementNote)}</p>`
        : ''
    }
    <hr style="border:none;border-top:1px solid #cbd5e1;margin:8pt 0 4pt 0;">
    <p style="font-size:8.5pt;color:#64748b;margin:0;">※ 此成果為 AI 檢核生成，提送陳核前請務必再次檢視確認。</p>
  `;
}

/**
 * 3. 簽辦模式：標準《文書處理手冊》機關內部簽格式（機關全銜／檔號／保存年限留白）
 */
function buildOfficialMemoBody(r) {
  const bodyHtml = renderLinesAsParagraphs(r.improvedText, 'memo', 13);

  return `
    <table border="0" cellspacing="0" cellpadding="0" style="width:100%;border:none;margin-bottom:4pt;">
      <tr>
        <td style="border:none;width:66%;padding:0;font-size:10.5pt;line-height:1.5;">
          承辦單位：<br>
          日&#12288;&#12288;期：中華民國&#12288;&#12288;年&#12288;&#12288;月&#12288;&#12288;日
        </td>
        <td style="border:none;width:34%;padding:0;font-size:10pt;line-height:1.5;">
          檔&#12288;&#12288;號：<br>
          保存年限：
        </td>
      </tr>
    </table>
    <p style="margin:2pt 0 10pt 0;font-size:18pt;font-weight:bold;text-align:center;letter-spacing:8pt;">簽</p>
    <div style="margin-top:4pt;">
      ${bodyHtml}
    </div>
    <table border="1" cellspacing="0" cellpadding="8" style="width:100%;border-collapse:collapse;margin-top:18pt;font-size:11pt;page-break-inside:avoid;">
      <tr style="background:#f8fafc;">
        <th style="width:33%;text-align:center;">承辦人</th>
        <th style="width:33%;text-align:center;">單位主管</th>
        <th style="width:34%;text-align:center;">決行</th>
      </tr>
      <tr>
        <td style="height:44pt;"></td>
        <td style="height:44pt;"></td>
        <td style="height:44pt;"></td>
      </tr>
    </table>
    ${
      r.procurementNote && !/^無採購相關法規適用[。.]?$/.test(r.procurementNote.trim())
        ? `<p style="color:#065f46;font-size:10pt;line-height:1.55;margin:10pt 0 0 0;page-break-inside:avoid;">※ 備註：${escapeHtml(r.procurementNote)}</p>`
        : ''
    }
    <p style="font-size:9pt;color:#64748b;margin:10pt 0 0 0;page-break-inside:avoid;">※ 此成果為 AI 檢核生成，提送陳核前請務必再次檢視確認。</p>
  `;
}

/**
 * 4. 紀錄模式：標準《文書處理手冊》會議紀錄格式
 */
function buildOfficialMinutesBody(r) {
  const formatted = formatImprovedText(r.improvedText, 'minutes');
  const lines = formatted.split('\n');
  let meetingTitle = '會議紀錄';
  const remainingLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^會議名稱[：:]/.test(trimmed) && meetingTitle === '會議紀錄') {
      meetingTitle = trimmed.replace(/^會議名稱[：:]\s*/, '') || '會議紀錄';
    } else {
      remainingLines.push(line);
    }
  }

  const bodyHtml = renderLinesAsParagraphs(remainingLines.join('\n'), 'minutes', 12);

  return `
    <p style="margin:0 0 14pt 0;font-size:16pt;font-weight:bold;text-align:center;letter-spacing:1.5pt;">${escapeHtml(meetingTitle)}</p>
    <div>
      ${bodyHtml}
    </div>
    <hr style="border:none;border-top:1px solid #cbd5e1;margin:18pt 0 6pt 0;">
    <p style="font-size:9.5pt;color:#64748b;margin:0;">※ 此成果為 AI 檢核整理，提送陳核前請務必再次檢視確認。</p>
  `;
}

/**
 * 技術文件審查模式：100% 對齊 formet/計畫審查意見表範本.doc 制式格式
 * - 右上角「送審版次」、固定主標題「計畫審查意見表」、主標題下方靠右「送審日期」
 * - 單一連續無縫白底黑框大表格（5 列單排基本資料 + 4 欄意見明細 + 50/50 簽章欄）
 * - 依實際意見筆數結束（不補空白列），保留底部 AI 附註字樣
 */
function buildReviewSheetBody(r) {
  const s = r.reviewSheet || {};
  let items = Array.isArray(s.items) ? s.items : [];
  if (items.length === 0 && Array.isArray(r.issues) && r.issues.length > 0) {
    items = r.issues.map((iss, idx) => ({
      seq: idx + 1,
      pageRef: iss?.category || '全文',
      comment: [iss?.comment, iss?.recommendation ? `建議：${iss.recommendation}` : ''].filter(Boolean).join(' '),
      remark: iss?.severity || '一般修正'
    }));
  }

  const cellBase = 'border:1px solid #000000;background:#ffffff;color:#000000;padding:4pt 6pt;font-size:12pt;font-weight:normal;';
  const cellNoTop = 'border:1px solid #000000;border-top:none;background:#ffffff;color:#000000;padding:4pt 6pt;font-size:12pt;font-weight:normal;';

  const infoRows = [
    ['工程名稱', s.projectName || ''],
    ['主辦機關', s.agencyName || ''],
    ['監造單位', s.supervisorUnit || '台灣世曦工程顧問股份有限公司'],
    ['承攬廠商', s.contractorName || ''],
    ['審查項目', s.reviewItem || '']
  ]
    .map(
      ([label, val]) => `
        <tr style="height:26pt;">
          <td style="${cellBase}width:14%;text-align:center;vertical-align:middle;">${escapeHtml(label)}</td>
          <td style="${cellBase}width:86%;text-align:left;vertical-align:middle;">${escapeHtml(val)}</td>
        </tr>`
    )
    .join('');

  const rowsHtml =
    items.length > 0
      ? items
          .map(
            (it, idx) => `
        <tr>
          <td style="${cellBase}width:10%;text-align:center;vertical-align:top;">${idx + 1}</td>
          <td style="${cellBase}width:17%;text-align:center;vertical-align:top;">${escapeHtml(it.pageRef || '')}</td>
          <td style="${cellBase}width:57%;text-align:left;line-height:1.55;vertical-align:top;">${escapeHtml(it.comment || '').replace(/\n/g, '<br>')}</td>
          <td style="${cellBase}width:16%;text-align:center;vertical-align:top;">${escapeHtml(it.remark || '')}</td>
        </tr>`
          )
          .join('')
      : `<tr><td colspan="4" style="${cellBase}text-align:center;padding:14pt;">（無審查意見）</td></tr>`;

  return `
    <p style="margin:0 0 8pt 0;font-size:12pt;text-align:right;color:#000000;">送審版次：${escapeHtml(s.submitVersion || '')}</p>
    <p style="margin:0 0 12pt 0;font-size:18pt;font-weight:bold;text-align:center;letter-spacing:3pt;color:#000000;">計畫審查意見表</p>
    <p style="margin:0 0 6pt 0;font-size:12pt;text-align:right;color:#000000;">送審日期：${escapeHtml(s.submitDate || '')}</p>
    <table border="1" cellspacing="0" cellpadding="0" style="width:100%;table-layout:fixed;border-collapse:collapse;margin:0;border:none;">
      <tbody>
        ${infoRows}
      </tbody>
    </table>
    <table border="1" cellspacing="0" cellpadding="0" style="width:100%;table-layout:fixed;border-collapse:collapse;margin:0;border:none;">
      <thead>
        <tr>
          <th style="${cellNoTop}width:10%;text-align:center;vertical-align:middle;">審查意見<br>序號</th>
          <th style="${cellNoTop}width:17%;text-align:center;vertical-align:middle;">計畫之頁碼或<br>圖表編號</th>
          <th style="${cellNoTop}width:57%;text-align:center;vertical-align:middle;">審查意見</th>
          <th style="${cellNoTop}width:16%;text-align:center;vertical-align:middle;">備註</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>
    <table border="1" cellspacing="0" cellpadding="0" style="width:100%;table-layout:fixed;border-collapse:collapse;margin:0;border:none;">
      <tbody>
        <tr style="height:24pt;">
          <td style="${cellNoTop}width:50%;text-align:center;vertical-align:middle;">審查人員簽章</td>
          <td style="${cellNoTop}width:50%;text-align:center;vertical-align:middle;">監造單位</td>
        </tr>
        <tr style="height:78pt;">
          <td style="${cellBase}width:50%;height:78pt;">&nbsp;</td>
          <td style="${cellBase}width:50%;height:78pt;">&nbsp;</td>
        </tr>
      </tbody>
    </table>
    <p style="margin:6pt 0 0 0;font-size:9pt;color:#64748b;">註：本意見表由公文小老師 AI 輔助初審產出，提送前請審查人員再次複核確認。</p>
  `;
}

function buildAuditReportHtml({ forWord = false } = {}) {
  const mode = appState.currentMode;
  const spec = MODE_SPECS[mode] || MODE_SPECS.official;
  const r = appState.lastAuditResult;

  let bodyContent = '';
  if (mode === 'review') {
    bodyContent = buildReviewSheetBody(r);
  } else if (r.companyForm?.fields?.length > 0 && (mode === 'official' || (mode === 'minutes' && appState.minutesFormat === 'company_memo'))) {
    bodyContent = buildCompanyFormExportBody(r, { includeInternal: Boolean(appState.exportIncludeInternalNote) });
  } else if (mode === 'official') {
    const isLetter =
      appState.officialSubType === 'letter' ||
      (appState.officialSubType === 'auto' && /^受文者[：:]|正本[：:]/m.test(r.improvedText || ''));
    bodyContent = isLetter ? buildOfficialLetterBody(r) : buildOfficialMemoBody(r);
  } else if (mode === 'anomaly') {
    bodyContent = build04208ReportBody(r);
  } else if (mode === 'letter') {
    bodyContent = buildOfficialLetterBody(r);
  } else if (mode === 'memo') {
    bodyContent = buildOfficialMemoBody(r);
  } else {
    bodyContent = buildOfficialMinutesBody(r);
  }

  const wordNamespaces = forWord
    ? ' xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word" xmlns="http://www.w3.org/TR/REC-html40"'
    : '';

  const pageCss = forWord
    ? `@page WordSection1 { size: 595.3pt 841.9pt; margin: 16mm 16mm 20mm 16mm; mso-footer: f1; }
    div.WordSection1 { page: WordSection1; }
    p.MsoFooter { margin: 0; text-align: center; font-size: 9.5pt; color: #475569; }`
    : `@page { size: A4; margin: 12mm 14mm 18mm 14mm; @bottom-center { content: "- " counter(page) " / " counter(pages) " -"; font-size: 9pt; color: #64748b; } }`;

  const wordFooterHtml = forWord
    ? `<div style="mso-element:footer" id="f1"><p class="MsoFooter">- <span style="mso-field-code:' PAGE '"></span> / <span style="mso-field-code:' NUMPAGES '"></span> -</p></div>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh-TW"${wordNamespaces}>
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(spec.title)}_${new Date().toISOString().slice(0, 10)}</title>
  <style>
    ${pageCss}
    body {
      font-family: "DFKai-SB", "標楷體", "BiauKai", "Times New Roman", "Noto Sans TC", serif;
      color: #0f172a;
      font-size: 12pt;
      line-height: 1.65;
      margin: 0;
      padding: 0;
    }
    table { width: 100%; border-collapse: collapse; page-break-inside: auto; }
    tr { page-break-inside: avoid; page-break-after: auto; }
    th, td { border: 1px solid #cbd5e1; padding: 5pt 7pt; text-align: left; vertical-align: top; }
    th { background: #f1f5f9; font-weight: bold; }
  </style>
</head>
<body>
  <div class="WordSection1">
  ${bodyContent}
  ${wordFooterHtml}
  </div>
</body>
</html>`;
}

export function exportAuditToWord() {
  const exportingTranscript = isViewingTranscriptTab();
  if (!exportingTranscript && !appState.lastAuditResult) {
    showToast('請先執行檢核或語音轉錄後再匯出 Word');
    return;
  }

  const spec = MODE_SPECS[appState.currentMode];
  const htmlDoc = exportingTranscript
    ? buildTranscriptExportHtml({ forWord: true })
    : buildAuditReportHtml({ forWord: true });
  const exportTitle = exportingTranscript ? '會議語音逐字稿' : spec.title;

  const blob = new Blob(['\ufeff', htmlDoc], { type: 'application/msword;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${exportTitle}_${new Date().toISOString().slice(0, 10)}.doc`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  showToast(`已匯出標準格式 Word（${exportTitle}）！`);
}

export async function exportAuditToPdf() {
  const exportingTranscript = isViewingTranscriptTab();
  if (!exportingTranscript && !appState.lastAuditResult) {
    showToast('請先執行檢核或語音轉錄後再匯出 PDF');
    return;
  }

  const spec = MODE_SPECS[appState.currentMode];
  const exportTitle = exportingTranscript ? '會議語音逐字稿' : spec.title;
  const fileName = `${exportTitle}_${new Date().toISOString().slice(0, 10)}.pdf`;
  const htmlDoc = exportingTranscript
    ? buildTranscriptExportHtml({ forWord: false })
    : buildAuditReportHtml({ forWord: false });

  if (typeof html2pdf === 'function') {
    showToast('正在產生 PDF 檔案，請稍候...');
    const parser = new DOMParser();
    const parsed = parser.parseFromString(htmlDoc, 'text/html');
    const wrapper = document.createElement('div');
    wrapper.style.width = '182mm';
    wrapper.style.padding = '0';
    wrapper.style.background = '#ffffff';
    wrapper.style.color = '#0f172a';
    wrapper.style.fontFamily = '"DFKai-SB", "標楷體", "Noto Sans TC", "Microsoft JhengHei", serif';
    const styleText = Array.from(parsed.head.querySelectorAll('style'))
      .map(el => el.textContent || '')
      .join('\n');
    wrapper.innerHTML = `${styleText ? `<style>${styleText}</style>` : ''}${parsed.body.innerHTML}`;

    const host = document.createElement('div');
    host.style.position = 'fixed';
    host.style.left = '-9999px';
    host.style.top = '0';
    host.appendChild(wrapper);
    document.body.appendChild(host);

    try {
      const worker = html2pdf()
        .set({
          margin: [12, 14, 18, 14],
          filename: fileName,
          image: { type: 'jpeg', quality: 0.98 },
          html2canvas: { scale: 2, useCORS: true, backgroundColor: '#ffffff' },
          jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait' },
          pagebreak: { mode: ['css', 'legacy'] }
        })
        .from(wrapper)
        .toPdf();

      const pdf = await worker.get('pdf');
      const totalPages = pdf.internal.getNumberOfPages();
      const pageWidth = pdf.internal.pageSize.getWidth();
      const pageHeight = pdf.internal.pageSize.getHeight();
      pdf.setFontSize(9);
      pdf.setTextColor(100, 116, 139);
      for (let i = 1; i <= totalPages; i++) {
        pdf.setPage(i);
        pdf.text(`- ${i} / ${totalPages} -`, pageWidth / 2, pageHeight - 7, { align: 'center' });
      }
      await worker.save();
      showToast(`已下載標準格式 PDF（${exportTitle}，共 ${totalPages} 頁）！`);
      return;
    } catch (err) {
      console.error('PDF 產生異常，改用列印備援:', err);
    } finally {
      if (host.parentNode) document.body.removeChild(host);
    }
  }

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
