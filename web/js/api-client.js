/**
 * 雲端 AI 代理通訊模組
 * 透過 Cloudflare Worker 代理呼叫 Gemini API，並支援 524/逾時自動降級至 gemini-3.5-flash-lite。
 */

import { DEFAULT_MODEL, PROXY_BASE_URL } from './config.js';

export function checkAttachmentMentions(text) {
  if (!text) return false;
  return /(如附件|詳如附件|檢附|隨文檢附|檢送.*附件|附表|附件\d|詳附件)/i.test(text);
}

export function parseMultipleUrls(rawStr) {
  if (!rawStr) return [];
  return rawStr
    .split(/[;；]/)
    .map(s => s.trim())
    .filter(s => s.length > 0);
}

export function buildInspectionPayload({
  currentMode,
  currentSpec,
  combinedMainText,
  combinedBasisText,
  combinedAttachmentText,
  isMissingAttachment,
  hasImage,
  uploadedImageMime,
  uploadedImageBase64
}) {
  let modeSpecificPrompt = '';
  if (currentMode === 'anomaly') {
    modeSpecificPrompt = `【功能：挑異常（通泛性深度文字、圖片 OCR 與檔案內容排查，非公文格式專用）】
請嚴格遵循以下要求：
1. 這是通用內容與表單截圖檢核，【嚴禁】強制套用「主旨、說明、擬辦」等公文結構！
2. 【圖片 OCR 與語境同音錯字強制掃描】：
   - 若附有圖片（如請假單、表單截圖、簡報、文件照片），請先完整讀取圖片內每一個欄位的文字！
   - 嚴格檢查「語境同音誤用」：例如請假單的「原因」欄若寫「私事代辦」，因請假是處理自己的私事等待辦理，正確應為「私事待辦」（「代辦」為替他人辦理，屬典型語境錯別字），務必將「私事代辦 ➔ 私事待辦」同時列入 typos、imageAnomalies 與 issues！
   - 其他常見同音錯字（如：提昇➔提升、檢合➔檢核、僅訂➔謹訂、不刻➔不克、計晝➔計畫）。
3. 逐字排查：
   - 簡體字（如开、会、进、质、项等）➔ 標示並改為正體字。
   - 中國大陸用語（如質量➔品質、項目➔專案、激活➔啟用、落實➔執行）➔ 標示在地化用語。
   - 法律統一用字（計畫、紀錄、公布）與公路局省道路線維持「台」字（台9線）。
4. 圖片客觀國安與特徵審核：
   - 中華民國國旗正常放行。
   - 中共軍機特徵（如殲-10/20前置鴨翼、腹部進氣道）精準攔截於 securityAlerts 與 imageAnomalies。
   - 機敏軍事基地（如志航基地設施）標記國安告警。
5. 若原稿本身具有章節或條列編號但階層混亂（例如「一、」「1.」「(1)」層次顛倒），請依台灣世曦 04208 報告書體例（第一章 → 1.1 → 1.1.1 → 一、 → 1. → (1)）自動校正重排編號；若原稿為一般短文或表單截圖則維持原段落結構，切勿強加章節編號。
6. 在 improvedText 欄位中，輸出「修正所有錯字、語境誤用（如改為私事待辦）、簡體字、大陸用語與錯亂編號後的完整文字（若僅上傳圖片，請輸出圖片 OCR 修正後的完整表單文字內容）」，並務必保留清晰的換行（\\n）與段落間距。`;
  } else if (currentMode === 'letter') {
    const priorDocRule =
      hasImage && combinedMainText
        ? `\n4. 【前案截圖參照＋變更說明生稿規則】：使用者同時提供了「先前已核定表單／公文／組織截圖」與「本次變更說明文字」。請務必先高精度讀取圖片中的原核定文號、原核定日期、原計畫名稱、原受文者／組織名單與體例，再將文字欄位的本次變更／新增事項自然整合，直接撰擬一份可直接發出的新版正式函稿（帶入前次核定文號作為依據）！`
        : '';
    modeSpecificPrompt = `【功能：函稿（${currentSpec.tag}）】
請依照行政院《文書處理手冊》正式函稿格式進行檢核或生成：
1. 抓出所有錯別字、語境同音字（含圖片 OCR 文字）、上下行稱謂與期望語錯誤，逐一列入 typos 與 issues 陣列。
   - 【公文 OCR 二次語意強制校對】：讀取圖片文字後，必須依公文慣用語二次複核形近錯字（例如結語必為「陳請核示」「陳請鑒核」「敬請核奪」「請查照」「請鑒核」，絕不可誤植為「陳請核心」等非公文詞彙！）。
2. 於 improvedText 產出完整正式函稿，【務必使用 \\n 明確分段換行】，格式如下：
受文者：...
主旨：...

說明：
一、...
二、...

擬辦：...（若需陳核）
正本：...
副本：...
3. 省道路線維持「台」字（台9線）；圖片國安審查（國旗放行、攔截中共殲-10/20鴨翼與基地標示）。${priorDocRule}`;
  } else if (currentMode === 'memo') {
    const priorDocRule =
      hasImage && combinedMainText
        ? `\n4. 【前案截圖參照＋變更說明生稿規則】：使用者同時提供了「先前已核定簽辦／計畫組織表單截圖」與「本次變更說明文字」。請務必先高精度讀取圖片中的原核定文號、原核定日期、計畫名稱、原人員／組織名單與既有體例，再將文字欄位的本次變更／新增人員與事項自然整合，直接撰擬一份完整的新版三段式簽辦稿（主動帶入原核定文號作為依據）！`
        : '';
    modeSpecificPrompt = `【功能：簽辦（${currentSpec.tag}）】
請依照行政院《文書處理手冊》機關內部三段式簽稿體例進行檢核或生成：
1. 抓出所有錯別字、語境同音字（含圖片 OCR 文字）、公文語病（如誤用「簽呈」、「層報」）與法規依據缺漏，逐一列入 typos 與 issues 陣列。
   - 【公文 OCR 二次語意強制校對】：讀取圖片文字後，必須依公文慣用語二次複核形近錯字（例如簽辦結語必為「陳請核示」「陳請鑒核」「敬陳核奪」「奉核後」，絕不可誤植為「陳請核心」等非公文詞彙！）。
2. 於 improvedText 產出標準三段式簽稿，【務必使用 \\n 明確分段換行，絕不可擠在同一行】，格式如下：
主旨：...

說明：
一、...
二、...

擬辦：...
3. 省道路線維持「台」字（台9線）；圖片國安審查（國旗放行、攔截中共殲-10/20鴨翼與基地標示）。${priorDocRule}`;
  } else {
    modeSpecificPrompt = `【功能：會議紀錄（${currentSpec.tag}）】
請依照行政院《文書處理手冊》標準會議紀錄格式進行整理與檢核：
1. 【特別注意】：本模式為「會議紀錄」，【嚴禁】套用函稿或簽辦的「主旨、說明、擬辦」格式！
2. 抓出原稿與圖片中所有錯別字、語境同音字（列入 typos 與 issues）。
3. 於 improvedText 產出標準會議紀錄，【務必使用 \\n 明確分段換行與層次縮排，絕不可擠在同一行】，格式如下：
會議名稱：...
時間：...
地點：...
主席：...
出列席人員：...

壹、主席致詞：
...

貳、報告事項：
...

參、討論事項與決議（明確列管權責）：
一、...
  (一) 主辦單位：...
  (二) 協辦單位：...
  (三) 辦理期限：...

肆、臨時動議：
...

伍、散會：...
4. 省道路線維持「台」字（台9線）；圖片國安審查（國旗放行、攔截中共殲-10/20鴨翼與基地標示）。`;
  }

  const userPrompt = `${modeSpecificPrompt}
${combinedBasisText ? `\n${combinedBasisText}\n` : ''}
${combinedAttachmentText ? `\n【隨文附件內容】：\n${combinedAttachmentText}\n` : ''}
${isMissingAttachment ? `\n【系統提醒】：內文提及如附件但未上傳，請於 issues 提醒確認是否漏傳附件。\n` : ''}

待處理之主體內容如下：
${combinedMainText || '（使用者上傳了圖片/表單截圖，請務必對圖片內所有文字執行 OCR 逐字校對，特別注意欄位語境同音錯字如「私事代辦➔私事待辦」，並同時檢查視覺國安特徵！）'}
`;

  const parts = [{ text: userPrompt }];
  if (hasImage) {
    parts.push({
      inlineData: {
        mimeType: uploadedImageMime || 'image/jpeg',
        data: uploadedImageBase64
      }
    });
  }

  return {
    contents: [{ role: 'user', parts }],
    systemInstruction: { parts: [{ text: currentSpec.systemPrompt }] },
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          score: { type: 'NUMBER' },
          status: { type: 'STRING' },
          openingGreeting: { type: 'STRING' },
          summary: { type: 'STRING' },
          securityAlerts: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                alertType: { type: 'STRING' },
                message: { type: 'STRING' }
              },
              required: ['alertType', 'message']
            }
          },
          imageAnomalies: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                location: { type: 'STRING' },
                description: { type: 'STRING' },
                severity: { type: 'STRING' },
                suggestion: { type: 'STRING' }
              },
              required: ['location', 'description', 'severity', 'suggestion']
            }
          },
          metrics: {
            type: 'OBJECT',
            properties: {
              structure: { type: 'STRING' },
              tone: { type: 'STRING' },
              typosCount: { type: 'STRING' },
              privacy: { type: 'STRING' }
            },
            required: ['structure', 'tone', 'typosCount', 'privacy']
          },
          issues: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                category: { type: 'STRING' },
                severity: { type: 'STRING' },
                originalText: { type: 'STRING' },
                comment: { type: 'STRING' },
                recommendation: { type: 'STRING' }
              },
              required: ['category', 'severity', 'originalText', 'comment', 'recommendation']
            }
          },
          typos: {
            type: 'ARRAY',
            items: {
              type: 'OBJECT',
              properties: {
                location: { type: 'STRING' },
                original: { type: 'STRING' },
                suggested: { type: 'STRING' },
                errorCategory: { type: 'STRING' }
              },
              required: ['location', 'original', 'suggested', 'errorCategory']
            }
          },
          improvedText: {
            type: 'STRING',
            description:
              '修正後完整文字內容。必須使用換行字元(\\n)清楚分段與條列（例如主旨、說明、一、二、擬辦或會議紀錄壹、貳、參各段皆須獨立成行），嚴禁將多個段落擠在同一行。'
          },
          procurementNote: { type: 'STRING' }
        },
        required: [
          'score',
          'status',
          'openingGreeting',
          'summary',
          'securityAlerts',
          'imageAnomalies',
          'metrics',
          'issues',
          'typos',
          'improvedText'
        ]
      }
    }
  };
}

export function buildRefinementPayload({ currentMode, currentSpec, currentText, instruction, historyMessages = [] }) {
  const modeLabel = currentMode === 'letter' ? '正式函稿' : '機關內部簽稿';
  const recentTurns = historyMessages
    .slice(-6)
    .map(m => `${m.role === 'user' ? '使用者指示' : '修訂摘要'}：${m.text}`)
    .join('\n');

  const prompt = `請依據使用者的修訂指示，調整目前的【${modeLabel}】內容。
【嚴格要求】：
1. 保留標準公文體例與清晰分段換行（\\n），絕不可將主旨、說明、擬辦擠在同一行。
2. 省道路線維持「台」字（如台9線），符合台灣公務用語與法律統一用字。
3. 僅輸出 JSON，包含修正後的完整文稿 improvedText 與本次修訂簡要說明 summaryNote。

${recentTurns ? `【先前修訂紀錄】：\n${recentTurns}\n\n` : ''}【目前文稿】：
${currentText}

【本次使用者修訂指示】：
${instruction}`;

  return {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    systemInstruction: { parts: [{ text: currentSpec.systemPrompt }] },
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          improvedText: {
            type: 'STRING',
            description: '修訂後的完整公文內容，必須使用換行字元(\\n)清楚分段與條列。'
          },
          summaryNote: {
            type: 'STRING',
            description: '簡要說明本次依據指示調整的重點（30字內）。'
          }
        },
        required: ['improvedText', 'summaryNote']
      }
    }
  };
}

export async function requestCloudAiProxy(modelId, payload, userApiKey) {
  async function executeSingleCall(targetModel) {
    if (userApiKey) {
      const directUrl = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${encodeURIComponent(userApiKey)}`;
      const res = await fetch(directUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Google API 回傳錯誤 (${res.status}): ${errText.slice(0, 200)}`);
      }
      const data = await res.json();
      const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawJson) throw new Error('模型未回傳有效內文，請重試');
      return { parsed: JSON.parse(rawJson), usedModel: targetModel, fallbackUsed: false };
    }

    const proxyPayload = { model: targetModel, ...payload };
    const res = await fetch(`${PROXY_BASE_URL}/`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(proxyPayload)
    });

    if (!res.ok) {
      const errText = await res.text();
      const err = new Error(`Worker 代理錯誤 (${res.status}): ${errText.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }

    const data = await res.json();
    if (data.error) {
      const err = new Error(data.error.message || JSON.stringify(data.error));
      err.status = data.error.code || 500;
      throw err;
    }

    const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawJson) {
      throw new Error('模型未回傳有效內文，請重試');
    }
    return { parsed: JSON.parse(rawJson), usedModel: targetModel, fallbackUsed: false };
  }

  try {
    return await executeSingleCall(modelId);
  } catch (err) {
    // 若進階模型發生逾時或異常，無縫切換至預設高速核心
    if (modelId !== DEFAULT_MODEL) {
      console.warn(`主模型 ${modelId} 發生異常 (${err.message})，啟動自動容錯切換至 ${DEFAULT_MODEL}...`);
      const fallbackRes = await executeSingleCall(DEFAULT_MODEL);
      fallbackRes.fallbackUsed = true;
      return fallbackRes;
    }
    throw err;
  }
}
