/**
 * 前端應用程式集中狀態管理（各模式工作台獨立保存，切換不互蓋）
 */

export function createEmptyModeWorkspace() {
  return {
    lastAuditResult: null,
    revisionHistory: [],
    refinementMessages: [],
    isManuallyEdited: false,
    textInput: '',
    fromMinutesLink: false,
    uploadedItems: [],
    basisDocuments: [],
    uploadedAttachments: [],
    referenceLinks: ''
  };
}

export const appState = {
  currentMode: 'official',     // 'official' (公文) | 'review' (審查) | 'minutes' (紀錄)
  officialSubType: 'letter',   // 'letter' | 'memo' | 'memorandum' | 'meeting_notice'
  minutesFormat: 'formal',     // 'formal' (正式會議紀錄) | 'company_memo' (公司洽公／會議／電話紀要)
  exportIncludeInternalNote: false, // 匯出 Word/PDF 時是否附印內部「簽稿說明」
  reviewDocType: 'auto',       // 'auto' | 'construction' | 'quality' | 'catalog' | 'safety' | 'general'
  activeResultTab: 'improved', // 'improved' | 'typos' | 'issues' | 'transcript'
  minutesInputMode: 'text',    // 'text' | 'audio'（紀錄模式專用雙來源切換，預設左側「貼上文字／檔案」）
  currentUserEmail: '',        // 由 Cloudflare Zero Trust /cdn-cgi/access/get-identity 取得之個人登入信箱
  uploadedImageBase64: null,
  uploadedImageMime: null,
  uploadedImageName: '',
  uploadedPdfFile: null,       // 50MB 以內 PDF 檔案（供大檔／掃描型錄直傳 Gemini Files API）
  uploadedPdfName: '',
  selectedSpecIds: [],         // 已勾選套用的雲端標案招標規範 ID 清單
  loadedDocumentText: '',
  loadedDocumentName: '',
  uploadedFileRole: 'source',  // 'source' | 'basis'
  uploadedItems: [],           // 多檔累加清單 Array<{ id, kind:'text'|'pdf_api'|'image', name, role:'source'|'basis', meta, text?, file?, base64?, mimeType?, dataUrl?, skippedImages?, skippedTinyCount? }>
  basisDocuments: [],          // Array<{ name, text, dataUrl?, skippedImages?, skippedTinyCount? }>
  uploadedAttachments: [],     // Array<{ name, text, isImage, dataUrl?, skippedImages?, skippedTinyCount? }>
  lastAuditResult: null,
  revisionHistory: [],         // Array<string> for undo across AI & manual edits
  refinementMessages: [],      // Array<{ role: 'user'|'assistant', text: string }>
  isManualEditing: false,      // Whether user is currently editing improvedText
  isManuallyEdited: false,     // Whether current improvedText includes confirmed manual edits
  modeWorkspaces: {
    official: createEmptyModeWorkspace(),
    review: createEmptyModeWorkspace(),
    minutes: createEmptyModeWorkspace()
  },
  audioFile: null,            // Uploaded audio File object (local playback + resumable upload)
  audioObjectUrl: '',         // Blob URL for instant local audio seeking
  transcriptSegments: [],     // Array<{ startSec, endSec, timestamp, speakerId, text }>
  speakerMap: {},             // Record<speakerId, displayName>
  historyItems: [],
  historyStorage: 'local',    // 'd1' | 'local'
  historyFilter: {
    mode: 'all',
    category: 'all',
    keyword: ''
  }
};
