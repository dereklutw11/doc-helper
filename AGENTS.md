# 專案開發與交付規範 (doc-checker)

## 1. 推送後必查 GitHub Actions 全綠燈才結案

每次執行 `git push`（特別是推送至 `main`）後，**不得僅憑本機測試通過就回報完成**。必須主動使用 `gh` CLI 追蹤該次 commit SHA 所觸發的全部 GitHub Actions 工作流程，直到全部為 `status: completed` 且 `conclusion: success` 才可結案：

- `CI Security & Static Analysis`（包含 Gitleaks、Lint / Audit / Tests、CodeQL、Playwright CSP Smoke Check）
- `Deploy to Cloudflare (Workers & Pages)`
- `pages-build-deployment`

### 標準檢查指令

```bash
# 查看最新幾筆 Actions 狀態（可先比對 headSha）
gh run list -R dereklutw11/doc-helper -L 6 --json databaseId,workflowName,status,conclusion,headSha

# 檢視單一 workflow 內各個 job 結果
gh run view <run-id> -R dereklutw11/doc-helper

# 若有任一 job 失敗，立即讀取失敗 log、查修並重新推送驗證
gh run view <run-id> -R dereklutw11/doc-helper --log-failed
```

若工作流程仍在執行中，須等待並再次查詢直到全部完成（避免讓使用者收到失敗信件後才截圖回報）。

> 註：macOS 環境中若 `gh` 不在預設 PATH，請使用 `/opt/homebrew/bin/gh`。

## 2. 推送前基本品質與安全檢查

- **品質檢查**：提交前必須通過 `npm run lint`（0 errors、0 warnings；`.js` 檔禁止出現全形空白 `\u3000`）與 `npm test`（全數通過）。
- **自動化瀏覽器 E2E 與多解析度截圖視覺自檢**：修改前端互動、排版、上傳、表格或格式功能後，推送前必須在本機執行 `PLAYWRIGHT_DIR=/tmp/pw-runner npm run test:e2e`（驗證 `.xlsx`／多檔上傳、角色切換、規範預設全選與折疊、公司表單分欄編輯與差異對照表、紀錄雙格式、零原生 `date`/`month` 輸入框、開啟抽屜對齊內容區右側、以及 CSP／Console 無錯誤），並於指定 `CAPTURE_SCREENSHOT_DIR` 產出 **`1440px`、`3440px`、`390px`** 實拍截圖且**逐張以 `read_file` 親眼檢查排版、對齊、對比度與溢出**後才可推送；若失敗或有視覺瑕疵不得硬推。
- **公開 Repo 資安紅線**：嚴禁將 `.env`、`MIS/`、`formet/`、`allowed-emails.txt`、同仁個資、計畫契約金額、API Key 或 Token 提交至 Git；未經明確指示也不要提交本機產生的 `package-lock.json`。

## 3. 討論期先列待辦，確認後再批次更新布版

- 使用者回報新想法、UI 微調或問題時，若未明確指示「直接更新／現在動工」，**先彙整至待辦清單與使用者確認，不要每討論一項就立刻修改並 `git push` 布版**。待全部事項確認完畢，再一次打包實作、跑完自動化測試並統一布版。

## 4. 跨電腦接續快捷指令（Windows / Mac 通用）

- **回覆語言**：一律使用簡潔的**繁體中文**。
- **私人參考檔雲端位置**：若任務需要讀取 `MIS/`、`formet/` 或 `.env`，透過 Google Drive 外掛存取使用者雲端硬碟中的 `AI > Antigravity > doc-checker-private`。

### 當使用者說「接續前次工作」時
請自動依序執行以下動作，不需再向使用者確認：
1. 執行 `git pull origin main` 同步遠端最新程式碼。
2. 完整閱讀專案根目錄的 `PROJECT_CONTEXT.md`。
3. 以繁體中文簡要回報：目前同步到的最新 commit、系統現況重點與未完成待辦（若有），並詢問本次要從哪一項開始。

### 當使用者說「今天工作結束」時
請自動依序執行以下動作，確保不同電腦間可無縫接續：
1. 盤點本次對話中完成的新功能、修改項目、資料庫遷移、設定變更與新紀錄的保留待辦，更新至 `PROJECT_CONTEXT.md`（**嚴禁寫入任何 API Key、Token、真實同仁個資或專案金額**）。
2. 檢查 `git status`，確認未誤加任何敏感或忽略檔案（`.env`、`MIS/`、`formet/`、`allowed-emails.txt`、`package-lock.json`）。
3. 將本次尚待提交的變更連同更新後的 `PROJECT_CONTEXT.md` 一併 `git add`、`git commit` 並 `git push origin main`。
4. 依第 1 節規範追蹤該次 commit 觸發的全部 GitHub Actions 至全綠燈完成後，回報使用者「已同步完成，換到另一台電腦說『接續前次工作』即可接手」。
