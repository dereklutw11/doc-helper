# DESIGN.md — 公文小老師 AI 檢核系統設計規範

> **設計美學定位**：`Claude` 的溫潤護眼閱讀紙感 × `Linear` 的俐落工作台邊界層次 × **台灣世曦（CECI）品牌綠**企業識別。
> 適用對象：企業內部工程師與行政文書同仁，長時間閱讀、校對、手動修訂公文與會議逐字稿。

---

## 1. 色彩系統（Color Tokens）

### 1.1 亮色模式（Warm Paper Light）
避免死白刺眼，底層使用微暖紙張灰白，卡片層使用純白拉出清晰層次：
- **畫布底色 (`--surface-bg`)**：`#F7F6F2`（溫潤紙灰）
- **卡片底色 (`--surface-card`)**：`#FFFFFF`
- **次級容器 (`--surface-subtle`)**：`#F2F0EA` / `#FAF9F6`
- **細緻邊框 (`--border-subtle`)**：`#E5E2DA`（1px hairline）
- **強邊框 / Hover (`--border-strong`)**：`#D4D0C5`
- **主要文字 (`--text-primary`)**：`#1C1B18`（高對比深炭黑，對比度 > 14:1）
- **次要文字 (`--text-secondary`)**：`#5C5A54`（對比度 > 6.5:1）
- **輔助／佔位文字 (`--text-muted`)**：`#8A877F`

### 1.2 暗色模式（Warm Charcoal Dark）
避免全黑造成眩光殘影，使用溫潤深炭灰搭配明確卡片邊界：
- **畫布底色 (`--surface-bg`)**：`#141413`
- **卡片底色 (`--surface-card`)**：`#1D1D1B`
- **次級容器 (`--surface-subtle`)**：`#262623`
- **細緻邊框 (`--border-subtle`)**：`#2E2E2A`
- **強邊框 / Hover (`--border-strong`)**：`#3F3F3A`
- **主要文字 (`--text-primary`)**：`#F4F3EE`（對比度 > 13:1）
- **次要文字 (`--text-secondary`)**：`#B7B4AA`（對比度 > 7:1）
- **輔助／佔位文字 (`--text-muted`)**：`#858278`

### 1.3 品牌強調色（CECI Emerald Green）
與左上角台灣世曦（CECI）企業綠地球 Logo 一脈相承：
- **Brand 50**：`#ECFDF5`
- **Brand 100**：`#D1FAE5`
- **Brand 400（暗色模式高對比主色）**：`#34D399`
- **Brand 500**：`#10B981`
- **Brand 600（亮色模式主按鈕／重點色）**：`#007A53`（CECI 沉穩深綠）
- **Brand 700（Hover / Active）**：`#006242`

### 1.4 語意狀態色（Semantic Colors）
- **通過／完成**：Emerald (`#059669` / Dark `#34D399`)
- **錯字／異常提醒**：Amber (`#D97706` / Dark `#FBBF24`)
- **國安／機敏／危險動作**：Rose (`#E11D48` / Dark `#FB7185`)
- **手動編輯中提示**：CECI Emerald 淡底框線 (`border-brand-500/60`)

---

## 2. 字體與排版（Typography）

- **字體堆疊**：`'Inter', 'Noto Sans TC', -apple-system, BlinkMacSystemFont, sans-serif`
- **數字與時間軸**：使用 `tabular-nums` / 等寬字型 (`font-mono`)，確保分數、字數統計、錄音時間軸 `[00:12:30]` 整齊對齊。
- **中文長文閱讀舒適度**：
  - 檢核本文與修正全文採 `14px` (`text-sm`)、`leading-7`（行高 `1.75`），避免字行緊貼。
  - 表格與次要說明採 `12px` (`text-xs`)，微標籤採 `11px`。

---

## 3. 佈局與元件規範（Layout & Components）

1. **雙欄工作台（Desktop `lg:grid-cols-12`）**：
   - 左側輸入工作台 `5 cols`（`sticky top-20`），右側分頁檢核結果 `7 cols`。
   - 手機版自動滿版堆疊，頂部切換列水平等寬好點擊。
2. **圓角與陰影**：
   - 卡片 `rounded-xl` (`12px`)，輸入框與按鈕 `rounded-lg` (`8px`)，微標籤 `rounded-md` (`6px`)。
   - 陰影極克制：亮色僅 `0 1px 2px rgba(28, 27, 24, 0.04)`，靠 `1px` 細邊框界定層次。
3. **主按鈕層級**：
   - 頁面核心行動（如「執行深度排查」「確認儲存」）使用 CECI 深綠實心按鈕（`bg-brand-600 hover:bg-brand-700`）。
   - 匯出與次要功能（複製、Word、PDF、手動編輯）使用白底／炭灰底細框按鈕，維持視覺安靜不搶焦點。
4. **手動編輯模式**：
   - 檢核結果「修正全文」區提供「手動編輯」按鈕；進入後切換為同寬高編輯框，顯示字數與「確認儲存 / 取消」雙鈕，確認後即寫入版本紀錄並同步連動複製、Word、PDF、產出發文稿與 AI 對話修訂。
5. **Logo 暗色保護**：
   - 左上角台灣世曦 Logo 在暗色模式下自動套用圓角白底護框，確保企業識別色不失真。
