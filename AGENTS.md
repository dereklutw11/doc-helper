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
- **公開 Repo 資安紅線**：嚴禁將 `.env`、`MIS/`、`formet/`、`allowed-emails.txt`、同仁個資、計畫契約金額、API Key 或 Token 提交至 Git；未經明確指示也不要提交本機產生的 `package-lock.json`。
