/**
 * 前端全域常數與端點設定
 * 若部署至不同 Cloudflare Worker 網域，僅需修改此處 PROXY_BASE_URL。
 */

export const PROXY_BASE_URL = 'https://doc-ai-proxy.derek-lutw11.workers.dev';

export const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
export const PRESET_MODELS = ['gemini-3.5-flash-lite', 'gemini-helium'];

export const STORAGE_KEYS = {
  SELECTED_MODEL: 'GEMINI_SELECTED_MODEL',
  CUSTOM_MODEL_NAME: 'GEMINI_CUSTOM_MODEL_NAME',
  CUSTOM_API_KEY: 'GEMINI_CUSTOM_KEY',
  LOCAL_HISTORY: 'DOC_CHECKER_HISTORY_V1',
  AUTO_SAVE_HISTORY: 'DOC_CHECKER_AUTO_SAVE_HISTORY',
  THEME: 'DOC_CHECKER_THEME',
  FONT_SIZE: 'DOC_CHECKER_FONT_SIZE'
};

export const HISTORY_CATEGORIES = [
  '國安與視覺告警',
  '簡體與大陸用語',
  '錯別字與語境誤用',
  '法律統一用字',
  '附件漏傳',
  '體例與用語',
  '合規通過'
];

export function getActiveModelName() {
  const saved = localStorage.getItem(STORAGE_KEYS.SELECTED_MODEL);
  if (saved) {
    if (saved === 'custom') {
      const custom = localStorage.getItem(STORAGE_KEYS.CUSTOM_MODEL_NAME) || DEFAULT_MODEL;
      return custom === 'gemini-4-hydrogen' ? 'gemini-helium' : custom;
    }
    return saved === 'gemini-4-hydrogen' ? 'gemini-helium' : saved;
  }
  return DEFAULT_MODEL;
}

export function getModelDisplayName(modelName) {
  if (modelName.includes('transcribe-1')) return 'Gemini Transcribe 1';
  if (modelName.includes('3.5-transcribe')) return 'Gemini 3.5 Transcribe';
  if (modelName.includes('helium')) return 'Gemini Helium';
  if (modelName.includes('3.5-flash-lite')) return 'Gemini 3.5 Flash Lite';
  return modelName;
}
