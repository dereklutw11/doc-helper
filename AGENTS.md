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
- **自動化瀏覽器 E2E 測試**：修改前端互動、上傳、表格或格式功能後，推送前必須在本機執行 `PLAYWRIGHT_DIR=/tmp/pw-runner npm run test:e2e`（驗證 `.xlsx`／多檔上傳、角色切換、規範預設全選與折疊、公司表單分欄編輯與差異對照表、紀錄雙格式及 CSP／Console 無錯誤）；若失敗不得硬推。
- **公開 Repo 資安紅線**：嚴禁將 `.env`、`MIS/`、`formet/`、`allowed-emails.txt`、同仁個資、計畫契約金額、API Key 或 Token 提交至 Git；未經明確指示也不要提交本機產生的 `package-lock.json`。

## 3. 討論期先列待辦，確認後再批次更新布版

- 使用者回報新想法、UI 微調或問題時，若未明確指示「直接更新／現在動工」，**先彙整至待辦清單與使用者確認，不要每討論一項就立刻修改並 `git push` 布版**。待全部事項確認完畢，再一次打包實作、跑完自動化測試並統一布版。
