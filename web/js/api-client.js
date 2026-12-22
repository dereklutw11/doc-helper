/**
 * 雲端 AI 代理通訊模組
 * 透過 Cloudflare Worker 代理呼叫 Gemini API，並支援 524/逾時自動降級至 gemini-3.5-flash-lite。
 */

import { DEFAULT_MODEL, PROXY_BASE_URL } from './config.js';
import { buildAuthHeaders } from './auth-client.js';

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

export function buildBaselineExtractionPayload({ projectTag, specs = [] }) {
  const TOTAL_BUDGET = 180000;
  const count = Math.max(1, specs.length);
  const perFileBudget = Math.max(8000, Math.floor(TOTAL_BUDGET / count));
  const manifestLines = specs.map((sp, idx) => {
    const ver = Math.max(1, Number(sp.version || 1));
    return `${idx + 1}. ${sp.title || '未命名規範'}（檔名：${sp.fileName || '未記錄'}｜版次：v${ver}｜字數：${Number(sp.charCount || (sp.contentText || '').length).toLocaleString('zh-TW')} 字）`;
  });
  const contentsBlock = specs
    .map((sp, idx) => {
      const ver = Math.max(1, Number(sp.version || 1));
      const body = String(sp.contentText || '').slice(0, perFileBudget);
      return `【檔案 ${idx + 1}：${sp.title || '未命名規範'}（${sp.fileName || ''} / v${ver}）】\n${body}`;
    })
    .join('\n\n');

  const prompt = `【階段一：建立審查基準（標案：${projectTag}）】
請擔任由產、官、學三界 20 年以上經驗專家組成之公共工程審查委員會，深度研讀以下已上傳之招標／契約基準文件，建構全組共用之結構化《本案審查基準》。

請以繁體中文 Markdown 格式輸出於 baselineMarkdown 欄位，必須包含：
### 一、已確認接收之基準文件清單
（逐筆列出檔名、標題、版次與主要涵蓋章節）

### 二、本案關鍵履約要件總表
（每項請盡量標註出處檔名與章節；若文件未提及則明確寫「本批文件未載明」，嚴禁憑空臆測）
- **標案名稱與主辦機關**：
- **工期與開竣工要件**：
- **重要里程碑與交付期程**：
- **特殊技術規格（含機電／交控設備、通訊協定、FAT/SAT/SIT/Burn-in 要求）**：
- **罰則與扣款重點**：
- **品管人員／職安衛人員配置規定**：
- **資通安全與禁用品項規定（含原產地查核）**：
- **其他特殊契約／保固／備品／教育訓練條件**：

【檔案清單】：
${manifestLines.join('\n')}

【文件內容】：
${contentsBlock}`;

  return {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    systemInstruction: {
      parts: [
        {
          text: '你是精通《政府採購法》、《公共工程施工品質管理作業要點》、機電交控與資通安全規範的公共工程專家審查委員會。請嚴格忠實依據上傳文件萃取契約履約要件，不可捏造條款或數字。'
        }
      ]
    },
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: {
          baselineMarkdown: {
            type: 'STRING',
            description: '完整結構化之《本案審查基準》Markdown 文字'
          }
        },
        required: ['baselineMarkdown']
      }
    }
  };
}

export function buildInspectionPayload({
  currentMode,
  officialSubType = 'letter',
  minutesFormat = 'formal',
  reviewDocType = 'auto',
  currentSpec,
  combinedMainText,
  combinedBasisText,
  combinedAttachmentText,
  isMissingAttachment,
  hasImage = false,
  uploadedImageMime = '',
  uploadedImageBase64 = '',
  pdfFileData = null,
  pdfFileDatas = [],
  uploadedImages = [],
  hasProjectSpecs = false,
  activeProjectTag = '',
  strictProofread = false
}) {
  const normalizedPdfs = Array.isArray(pdfFileDatas) && pdfFileDatas.length > 0
    ? pdfFileDatas
    : pdfFileData?.fileUri
      ? [pdfFileData]
      : [];
  const normalizedImages = Array.isArray(uploadedImages) && uploadedImages.length > 0
    ? uploadedImages
    : hasImage && uploadedImageBase64
      ? [{ mimeType: uploadedImageMime || 'image/jpeg', base64: uploadedImageBase64, name: '上傳圖片', role: 'source' }]
      : [];
  const hasAnyImage = normalizedImages.length > 0;
  const hasAnyPdf = normalizedPdfs.length > 0;
  let modeSpecificPrompt = '';
  if (currentMode === 'review') {
    const docTypeLabelMap = {
      auto: '自動判別文件類型（施工計畫書／品質計畫書／送審型錄／職安衛或交維計畫／一般工程報告）',
      construction: '施工計畫書',
      quality: '品質計畫書',
      catalog: '送審型錄／材料設備審查',
      safety: '職安衛／交通維持計畫',
      general: '一般工程報告／設計成果／簡報'
    };
    const checklistByType = {
      construction: '重點查核：工法可行性與工序邏輯、吊裝／機具噸數與淨空檢核、關鍵路徑（Critical Path）與網圖合理性、人機料配置、跨專業界面（機電／交控／消防／照明通風／土木／既有管線）、營運中施工影響、停電切換窗口與緊急應變程序。',
      quality: '重點查核：依《公共工程施工品質管理作業要點》逐章查核品管組織專任性（品管人員不得兼任工地主任）、施工要領、量化品質管理標準（具體數值、容許誤差、試驗頻率與 CNS/IEC/ASTM 標準）、檢驗停留點（Hold Point）、自主檢查表量化指標（嚴禁僅寫「符合規定」「良好」）、不合格品管制與矯正預防措施。',
      catalog: '重點查核：逐項比對契約規範規格（如工作溫度、防護等級 IP、傳輸速率、耐候／防雷／EMC 等）是否低於契約要求、是否對應詳細價目表項次、原廠授權書／出廠證明／TAF 或第三方試驗報告、保固年限與備品清單、資通安全與禁用廠牌查核。',
      safety: '重點查核：高風險作業（夜間封道、隧道、高架、活電 LOTO 上鎖掛牌、局限空間氣體偵測、高處防墜）防護計畫、交維漸變段尺寸計算、錐桶間距與 LED 導引警示配置圖說、緊急聯防與醫療通報網。',
      general: '重點查核：技術論證完整性、計算公式與圖表數值前後一致性、引用法規與工程標準是否為最新版次、風險評估與改善措施可行性。',
      auto: '先判斷送審文件類型，再切換對應執業技師視角深度審查工法可行性、參數與標準合規性、跨專業界面衝突、量化驗收標準、檢驗停留點與職安／交維風險。'
    };
    const docTypeHint = docTypeLabelMap[reviewDocType] || docTypeLabelMap.auto;
    const focusChecklist = checklistByType[reviewDocType] || checklistByType.auto;
    const scopeDirective = hasProjectSpecs
      ? `【審查模式：個案契約審查（標案：${activeProjectTag || '已套用指定規範'}）】— 必須優先比對上方【階段一：本案已建檔審查基準】與【標案招標規範／契約依據】（含尚未納入基準之新檔原文），每筆意見務必標註具體依據來源（例：「【依據：工作說明書第8條】」「【依據：品管要點第4點】」）。`
      : `【審查模式：通案法規審查（未選取特定標案）】— 僅依國家法令與公共工程通案規範進行審查，嚴禁憑空臆測或捏造未上傳之標案契約條款；每筆意見標註對應法規或工程標準依據。`;
    modeSpecificPrompt = `【功能：階段二 — 產官學專家審查委員會聯席實質技術審查（目標類型：${docTypeHint}）】
${scopeDirective}
請綜合產（顧問／執業技師）、官（資深工程司）、學（大學教授）三界視角深度審查，但【嚴禁】在意見表內文印出角色標籤（如「[大學教授]」「[機關代表]」），所有意見皆須以正式監造審查語氣撰寫並明確標註【依據來源】：
1. 【嚴禁】將廠商送審技術文件改寫為「主旨、說明、擬辦」公文格式！
2. 【類型聚焦重點】：${focusChecklist}
3. 【五大聯席審查維度（地毯式檢核）】：
   (1) **契約符合性檢核**：廠商計畫內容、設備規格、人力配置、工期進度是否與招標文件／契約規定矛盾、漏項或偷工減料之嫌。
   (2) **法規與品管落實度**：自主檢查表、檢試驗計畫、材料設備送審管制總表、不合格品管制、矯正與預防措施是否符合《公共工程施工品質管理作業要點》及三級品管精神（嚴禁檢查標準僅寫「符合規定」「良好」）。
   (3) **機電與交通控制系統專屬檢核**（視文件屬性逐項把關）：
       - 設備送審與資安合規：「材料設備送審管制總表」是否涵蓋主要機電／交控設備（PLC、伺服器、攝影機、CMS、偵測器、UPS、配電盤等），是否明確規範型錄、計算書、出廠證明、同等品審查程序，以及資通訊產品原產地查核（嚴防違規使用大陸廠牌元件或軟體）。
       - FAT / SAT 與整合測試（SIT）：是否具體包含工廠測試（FAT）、現場單體測試（SAT）、系統整合測試（SIT）及燒機／試運轉測試（Burn-in Test）；測試項目、儀器校正有效期、量化合格判定標準及見證機制是否明確。
       - 系統整合與新舊切轉（Cutover）：子系統通訊協定（如 Modbus、OPC、NTCIP）、資料庫對接、SCADA／交控中心聯動邏輯及資安防護（帳號權限、防火牆、日誌保存）；涉及既有系統更新者是否提出不斷電／不停運切轉方案與回復原狀（Rollback）緊急應變機制。
       - 施工界面與職安衛防護：土建／機電／電信／台電界面協調與管線套繪衝突檢討；活電作業、感電防護、隧道／道路交維與夜間施工安全具體防範措施。
       - 維運界面與移交管理：維護性設計（檢修空間、標籤與線號編碼）、竣工圖說與操作維護手冊標準、備品清冊與移交方式、教育訓練計畫（時數、對象、實機演練與考核）。
   (4) **施工可行性與風險評估**：施工方法、資源配置與緊急應變是否具體可行，揪出「複製貼上」之空泛套版內容。
   (5) **文件品質與邏輯性**：檢核有無張冠李戴（殘留他案名稱／地名／舊版法規）、前後數據矛盾、圖表與文字不符等低級錯誤。
4. 若有附帶多份 PDF／圖片或另冊附件，請跨冊比對一致性與缺漏，並在 \`pageRef\` 標註所屬檔名與頁碼。
5. 必須完整產出 \`reviewSheet\`（制式《計畫審查意見表》）：
   - 自動擷取封面基本資料：\`projectName\`、\`agencyName\`、\`supervisorUnit\`（未註明則填「台灣世曦工程顧問股份有限公司」）、\`contractorName\`、\`reviewItem\`、\`submitDate\`、\`submitVersion\`。
   - 每筆 \`items\` 必須具體追蹤，格式採「問題事實與落差 → 實務風險 → 具體修正或補件要求【依據：明確來源】」（嚴禁印出產官學角色標籤）：
     * \`seq\`：序號（1, 2, 3...）
     * \`pageRef\`：具體頁碼、章節或圖表編號
     * \`comment\`：具體可執行之專業工程審查意見（含【依據：...】）
     * \`remark\`：嚴格限定五級分類：「重大缺失」「契約不符」「技術疑義」「一般修正」「文字勘誤」
6. 必須填寫 \`reviewRecommendation\`（嚴格限填：「同意備查」、「修正後再審」或「退回重送」之一）與 \`topCriticalFindings\`（列出最關鍵的 3 項重大缺失陣列，每項精簡指出問題、風險與依據來源）。
7. \`summary\` 開頭寫明【總體審查結論：同意備查／修正後再審／退回重送】，並整體評估計畫成熟度與核心風險。
8. \`metrics\` 依序填入工程審查指標：\`structure\`（章節與法規完整度）、\`tone\`（契約規範符合度）、\`typosCount\`（重大／技術缺失統計）、\`privacy\`（工程與資安風險評估）。
9. 【嚴格收緊紅框警示門檻（零誤報）】：
   - \`securityAlerts\` **僅限**確實出現：(a) 明確具名禁用大陸廠牌或資安黑名單產品、(b) 涉及重大公共安全／結構／觸電致命緊急工安風險、(c) 個資外洩／底價機密／軍事敏感座標。
   - 一般的「未附原廠出廠證明／試驗報告」「未標示契約項次」「規格參數不符」皆屬常態契約缺件，**一律只寫入 \`reviewSheet.items\`，嚴禁填入 \`securityAlerts\`**！
10. 錯別字與用語勘誤僅列為附帶項目填入 \`typos\`，絕不可喧賓奪主。於 \`improvedText\` 留 100 字內簡要純文字摘要即可。`;
  } else if (currentMode === 'official') {
    const priorDocRule =
      (hasAnyImage || hasAnyPdf || /原核定|變更項目|沿用|前案/.test(combinedMainText)) && combinedMainText
        ? `\n4. 【以舊檔變更生稿與差異對照規則】：若使用者提供了「先前已核定公文／表單截圖或檔案」與「本次變更說明」，請務必先高精度讀取原核定文號、日期、計畫名稱與名單，整合成新版完整表單，並務必於 \`revisionDiff\` 陣列列出每一欄位的「原案內容 (\`previousVal\`) vs 新版內容 (\`updatedVal\`)」與 \`changeType\`（沿用／異動／新增／刪除）。`
        : '';

    const strictRule = strictProofread
      ? `\n【嚴格校對模式（純挑錯字，嚴禁改寫原句）】：
- 本次僅執行錯別字、簡體字、形近／音近誤植（如辦理≠辨理、履約≠履行、陳請核示≠陳請核心、擬辦≠擬版、計畫≠計晝、紀錄≠記錄）勘誤，逐一列入 \`typos\`。
- **嚴禁改寫原文語意、句型結構或標點符號**；\`improvedText\` 與 \`companyForm\` 各欄除替換錯別字及必要資安／個資去識別化遮罩外，必須完全保留原文。`
      : '';
    const commonOcrRule = `抓出所有錯別字、簡體字、語境同音字與採購高頻易錯詞（辦理≠辨理、履約≠履行、紀錄≠記錄；含圖片 OCR 二次複核：陳請核示≠陳請核心、擬辦≠擬版、鈞長≠均長、私事待辦≠私事代辦、計畫≠計晝、請 查照、請 鑒核），逐一列入 typos 與 issues 陣列。${strictProofread ? '' : '落實「挪抬」空格（如「促請 貴公司」「請 查照」），去除口語情緒詞（非常、很、覺得、趕快）並轉譯為精準行政用語。'}省道路線維持「台」字；圖片國安審查（國旗放行、攔截中共殲-10/20鴨翼與基地標示）；若發現軍事營區／要塞管制區明確位置／座標／地號或個人身分證／私人電話／住址，須於 \`securityAlerts\` 發出告警並主動於內文遮罩去識別化（如「特定管制區」「A123***789」「0912-***-456」）。`;
    const officialConclusionRule = `\n【總體檢核結論、採購提醒與嚴格紅框規則】：
- 必須填寫 \`reviewRecommendation\`，嚴格限填：「可直接發文／呈核」、「修正後發文」或「建議大幅修訂」三者之一。
- 必須填寫 \`topCriticalFindings\`（列出最關鍵的前 3 項公文修訂重點陣列，如上下行稱謂、語氣體例、重要錯字或漏項；若無明顯缺失可留空陣列）。
- \`summary\` 開頭寫明【總體檢核結論：可直接發文／呈核／修正後發文／建議大幅修訂】，簡要評估格式、語氣與完整度。
- 若涉及採購爭議、契約變更、罰款或履約調解，於 \`procurementNote\` 填入：「本內容僅供參考，仍請依 貴單位內規及採購契約具體條文辦理。」；未涉及則填空字串 ""。
- \`securityAlerts\` 僅限真實個資外洩、軍事要塞座標、底價機密、禁用大陸廠牌資通訊產品或明確國安影像特徵；一般錯字、語氣不當或漏附件一律只寫入 issues／typos，嚴禁填入 securityAlerts。${strictRule}`;

    if (officialSubType === 'memo') {
      modeSpecificPrompt = `【功能：公文 — 公司「簽辦單」】
1. ${commonOcrRule}
2. 務必完整填寫 \`companyForm\`（\`formType: "memo"\`, \`formTitle: "簽辦單"\`），\`fields\` 依序包含：
   - \`{ key: "subject", label: "主旨", isInternal: false }\`
   - \`{ key: "body", label: "說明", isInternal: false }\`（條列使用 \\n 換行）
   - \`{ key: "action", label: "擬辦", isInternal: false }\`（結語如「陳請核示」「陳請鑒核」）
3. 同步於 \`improvedText\` 輸出對應純文字版（含清楚換行）。${priorDocRule}${officialConclusionRule}`;
    } else if (officialSubType === 'memorandum') {
      modeSpecificPrompt = `【功能：公文 — 公司「備忘錄稿」】
1. ${commonOcrRule}
2. 務必完整填寫 \`companyForm\`（\`formType: "memorandum"\`, \`formTitle: "備忘錄稿"\`），\`fields\` 依序包含：
   - \`{ key: "internalNote", label: "簽稿說明", isInternal: true }\`（必填：自動代擬內部呈核說明）
   - \`{ key: "replyRequired", label: "需受文者回覆", isInternal: false }\`（填「是」或「否」，視需求註明期限）
   - \`{ key: "to", label: "正本", isInternal: false }\`
   - \`{ key: "cc", label: "副本", isInternal: false }\`
   - \`{ key: "attachments", label: "發文附件", isInternal: false }\`
   - \`{ key: "subject", label: "主旨", isInternal: false }\`
   - \`{ key: "body", label: "說明", isInternal: false }\`（條列使用 \\n 換行）
3. 同步於 \`improvedText\` 輸出對應純文字版（含清楚換行）。${priorDocRule}${officialConclusionRule}`;
    } else if (officialSubType === 'meeting_notice') {
      modeSpecificPrompt = `【功能：公文 — 公司「開會通知單稿」】
1. ${commonOcrRule}
2. 務必完整填寫 \`companyForm\`（\`formType: "meeting_notice"\`, \`formTitle: "開會通知單稿"\`），\`fields\` 依序包含：
   - \`{ key: "internalNote", label: "簽稿說明", isInternal: true }\`（自動代擬內部呈核說明）
   - \`{ key: "externalSend", label: "對外發文", isInternal: false }\`（填「是」或「否」）
   - \`{ key: "meetingTitle", label: "會議主題", isInternal: false }\`
   - \`{ key: "meetingTime", label: "開會時間", isInternal: false }\`
   - \`{ key: "meetingPlace", label: "開會地點", isInternal: false }\`
   - \`{ key: "host", label: "主持人", isInternal: false }\`
   - \`{ key: "attendees", label: "出列席人員", isInternal: false }\`
   - \`{ key: "notes", label: "備註", isInternal: false }\`
3. 同步於 \`improvedText\` 輸出對應純文字版（含清楚換行）。${priorDocRule}${officialConclusionRule}`;
    } else {
      modeSpecificPrompt = `【功能：公文 — 公司「函(書函)稿」】
1. ${commonOcrRule}
2. 務必完整填寫 \`companyForm\`（\`formType: "letter"\`, \`formTitle: "函(書函)稿"\`），省略公司系統自動帶入欄位（發文日期、發文字號、聯絡電話／地址），\`fields\` 依序包含：
   - \`{ key: "internalNote", label: "簽稿說明", isInternal: true }\`（自動代擬簡要內部呈核說明，明確標註供內部簽核用）
   - \`{ key: "docType", label: "文別", isInternal: false }\`（填「函」或「書函」）
   - \`{ key: "attachments", label: "發文附件", isInternal: false }\`
   - \`{ key: "to", label: "正本", isInternal: false }\`
   - \`{ key: "cc", label: "副本", isInternal: false }\`
   - \`{ key: "subject", label: "主旨", isInternal: false }\`
   - \`{ key: "body", label: "說明", isInternal: false }\`（條列使用 \\n 換行）
3. 同步於 \`improvedText\` 輸出對應純文字版（含清楚換行）。${priorDocRule}${officialConclusionRule}`;
    }
  } else if (currentMode === 'minutes' && minutesFormat === 'company_memo') {
    const strictMinutesRule = strictProofread
      ? `\n【嚴格校對模式（純挑錯字，嚴禁改寫原句）】：僅修正錯別字、簡體字與誤植（辦理≠辨理、履約≠履行、紀錄≠記錄、計畫≠計晝）並列入 \`typos\`，嚴禁改寫原文語意、句型結構與標點（資安／個資遮罩仍照常執行）。`
      : '';
    modeSpecificPrompt = `【功能：紀錄 — 公司「洽公／會議／電話紀要」】
1. 抓出原稿與圖片中所有錯別字、簡體字與語境同音字（辦理≠辨理、履約≠履行、紀錄≠記錄、計畫≠計晝；列入 typos 與 issues）。
2. ${strictProofread ? '依嚴格校對原則保留原句，' : '濾除「我想、我覺得、那個、其實」等口語冗詞與情緒抱怨，正規化發言人職稱；'}嚴格區分「廠商訴求」與「機關同意／主席裁示」，未提及之辦理期限、權責單位或地點一律標註「（待確認）」，嚴禁捏造。
3. 務必完整填寫 \`companyForm\`（\`formType: "company_memo"\`, \`formTitle: "洽公／會議／電話紀要"\`），\`fields\` 依序包含：
   - \`{ key: "memoType", label: "種類", isInternal: false }\`（填「洽公」「會議」或「電話」）
   - \`{ key: "subject", label: "主旨", isInternal: false }\`
   - \`{ key: "time", label: "時間", isInternal: false }\`
   - \`{ key: "place", label: "地點", isInternal: false }\`
   - \`{ key: "host", label: "主持人", isInternal: false }\`
   - \`{ key: "participants", label: "人員", isInternal: false }\`
   - \`{ key: "summary", label: "摘要／結論", isInternal: false }\`（清楚條列並標註權責單位與期限）
   - \`{ key: "action", label: "擬辦", isInternal: false }\`
4. 同步於 \`improvedText\` 輸出對應純文字版（含清楚換行），並於 \`actionItems\` 萃取本次待辦清冊（task／owner／dueDate，無則回傳空陣列）。省道路線維持「台」字；涉及軍事營區／要塞座標／個資須告警並主動遮罩去識別化。
【總體檢核結論、採購提醒與嚴格紅框規則】：
- 必須填寫 \`reviewRecommendation\`，嚴格限填：「可直接陳核／發送」、「微調後陳核」或「建議補齊要項」三者之一。
- 必須填寫 \`topCriticalFindings\`（列出最關鍵的前 3 項紀錄補強重點，如決議缺漏、權責單位、辦理期限或重要勘誤；若無明顯缺失可留空陣列）。
- \`summary\` 開頭寫明【總體檢核結論：可直接陳核／發送／微調後陳核／建議補齊要項】，簡要評估完整性。
- 若涉及採購爭議、契約變更、罰款或履約調解，於 \`procurementNote\` 填入：「本內容僅供參考，仍請依 貴單位內規及採購契約具體條文辦理。」；未涉及則填空字串 ""。
- \`securityAlerts\` 僅限真實個資外洩、軍事要塞座標、底價機密、禁用大陸廠牌資通訊產品或明確國安影像特徵；一般錯字或漏期限一律只寫入 issues／typos，嚴禁填入 securityAlerts。${strictMinutesRule}`;
  } else {
    const strictMinutesRule = strictProofread
      ? `\n【嚴格校對模式（純挑錯字，嚴禁改寫原句）】：僅修正錯別字、簡體字與誤植（辦理≠辨理、履約≠履行、紀錄≠記錄、計畫≠計晝）並列入 \`typos\`，嚴禁改寫原文語意、句型結構與標點（資安／個資遮罩仍照常執行）。`
      : '';
    modeSpecificPrompt = `【功能：會議紀錄（${currentSpec.tag}）】
請依照行政院《文書處理手冊》標準會議紀錄格式進行整理與檢核：
1. 【特別注意】：本模式為「會議紀錄」，【嚴禁】套用函稿或簽辦的「主旨、說明、擬辦」格式！
2. 抓出原稿與圖片中所有錯別字、簡體字與語境同音字（辦理≠辨理、履約≠履行、紀錄≠記錄、計畫≠計晝；列入 typos 與 issues）。
3. ${strictProofread ? '依嚴格校對原則保留原句結構與標點，' : '濾除「我想、我覺得、那個、其實」等口語冗詞與情緒抱怨，正規化發言人職稱；'}嚴格區分「廠商訴求／發言意見」與「主席裁示／決議」，絕不可把廠商單方說法寫成機關已同意；原稿未提及之辦理期限、主辦／協辦單位或地點一律標註「（待確認）」，嚴禁憑空編造。
4. 於 improvedText 產出標準會議紀錄，【務必使用 \\n 明確分段換行與層次縮排，絕不可擠在同一行】，格式如下：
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
5. 同步於 \`actionItems\` 萃取本次會議決議與待辦追蹤清冊（每筆含 task／owner／dueDate，無則回傳空陣列）。省道路線維持「台」字（台9線）；涉及軍事營區／要塞座標／個資須告警並主動遮罩去識別化。
【總體檢核結論、採購提醒與嚴格紅框規則】：
- 必須填寫 \`reviewRecommendation\`，嚴格限填：「可直接陳核／發送」、「微調後陳核」或「建議補齊要項」三者之一。
- 必須填寫 \`topCriticalFindings\`（列出最關鍵的前 3 項紀錄補強重點，如決議缺漏、權責單位、辦理期限或重要勘誤；若無明顯缺失可留空陣列）。
- \`summary\` 開頭寫明【總體檢核結論：可直接陳核／發送／微調後陳核／建議補齊要項】，簡要評估完整性。
- 若涉及採購爭議、契約變更、罰款或履約調解，於 \`procurementNote\` 填入：「本內容僅供參考，仍請依 貴單位內規及採購契約具體條文辦理。」；未涉及則填空字串 ""。
- \`securityAlerts\` 僅限真實個資外洩、軍事要塞座標、底價機密、禁用大陸廠牌資通訊產品或明確國安影像特徵；一般錯字或漏期限一律只寫入 issues／typos，嚴禁填入 securityAlerts。${strictMinutesRule}`;
  }

  const mediaManifestLines = [];
  normalizedPdfs.forEach((p, idx) => {
    const roleLabel = p.role === 'basis' ? '參考依據' : '待檢核本文／另冊';
    mediaManifestLines.push(`- PDF 附件 ${idx + 1}：${p.name || 'document.pdf'}（角色：${roleLabel}）`);
  });
  normalizedImages.forEach((img, idx) => {
    const roleLabel = img.role === 'basis' ? '參考依據' : '待檢核本文／另冊';
    mediaManifestLines.push(`- 圖片附件 ${idx + 1}：${img.name || 'image.png'}（角色：${roleLabel}）`);
  });
  const mediaManifestBlock =
    mediaManifestLines.length > 0 ? `\n【隨附多檔 PDF／圖片清單（依序附加於後方）】：\n${mediaManifestLines.join('\n')}\n` : '';

  const userPrompt = `${modeSpecificPrompt}
${combinedBasisText ? `\n${combinedBasisText}\n` : ''}
${combinedAttachmentText ? `\n【隨文附件內容】：\n${combinedAttachmentText}\n` : ''}
${mediaManifestBlock}
${isMissingAttachment ? `\n【系統提醒】：內文提及如附件但未上傳，請於 issues 提醒確認是否漏傳附件。\n` : ''}

待處理之主體內容如下：
${combinedMainText || (hasAnyPdf ? '（已夾帶 PDF 技術文件，請完整閱讀各頁內容、圖表與表格進行審查並產出計畫審查意見表！）' : '（使用者上傳了圖片/表單截圖，請務必對圖片內所有文字執行 OCR 逐字校對，特別注意公文常見誤讀如「陳請核示≠陳請核心」「擬辦≠擬版」「鈞長≠均長」「私事待辦≠私事代辦」「計畫≠計晝」，並同時檢查視覺國安特徵！）')}
`;

  const parts = [{ text: userPrompt }];
  for (const pdfItem of normalizedPdfs) {
    if (!pdfItem?.fileUri) continue;
    parts.push({
      fileData: {
        mimeType: pdfItem.mimeType || 'application/pdf',
        fileUri: pdfItem.fileUri
      }
    });
  }
  for (const imgItem of normalizedImages) {
    if (!imgItem?.base64) continue;
    parts.push({
      inlineData: {
        mimeType: imgItem.mimeType || 'image/jpeg',
        data: imgItem.base64
      }
    });
  }

  const schemaProps = {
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
  };

  const requiredFields = [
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
  ];

  if (currentMode === 'review') {
    schemaProps.improvedText = {
      type: 'STRING',
      description:
        '審查結論簡要摘要（100字內純文字即可，嚴禁改寫為公文主旨說明擬辦；所有逐項工程審查意見一律完整填入 reviewSheet.items）。'
    };
    schemaProps.reviewRecommendation = {
      type: 'STRING',
      description: '總體建議審查結果，嚴格限填：「同意備查」、「修正後再審」或「退回重送」三者之一'
    };
    schemaProps.topCriticalFindings = {
      type: 'ARRAY',
      description: '最關鍵的 3 項重大缺失（每項精簡明確指出問題、影響與依據來源，勿含角色標籤）',
      items: { type: 'STRING' }
    };
    schemaProps.reviewSheet = {
      type: 'OBJECT',
      description: '技術文件審查模式專用之制式《計畫審查意見表》結構（必填）',
      properties: {
        submitDate: { type: 'STRING' },
        submitVersion: { type: 'STRING' },
        projectName: { type: 'STRING' },
        agencyName: { type: 'STRING' },
        supervisorUnit: { type: 'STRING' },
        contractorName: { type: 'STRING' },
        reviewItem: { type: 'STRING' },
        items: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              seq: { type: 'NUMBER' },
              pageRef: { type: 'STRING' },
              comment: { type: 'STRING' },
              remark: { type: 'STRING' }
            },
            required: ['seq', 'pageRef', 'comment', 'remark']
          }
        }
      },
      required: ['submitDate', 'submitVersion', 'projectName', 'agencyName', 'supervisorUnit', 'contractorName', 'reviewItem', 'items']
    };
    requiredFields.push('reviewRecommendation', 'topCriticalFindings', 'reviewSheet');
  } else if (currentMode === 'official' || (currentMode === 'minutes' && minutesFormat === 'company_memo')) {
    const isOfficial = currentMode === 'official';
    schemaProps.reviewRecommendation = {
      type: 'STRING',
      description: isOfficial
        ? '總體檢核結論，嚴格限填：「可直接發文／呈核」、「修正後發文」或「建議大幅修訂」三者之一'
        : '總體檢核結論，嚴格限填：「可直接陳核／發送」、「微調後陳核」或「建議補齊要項」三者之一'
    };
    schemaProps.topCriticalFindings = {
      type: 'ARRAY',
      description: isOfficial
        ? '最關鍵的 3 項公文修訂重點（上下行稱謂、語氣體例、重要錯字或漏項）'
        : '最關鍵的 3 項紀錄補強重點（決議缺漏、權責單位、辦理期限或重要勘誤）',
      items: { type: 'STRING' }
    };
    schemaProps.companyForm = {
      type: 'OBJECT',
      description: '公司創稿表單與洽公紀要專用之結構化欄位資料（必填，供分欄編輯與一鍵複製）',
      properties: {
        formType: { type: 'STRING' },
        formTitle: { type: 'STRING' },
        fields: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              key: { type: 'STRING' },
              label: { type: 'STRING' },
              value: { type: 'STRING' },
              isInternal: { type: 'BOOLEAN' }
            },
            required: ['key', 'label', 'value', 'isInternal']
          }
        }
      },
      required: ['formType', 'formTitle', 'fields']
    };
    requiredFields.push('reviewRecommendation', 'topCriticalFindings', 'companyForm');

    if (currentMode === 'minutes') {
      schemaProps.actionItems = {
        type: 'ARRAY',
        description: '本次會議決議與待辦追蹤清冊（每筆包含事項、權責單位、辦理期限；若無待辦可回傳空陣列）',
        items: {
          type: 'OBJECT',
          properties: {
            task: { type: 'STRING' },
            owner: { type: 'STRING' },
            dueDate: { type: 'STRING' }
          },
          required: ['task', 'owner', 'dueDate']
        }
      };
      requiredFields.push('actionItems');
    }

    if (isOfficial) {
      schemaProps.revisionDiff = {
        type: 'ARRAY',
        description: '以舊檔變更生稿時之原案沿用 vs 本次異動欄位對照表',
        items: {
          type: 'OBJECT',
          properties: {
            field: { type: 'STRING' },
            previousVal: { type: 'STRING' },
            updatedVal: { type: 'STRING' },
            changeType: { type: 'STRING' }
          },
          required: ['field', 'previousVal', 'updatedVal', 'changeType']
        }
      };
    }
  } else {
    schemaProps.reviewRecommendation = {
      type: 'STRING',
      description: '總體檢核結論，嚴格限填：「可直接陳核／發送」、「微調後陳核」或「建議補齊要項」三者之一'
    };
    schemaProps.topCriticalFindings = {
      type: 'ARRAY',
      description: '最關鍵的 3 項紀錄補強重點（決議缺漏、權責單位、辦理期限或重要勘誤）',
      items: { type: 'STRING' }
    };
    schemaProps.actionItems = {
      type: 'ARRAY',
      description: '本次會議決議與待辦追蹤清冊（每筆包含事項、權責單位、辦理期限；若無待辦可回傳空陣列）',
      items: {
        type: 'OBJECT',
        properties: {
          task: { type: 'STRING' },
          owner: { type: 'STRING' },
          dueDate: { type: 'STRING' }
        },
        required: ['task', 'owner', 'dueDate']
      }
    };
    requiredFields.push('reviewRecommendation', 'topCriticalFindings', 'actionItems');
  }

  return {
    contents: [{ role: 'user', parts }],
    systemInstruction: { parts: [{ text: currentSpec.systemPrompt }] },
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: schemaProps,
        required: requiredFields
      }
    }
  };
}

export function buildRefinementPayload({ currentMode, currentSpec, currentText, instruction, historyMessages = [], companyForm = null }) {
  const modeLabel = currentMode === 'official' ? '正式公文' : currentMode === 'review' ? '計畫審查意見表' : '會議紀錄';
  const recentTurns = historyMessages
    .slice(-6)
    .map(m => `${m.role === 'user' ? '使用者指示' : '修訂摘要'}：${m.text}`)
    .join('\n');
  const formBlock = companyForm?.fields?.length
    ? `\n【目前結構化表單欄位 JSON（請同步更新對應欄位值並回傳完整 companyForm）】：\n${JSON.stringify(companyForm)}\n`
    : '';

  const prompt = `請依據使用者的修訂指示，調整目前的【${modeLabel}】內容。
【嚴格要求】：
1. 保留標準公文體例與清晰分段換行（\\n），絕不可將主旨、說明、擬辦擠在同一行。
2. 省道路線維持「台」字（如台9線），符合台灣公務用語與法律統一用字。
3. 僅輸出 JSON，包含修正後的完整文稿 improvedText、本次修訂簡要說明 summaryNote${companyForm?.fields?.length ? '，以及同步更新後的 companyForm' : ''}。

${recentTurns ? `【先前修訂紀錄】：\n${recentTurns}\n\n` : ''}【目前文稿】：
${currentText}
${formBlock}
【本次使用者修訂指示】：
${instruction}`;

  const schemaProps = {
    improvedText: {
      type: 'STRING',
      description: '修訂後的完整公文內容，必須使用換行字元(\\n)清楚分段與條列。'
    },
    summaryNote: {
      type: 'STRING',
      description: '簡要說明本次依據指示調整的重點（30字內）。'
    }
  };
  if (companyForm?.fields?.length) {
    schemaProps.companyForm = {
      type: 'OBJECT',
      properties: {
        formType: { type: 'STRING' },
        formTitle: { type: 'STRING' },
        fields: {
          type: 'ARRAY',
          items: {
            type: 'OBJECT',
            properties: {
              key: { type: 'STRING' },
              label: { type: 'STRING' },
              value: { type: 'STRING' },
              isInternal: { type: 'BOOLEAN' }
            },
            required: ['key', 'label', 'value', 'isInternal']
          }
        }
      }
    };
  }

  return {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    systemInstruction: { parts: [{ text: currentSpec.systemPrompt }] },
    generationConfig: {
      responseMimeType: 'application/json',
      responseSchema: {
        type: 'OBJECT',
        properties: schemaProps,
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
      const meta = data?.usageMetadata || {};
      fetch(`${PROXY_BASE_URL}/api/usage/report`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          promptTokens: Number(meta.promptTokenCount || 0),
          outputTokens: Number(meta.candidatesTokenCount || 0),
          totalTokens: Number(meta.totalTokenCount || 0)
        })
      }).catch(() => {});
      const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (!rawJson) throw new Error('模型未回傳有效內文，請重試');
      return { parsed: JSON.parse(rawJson), usedModel: targetModel, fallbackUsed: false };
    }

    const proxyPayload = { model: targetModel, ...payload };
    const res = await fetch(`${PROXY_BASE_URL}/`, {
      method: 'POST',
      headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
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
