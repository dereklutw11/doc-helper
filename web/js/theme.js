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
    iconEl.className = isDark ? 'ph ph-moon-stars text-sm text-indigo-400' : 'ph ph-sun-horizon text-sm text-amber-500';
    labelEl.textContent = '自動';
    btnEl.title = `目前：自動主題（${isDark ? '夜間模式' : '白天模式'}），點擊切換`;
  } else if (pref === 'dark') {
    iconEl.className = 'ph-fill ph-moon text-sm text-indigo-400';
    labelEl.textContent = '夜間';
    btnEl.title = '目前：夜間深色主題，點擊切換為自動';
  } else {
    iconEl.className = 'ph-fill ph-sun text-sm text-amber-500';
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
