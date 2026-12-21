/**
 * 白天 / 夜間 / 自動主題管理模組
 * - auto（預設）：依據系統 prefers-color-scheme 或當地夜間時段（18:00–06:00）自動切換
 * - light：強制白天淺色主題
 * - dark：強制夜間深色主題
 */

import { STORAGE_KEYS } from './config.js';

const THEME_ORDER = ['auto', 'light', 'dark'];

export function getThemePreference() {
  const saved = localStorage.getItem(STORAGE_KEYS.THEME);
  return THEME_ORDER.includes(saved) ? saved : 'auto';
}

export function resolveIsDark(pref = getThemePreference()) {
  if (pref === 'dark') return true;
  if (pref === 'light') return false;
  const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches;
  const hour = new Date().getHours();
  const isNightHour = hour >= 18 || hour < 6;
  return Boolean(prefersDark || isNightHour);
}

export function updateThemeButtonUI(pref = getThemePreference(), isDark = resolveIsDark(pref)) {
  const iconEl = document.getElementById('theme-toggle-icon');
  const labelEl = document.getElementById('theme-toggle-label');
  const btnEl = document.getElementById('btn-toggle-theme');
  if (!iconEl || !labelEl || !btnEl) return;

  if (pref === 'auto') {
    iconEl.className = isDark ? 'ph ph-moon-stars text-base text-indigo-400' : 'ph ph-sun-horizon text-base text-amber-500';
    labelEl.textContent = '自動';
    btnEl.title = `目前：自動主題（${isDark ? '夜間模式' : '白天模式'}），點擊切換`;
  } else if (pref === 'dark') {
    iconEl.className = 'ph-fill ph-moon text-base text-indigo-400';
    labelEl.textContent = '夜間';
    btnEl.title = '目前：夜間深色主題，點擊切換為自動';
  } else {
    iconEl.className = 'ph-fill ph-sun text-base text-amber-500';
    labelEl.textContent = '白天';
    btnEl.title = '目前：白天淺色主題，點擊切換為夜間';
  }
}

export function applyTheme(pref = getThemePreference()) {
  const isDark = resolveIsDark(pref);
  document.documentElement.classList.toggle('dark', isDark);
  updateThemeButtonUI(pref, isDark);
  return { pref, isDark };
}

export function cycleThemePreference() {
  const current = getThemePreference();
  const next = THEME_ORDER[(THEME_ORDER.indexOf(current) + 1) % THEME_ORDER.length];
  localStorage.setItem(STORAGE_KEYS.THEME, next);
  const { isDark } = applyTheme(next);

  const desc =
    next === 'auto'
      ? `自動主題（目前為${isDark ? '夜間' : '白天'}模式）`
      : next === 'dark'
        ? '夜間深色主題'
        : '白天淺色主題';
  return { pref: next, isDark, desc };
}

export function initThemeWatcher() {
  applyTheme();

  // 監聽系統深淺色變更
  const media = window.matchMedia?.('(prefers-color-scheme: dark)');
  if (media?.addEventListener) {
    media.addEventListener('change', () => {
      if (getThemePreference() === 'auto') applyTheme('auto');
    });
  }

  // 每 5 分鐘檢查日夜時段切換（18:00 / 06:00 自動平滑切換）
  setInterval(() => {
    if (getThemePreference() === 'auto') applyTheme('auto');
  }, 5 * 60 * 1000);
}

export function getFontSizePreference() {
  return localStorage.getItem(STORAGE_KEYS.FONT_SIZE) === 'large' ? 'large' : 'normal';
}

export function updateFontSizeButtonUI(pref = getFontSizePreference()) {
  const btnEl = document.getElementById('btn-toggle-font-size');
  const labelEl = document.getElementById('font-size-toggle-label');
  if (!btnEl) return;
  const isLarge = pref === 'large';
  btnEl.setAttribute('aria-pressed', isLarge ? 'true' : 'false');
  btnEl.title = isLarge ? '目前：大字模式（點擊切換回標準字級）' : '目前：標準字級（點擊切換為大字模式）';
  btnEl.className = isLarge
    ? 'px-1.5 sm:px-2.5 py-1.5 rounded-lg text-sm font-semibold whitespace-nowrap shrink-0 bg-brand-50 dark:bg-brand-900/40 text-brand-700 dark:text-brand-300 ring-1 ring-brand-500/40 transition flex items-center gap-1'
    : 'px-1.5 sm:px-2.5 py-1.5 rounded-lg text-sm font-medium whitespace-nowrap shrink-0 text-stone-700 dark:text-stone-200 hover:text-stone-900 dark:hover:text-white hover:bg-stone-100 dark:hover:bg-stone-800 transition flex items-center gap-1';
  if (labelEl) {
    labelEl.textContent = isLarge ? '大字' : '標準';
  }
}

export function applyFontSize(pref = getFontSizePreference()) {
  const isLarge = pref === 'large';
  if (isLarge) {
    document.documentElement.dataset.fontSize = 'large';
  } else {
    delete document.documentElement.dataset.fontSize;
  }
  updateFontSizeButtonUI(pref);
  return { pref, isLarge };
}

export function toggleFontSizePreference() {
  const next = getFontSizePreference() === 'large' ? 'normal' : 'large';
  localStorage.setItem(STORAGE_KEYS.FONT_SIZE, next);
  applyFontSize(next);
  return {
    pref: next,
    desc: next === 'large' ? '大字模式（文字放大約 12.5%）' : '標準字級'
  };
}

export function initFontSizePreference() {
  applyFontSize();
}
