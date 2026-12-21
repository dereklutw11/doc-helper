# 「公文小老師 AI 檢核系統」專案架構與跨電腦接續指南

> **給另一台電腦的 AI 助手**：開始工作前請先閱讀本文件，即可快速掌握系統現況、資安紅線與待辦清單。每次開工前請先執行 `git pull` 同步最新程式碼。

---

## 1. 系統總覽與線上架構

| 項目 | 說明 |
| :--- | :--- |
| **前端（Cloudflare Pages）** | `https://doc-checker-7el.pages.dev`（原始碼位於 `web/`，模組化 Vanilla JS + Tailwind CSS；所有 API 請求透過 `web/js/auth-client.js` 自動攜帶 `Cf-Access-Jwt-Assertion` JWT） |
| **後端代理與 API（Cloudflare Worker）** | `https://doc-ai-proxy.derek-lutw11.workers.dev`（原始碼位於 `worker/src/`；已啟用 Web Crypto RS256 Cloudflare Access JWT 加密驗證 `CF_ACCESS_JWT_REQUIRED = "true"`） |
| **資料庫（Cloudflare D1）** | `doc-checker-history`（遷移檔位於 `worker/migrations/0001` ～ `0014`，部署時由 CI 自動執行） |
| **GitHub 倉庫與 CI/CD** | `https://github.com/dereklutw11/doc-helper`（**Public 公開倉庫**）；推送至 `main` 自動執行 Gitleaks 密鑰掃描、npm audit、ESLint、Worker 單元測試、CodeQL、Playwright 無頭瀏覽器 CSP／錯誤巡檢（`scripts/verify-frontend-csp.mjs`）、D1 遷移與 Cloudflare 部署（Pages 先行、Worker 後上） |
| **身份驗證（Cloudflare Zero Trust）** | 整合 `CECI-M365` SSO 與 `Google` OAuth，登入有效期間 **24 小時**；允許名單由網頁「權限」分頁透過 Cloudflare API 自動同步至 Zero Trust Access Policy；Worker 後端親自驗簽 RS256 JWKS，杜絕偽造 `X-User-Email` |
| **AI 模型策略** | 免費金鑰池優先、遇 429/503 自動切付費保底＋跨區節點備援；支援 `gemini-3.5-flash-lite`（預設）與 `gemini-helium`（高精度） |

---

## 2. 六大分頁功能現況（導覽列順序：`工作 ｜ 公文 ｜ 審查 ｜ 紀錄 ｜ 計畫 ｜ 權限`）

1. **`工作`（營運管理組工作控管，有權限者預設首頁，已常態開放）**
   - **存取權限**：管理員、全體營運管理組同仁（`is_in_unit = 1`），以及在「權限」分頁個別勾選 `can_access_work = 1` 之其他組別同仁（不計入本組人數）。
   - **核心流程**：登錄／指派工作、代理人機制（可代更新進度、代提交審查、同步收通知）、多層級結案簽核（承辦 → 計畫工程師 → 計畫經理 → 副理）、預計完成日修改須上一層主管核准、主管維護子系統清單（機電／交控／防災／交管／行政）。
   - **內網公文一鍵建單**：透過「內網公文書籤」（`#sync_doc=`）於 `ona.ceci.com.tw` 擷取「來文單（`InDocument`）」與「洽公／會議／電話紀要（`Meeting`）」，自動預判計畫／專業／子系統、民國轉西元期限、記錄來源單號與原文連結防重複（`409`），留空承辦人時先私訊計畫工程師、逾設定工作天（預設 1 天）自動升級通知上一層主管。
   - **介面與追蹤**：計畫名稱統一縮寫（`編號 + 開頭英文(若有) + 前 2 個中文字`）並於懸停顯示全名、單一欄位整合型可點選＋即時打字搜尋下拉選單、歷次欄位變更差異時間軸、個人前次常用欄位自動記憶（`localStorage`）、全欄位排序、專業連動顯示子系統篩選、紅橘燈逾期提醒＋頂部警示橫幅、主管統計分析儀表板。
   - **Teams 1 對 1 流程機器人私訊**：支援三階段自由設定預警天數（預設 `7 / 3 / 1` 天分別通知承辦＋代理／計畫工程師／計畫經理＋副理）、**每日台灣時間 08:30** 彙整私訊（Cron `30 0 * * *`，配合輪班）與即時事件私訊；亦相容舊版群組頻道 Webhook 模式。
2. **`公文`（整合原「函稿」與「簽辦」）**
   - 支援自動判斷或手動切換函稿／簽辦類型、手動編輯修正結果後匯出 Word/PDF、AI 對話連續修訂、附件漏傳偵測；全站上傳區支援 ODF（`.odt` / `.ods` / `.odp`）及內嵌圖片 AI OCR（上限 12 張）。
3. **`審查`（公共工程技術文件審查）**
   - 針對施工計畫書、品質計畫書、送審型錄等（支援 50MB PDF，文字型前端 `pdf.js` 擷取頁碼、大檔／掃描型採 8MB 分塊續傳至 Gemini Files API；亦支援 ODF 與內嵌圖片 AI OCR）。
   - 內建共享 D1 **標案招標規範庫**（獨立管理施工標案名稱／編號）：可搜尋標案下拉（預設最新 10 件）＋跨標案加選標籤列、拖曳上傳、顯示版次／文件標記／上傳時間／**上傳者中文姓名**、歷次版本歷史紀錄表（`tender_spec_revisions`）、上傳前 SHA-256 重複偵測＋版次日期舊版防呆警示（`409`，使用者可強制確認上傳）。
   - 產出可編輯之《計畫審查意見表》並支援匯出 Word / PDF。
4. **`紀錄`（會議紀錄與語音辨識）**
   - 支援貼上文字／檔案與長錄音分段轉錄、時間軸播放對照、逐字稿與會議紀錄切換、一鍵產出發文稿，並整合個人雲端歷史紀錄檢視與搜尋。
5. **`計畫`（控管計畫履約成本與利潤儀表板）**
   - **權限隔離**：管理員可見全部控管計畫、全組加總、年度目標（萬元）與去年同期比較、更新計畫數據；計畫主辦僅見自己被指派之計畫。
   - **BR208 公式**：依 BR208 與最新備忘錄實作三關比對（實際進度 / 請款+容許差 / 成本指定，進度達門檻解除盈餘認列上限），並整合 Chrome 書籤一鍵同步公司 MIS 數據（統一走 `#sync_proj=` 安全橋接導回公文小老師攜帶 JWT 寫入）。
   - **What-if 試算**：即時試算不改資料庫，含 03/08 月報進度與應付委外調整，並支援暫時套用至全組總覽檢視影響。
6. **`權限`（管理員專用）**
   - Chrome 書籤一鍵同步公司通訊錄（統一走 `#sync_dir=` 安全橋接導回公文小老師攜帶 JWT 寫入）、自動同步 Cloudflare Zero Trust 大門名單、設定組內主管職階／負責計畫／負責專業，以及個別授權其他組別同仁使用「工作」分頁。

---

## 3. 跨電腦開發規範與資安紅線

- **零本機依賴部署**：修改程式碼後 `git commit` 並 `git push origin main`，GitHub Actions 會自動跑完所有安全檢查、測試、Playwright CSP 巡檢、D1 遷移與 Cloudflare 上線。
- **嚴禁推送敏感資料（Public Repo 紅線）**：
  - 絕對不可將 `.env`、`MIS/`、`formet/`、`allowed-emails.txt` 或任何真實同仁個資、專案金額、API Key / Token 寫進程式碼或提交至 GitHub（已列入 `.gitignore` 並由 Gitleaks 把關）。
  - 私人參考檔與 `.env` 統一備份於管理員私人 Google Drive：`我的雲端硬碟 > AI > Antigravity > doc-checker-private`（跨電腦可透過 Google Drive 外掛存取）。
- **程式碼品質注意**：
  - JS 檔中不可使用全形空白（`\u3000`），否則會觸發 ESLint `no-irregular-whitespace` 失敗。
  - 所有 Worker API 需維持來源 Origin 白名單與 RS256 Cloudflare Access JWT 驗證防護。
  - 本機已透過 Homebrew 安裝 Node.js / npm，推送前可先跑 `npm run lint && npm test`。

---

## 4. 已記錄保留之待辦優化清單（Backlog，待使用者通知時再執行）

1. **函稿 PDF 匯出排版**：縮小表頭過大的預留空間，修正最下方文字被裁切的問題。
2. **匯出檔案頁碼**：Word / PDF 匯出結果加上頁碼。
3. **圖片預覽與 OCR 精進**：點選已上傳圖片可放大檢視；檢討圖片壓縮對 OCR 辨識率的影響，加強常見公文錯字校對（如「陳請核心」→「陳請核示」）。
4. **公文以舊檔變更生稿**：支援貼上先前核定表單圖片並於文字區說明異動項目，自動帶入原核定文號與基本資訊產出新版簽辦／函稿。
5. **語音辨識精進**：評估升級更合適的語音辨識模型與進一步消除長錄音時間軸偏移。
6. **UI/UX 視覺與動線健檢**：搭配全域 `ui-ux-pro-max` Skill 與 Chrome DevTools MCP 針對各分頁進行優化。
7. **多部門協辦拆帳（未來擴充）**：目前先記錄概念，待未來協辦案件增加時再評估納入。
