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
  historyItems: [],
  historyStorage: 'local',    // 'd1' | 'local'
  historyFilter: {
    mode: 'all',
    category: 'all',
    keyword: ''
  }
};
