/**
 * 前端應用程式集中狀態管理
 */

export const appState = {
  currentMode: 'anomaly',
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
