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
    fromMinutesLink: false
  };
}

export const appState = {
  currentMode: 'anomaly',
  activeResultTab: 'improved', // 'improved' | 'typos' | 'issues' | 'transcript'
  minutesInputMode: 'text',    // 'text' | 'audio'（紀錄模式專用雙來源切換，預設左側「貼上文字／檔案」）
  currentUserEmail: '',        // 由 Cloudflare Zero Trust /cdn-cgi/access/get-identity 取得之個人登入信箱
  uploadedImageBase64: null,
  uploadedImageMime: null,
  uploadedImageName: '',
  loadedDocumentText: '',
  loadedDocumentName: '',
  uploadedFileRole: 'source', // 'source' | 'basis'
  basisDocuments: [],         // Array<{ name: string, text: string }>
  uploadedAttachments: [],    // Array<{ name: string, text: string, isImage: boolean }>
  lastAuditResult: null,
  revisionHistory: [],        // Array<string> for undo across AI & manual edits
  refinementMessages: [],     // Array<{ role: 'user'|'assistant', text: string }>
  isManualEditing: false,     // Whether user is currently editing improvedText
  isManuallyEdited: false,    // Whether current improvedText includes confirmed manual edits
  modeWorkspaces: {
    anomaly: createEmptyModeWorkspace(),
    letter: createEmptyModeWorkspace(),
    memo: createEmptyModeWorkspace(),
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
