# 公文小老師 AI 檢核系統

結合 **模組化前端（Cloudflare Pages）**、**雙金鑰容錯後端代理（Cloudflare Workers）**、**跨同仁共享分類歷史紀錄（Cloudflare D1）** 與 **GitHub Actions 自動化資安把關** 的政府公文與一般內容深度檢核平台。

---

## 一、專案目錄結構

```text
doc-checker/
├── .github/
│   ├── dependabot.yml                 # 每週自動掃描 npm 與 Actions 漏洞並開修補 PR
│   └── workflows/
│       ├── ci-security.yml            # Gitleaks + npm audit + ESLint Security + CodeQL + 單元測試
│       └── deploy-cloudflare.yml      # 通過資安關卡後自動部署 Worker 與 Pages
├── web/                               # 前端（Cloudflare Pages 發布目錄）
│   ├── _headers                       # CSP / X-Frame-Options / nosniff 等安全標頭
│   ├── index.html                     # 頁面結構與分類歷史紀錄抽屜
│   ├── css/styles.css                 # 自訂樣式
│   └── js/
│       ├── config.js                  # Worker Proxy URL、模型預設值與常數
│       ├── modes.js                   # 四大模式（挑異常／函稿／簽辦／紀錄）提示詞與範例
│       ├── state.js                   # 前端狀態管理
│       ├── file-parser.js             # .docx/.pptx/.txt 解析與圖片 Canvas 1600px 壓縮
│       ├── api-client.js              # Worker 代理通訊、responseSchema 與 524 自動降級
│       ├── history.js                 # D1 共享紀錄庫 API 與 localStorage 自動降級
│       ├── ui-renderer.js             # 儀表板、歷史抽屜渲染與 XSS 轉義
│       ├── exporter.js                # 複製全文／選取文字與 Word (.doc) 匯出
│       └── main.js                    # 事件綁定與入口初始化
├── worker/                            # 後端代理（Cloudflare Workers）
│   ├── wrangler.toml                  # Worker 設定、Origin 白名單與 D1 綁定範本
│   ├── .dev.vars.example              # 本機測試環境變數範本（實際 .dev.vars 不進版控）
│   ├── migrations/
│   │   └── 0001_init_history.sql      # Cloudflare D1 歷史紀錄資料表結構
│   └── src/
│       ├── index.js                   # CORS/Origin 檢查、5MB 限制、雙金鑰容錯、跨區重試
│       ├── auth.js                    # Google 權限控管（Cloudflare Access / Google ID Token）
│       ├── history.js                 # 共享歷史紀錄 CRUD 與分類篩選 API
│       └── index.test.js              # 資安與容錯邏輯單元測試
├── eslint.config.js                   # ESLint + eslint-plugin-security 靜態安全規則
├── .gitleaks.toml                     # Gitleaks 密鑰掃描規則
├── package.json
└── PROJECT_CONTEXT.md
```

---

## 二、首次部署設定步驟

### 1. 設定 Cloudflare Worker Secret（雙軌金鑰）
於本機或 Cloudflare Dashboard（Worker `doc-ai-proxy` → Settings → Variables and Secrets）設定：
- 變數名稱：`GEMINI_API_KEY`
- 變數值：`免費層金鑰,付費層金鑰`（以半形逗號分隔，系統會優先使用第 1 組免費金鑰，僅遇 `429`/`503` 才切換第 2 組）

或使用 CLI 一次性設定：
```bash
npx wrangler secret put GEMINI_API_KEY --config worker/wrangler.toml
```

### 2. 設定 GitHub Repository Secrets（啟用自動部署）
前往 GitHub 專案 **Settings → Secrets and variables → Actions**，新增兩組 Secret：
- `CLOUDFLARE_API_TOKEN`：至 Cloudflare Dashboard 建立 API Token，勾選 **Cloudflare Workers Scripts: Edit** 與 **Cloudflare Pages: Edit** 權限。
- `CLOUDFLARE_ACCOUNT_ID`：您的 Cloudflare Account ID。

完成後，只要推送至 `main` 分支，GitHub Actions 會自動執行 **Gitleaks 密鑰掃描 → npm audit 元件漏洞檢查 → ESLint 靜態安全檢查 → Worker 單元測試**，全部通過後自動發布至：
- 前端公開網址：`https://doc-checker.pages.dev`
- 後端代理網址：`https://doc-ai-proxy.derek-lutw11.workers.dev`

---

## 三、啟用「跨同仁共享歷史紀錄庫」（Cloudflare D1）

目前系統未綁定 D1 時，前端會自動優雅降級為**瀏覽器本機暫存模式**；要升級為**跨同仁共享分類紀錄庫**只需 3 個步驟：

1. 建立 D1 資料庫：
   ```bash
   npx wrangler d1 create doc-checker-history
   ```
2. 將回傳的 `database_id` 貼入 `worker/wrangler.toml` 底部並取消 `[[d1_databases]]` 註解。
3. 執行資料表遷移並推送至 `main`：
   ```bash
   npx wrangler d1 migrations apply doc-checker-history --remote --config worker/wrangler.toml
   ```

---

## 四、啟用「Google 權限控管（必須允許才能檢視）」

後端 `worker/src/auth.js` 已預留完整驗證介面，未來要開啟 Google 帳號白名單控管時，有兩種方式（最推薦方式一，連前端網頁本身都能一併保護）：

### 方式一：Cloudflare Zero Trust Access + Google 登入（推薦，免改前端程式碼）
1. 登入 **Cloudflare Zero Trust Dashboard → Settings → Authentication**，新增 **Google** 作為登入提供者（Login method）。
2. 前往 **Access → Applications → Add an application → Self-hosted**，保護 `doc-checker.pages.dev`（與選填保護 `doc-ai-proxy.*.workers.dev`）。
3. 在 **Policy** 中設定 **Action: Allow**，並於 **Include → Emails / Email domain** 加入允許檢視的同仁 Google Email 或機關網域（如 `@agency.gov.tw`）。
4. 同步於 `worker/wrangler.toml` 將 `AUTH_REQUIRED = "true"`，並透過 `npx wrangler secret put ALLOWED_EMAILS --config worker/wrangler.toml` 設定允許名單，即可達成「**未經允許的 Google 帳號完全無法檢視網頁與 API**」。

### 方式二：Google Identity Services (ID Token)
- 於 Worker 設定 `AUTH_REQUIRED = "true"`、`GOOGLE_CLIENT_ID` 與 `ALLOWED_EMAILS`，前端登入後於請求標頭帶入 `Authorization: Bearer <google_id_token>`，Worker 會自動向 Google 驗證身分與白名單。

---

## 五、本機開發與測試指令

```bash
npm install
npm run lint         # 執行 ESLint 語法與安全性規則檢查
npm test             # 執行 Worker 資安 (403/405/413) 與雙金鑰容錯單元測試
npm run dev:web      # 啟動前端本機預覽 (http://localhost:3000)
npm run dev:worker   # 啟動 Worker 本機開發伺服器（需先建立 worker/.dev.vars）
```
