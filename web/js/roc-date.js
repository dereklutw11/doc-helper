/**
 * 前端共用民國日期工具、自訂民國月曆挑選器與全站計畫縮寫規範
 * - 底層儲存與計算一律使用 ISO (YYYY-MM-DD)，畫面與輸入全面採民國格式 (YYY/MM/DD)
 */

function pad2(n) {
  return String(n).padStart(2, '0');
}

function getTaiwanParts(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return null;
  const tw = new Date(d.getTime() + 8 * 3600 * 1000);
  return {
    year: tw.getUTCFullYear(),
    rocYear: tw.getUTCFullYear() - 1911,
    month: tw.getUTCMonth() + 1,
    day: tw.getUTCDate(),
    hours: tw.getUTCHours(),
    minutes: tw.getUTCMinutes(),
    seconds: tw.getUTCSeconds()
  };
}

export function todayIsoTw() {
  const p = getTaiwanParts(new Date());
  return p ? `${p.year}-${pad2(p.month)}-${pad2(p.day)}` : '';
}

export function formatRocDate(isoOrDate) {
  if (!isoOrDate) return '';
  if (typeof isoOrDate === 'string') {
    const trimmed = isoOrDate.trim();
    if (!trimmed) return '';
    const dateOnly = trimmed.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
    if (dateOnly) {
      const y = Number(dateOnly[1]);
      if (y < 1912) return trimmed;
      return `${y - 1911}/${pad2(Number(dateOnly[2]))}/${pad2(Number(dateOnly[3]))}`;
    }
    const ymOnly = trimmed.match(/^(\d{4})-(\d{1,2})$/);
    if (ymOnly) {
      const y = Number(ymOnly[1]);
      return `${y - 1911}/${pad2(Number(ymOnly[2]))}`;
    }
  }
  const p = getTaiwanParts(isoOrDate);
  if (!p) return '';
  return `${p.rocYear}/${pad2(p.month)}/${pad2(p.day)}`;
}

export function formatRocDateTime(isoOrDate, { includeSeconds = false } = {}) {
  if (!isoOrDate) return '';
  const p = getTaiwanParts(isoOrDate);
  if (!p) return '';
  const base = `${p.rocYear}/${pad2(p.month)}/${pad2(p.day)} ${pad2(p.hours)}:${pad2(p.minutes)}`;
  return includeSeconds ? `${base}:${pad2(p.seconds)}` : base;
}

export function formatRocYm(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const west = s.match(/^(\d{4})[-/](\d{1,2})$/);
  if (west) return `${Number(west[1]) - 1911}/${pad2(Number(west[2]))}`;
  const roc = s.match(/^(\d{2,3})[-/](\d{1,2})$/);
  if (roc) return `${Number(roc[1])}/${pad2(Number(roc[2]))}`;
  return s;
}

function isValidCalendarDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (year < 1912 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

/**
 * 解析使用者輸入之民國／西元日期（支援 115/12/24、115-12-24、115.12.24、1151224、2026-12-24）
 * 回傳標準 ISO YYYY-MM-DD；無效日期回傳 ''
 */
export function parseRocDateInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';

  // 緊湊 7 碼民國 (例 1151224) 或 6 碼 (例 990105)
  const compactRoc = s.match(/^(\d{2,3})(\d{2})(\d{2})$/);
  if (compactRoc) {
    const year = Number(compactRoc[1]) + 1911;
    const month = Number(compactRoc[2]);
    const day = Number(compactRoc[3]);
    return isValidCalendarDate(year, month, day) ? `${year}-${pad2(month)}-${pad2(day)}` : '';
  }

  // 緊湊 8 碼西元 (例 20261224)
  const compactWest = s.match(/^(19|20|21)(\d{2})(\d{2})(\d{2})$/);
  if (compactWest) {
    const year = Number(`${compactWest[1]}${compactWest[2]}`);
    const month = Number(compactWest[3]);
    const day = Number(compactWest[4]);
    return isValidCalendarDate(year, month, day) ? `${year}-${pad2(month)}-${pad2(day)}` : '';
  }

  // 分隔符號民國或西元 (例 115/12/24、115年12月24日、2026-12-24)
  const sep = s.match(/^(\d{2,4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?$/);
  if (sep) {
    const rawY = Number(sep[1]);
    const year = rawY >= 1912 ? rawY : rawY + 1911;
    const month = Number(sep[2]);
    const day = Number(sep[3]);
    return isValidCalendarDate(year, month, day) ? `${year}-${pad2(month)}-${pad2(day)}` : '';
  }

  return '';
}

/**
 * 全站統一計畫縮寫規則：
 * - 14124 → 「14124 蘇花」
 * - 13120 → 「13120 南迴」
 * - 其他 → 「編號 + 開頭英數(若有) + 前 2 個中文字」
 * - 空值 → 「組務／跨案」
 */
export function formatProjectShortName(projNoOrRaw, projName = '') {
  let no = '';
  let name = String(projName || '').trim();
  const rawStr = String(projNoOrRaw || '').trim();
  if (!rawStr) return '組務／跨案';

  if (name) {
    no = rawStr.toUpperCase();
  } else {
    const split = rawStr.match(/^([A-Za-z0-9_-]+)\s+(.+)$/);
    if (split) {
      no = split[1].toUpperCase();
      name = split[2].trim();
    } else if (/組務|跨案|其他/.test(rawStr)) {
      return '組務／跨案';
    } else {
      return rawStr;
    }
  }

  if (no === '14124') return '14124 蘇花';
  if (no === '13120') return '13120 南迴';

  const cleaned = name
    .replace(/^[「『《【\s]+/, '')
    .replace(/^\d{2,3}\s*年[「『《【\s]*/, '')
    .replace(/[」』》】]/g, '');
  const m = cleaned.match(/^([A-Za-z0-9]*[\u4e00-\u9fff]{1,2})/);
  if (m) return `${no} ${m[1]}`;
  return cleaned ? `${no} ${cleaned.slice(0, 4)}` : no;
}

export function sortProjectsCanonical(list) {
  const priority = item => {
    const raw = typeof item === 'string' ? item : item?.projNo || item?.value || '';
    const m = String(raw).trim().toUpperCase().match(/^([A-Z0-9_-]+)/);
    const no = m ? m[1] : '';
    if (no === '14124') return 0;
    if (no === '13120') return 1;
    if (!no || /組務|跨案|其他/.test(String(raw))) return 999;
    return 10;
  };
  return [...(list || [])].sort((a, b) => {
    const pa = priority(a);
    const pb = priority(b);
    if (pa !== pb) return pa - pb;
    const sa = typeof a === 'string' ? a : a?.projNo || a?.value || '';
    const sb = typeof b === 'string' ? b : b?.projNo || b?.value || '';
    return String(sa).localeCompare(String(sb), 'zh-Hant', { numeric: true });
  });
}

// ---------- 共用自訂民國月曆挑選器 Popover ----------

let activePopover = null;
let activeInputEl = null;
let activeOnChange = null;
let viewYear = 2026;
let viewMonth = 12;
let globalListenersAttached = false;

const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];

function closeRocPopover() {
  if (activePopover) {
    activePopover.classList.add('hidden');
  }
  activeInputEl = null;
  activeOnChange = null;
}

function ensureRocPopover() {
  if (activePopover) return activePopover;
  const pop = document.createElement('div');
  pop.id = 'roc-datepicker-popover';
  pop.className = 'roc-datepicker-popover hidden';
  pop.setAttribute('role', 'dialog');
  pop.setAttribute('aria-label', '民國日期選擇器');
  document.body.appendChild(pop);
  activePopover = pop;

  if (!globalListenersAttached) {
    globalListenersAttached = true;
    document.addEventListener('mousedown', e => {
      if (!activePopover || activePopover.classList.contains('hidden')) return;
      if (activePopover.contains(e.target)) return;
      if (activeInputEl && (e.target === activeInputEl || e.target.closest?.(`[data-roc-trigger-for="${activeInputEl.id}"]`))) return;
      closeRocPopover();
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && activePopover && !activePopover.classList.contains('hidden')) {
        closeRocPopover();
      }
    });
    window.addEventListener('resize', () => {
      if (activePopover && !activePopover.classList.contains('hidden')) {
        closeRocPopover();
      }
    });
  }
  return pop;
}

function positionPopover(pop, anchorEl) {
  const rect = anchorEl.getBoundingClientRect();
  const popW = 280;
  const popH = 310;
  let left = rect.left;
  if (left + popW > window.innerWidth - 12) {
    left = Math.max(12, window.innerWidth - popW - 12);
  }
  let top = rect.bottom + 6;
  if (top + popH > window.innerHeight - 12) {
    top = Math.max(12, rect.top - popH - 6);
  }
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}

function renderPopoverCalendar() {
  const pop = ensureRocPopover();
  const rocY = viewYear - 1911;
  const firstDow = new Date(Date.UTC(viewYear, viewMonth - 1, 1)).getUTCDay();
  const daysInMonth = new Date(Date.UTC(viewYear, viewMonth, 0)).getUTCDate();
  const todayIso = todayIsoTw();
  const selectedIso = activeInputEl ? getRocInputIso(activeInputEl) : '';

  pop.innerHTML = '';

  const header = document.createElement('div');
  header.className = 'flex items-center justify-between gap-1 mb-2';

  const makeNavBtn = (text, title, onClick) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = text;
    b.title = title;
    b.className = 'w-7 h-7 rounded-md hover:bg-stone-100 dark:hover:bg-stone-800 text-stone-700 dark:text-stone-200 text-xs font-bold flex items-center justify-center transition';
    b.addEventListener('click', onClick);
    return b;
  };

  const titleEl = document.createElement('div');
  titleEl.className = 'text-sm font-bold text-stone-900 dark:text-stone-100 font-mono select-none';
  titleEl.textContent = `民國 ${rocY} 年 ${viewMonth} 月`;

  const leftNav = document.createElement('div');
  leftNav.className = 'flex items-center gap-0.5';
  leftNav.append(
    makeNavBtn('«', '上一年', () => {
      viewYear -= 1;
      renderPopoverCalendar();
    }),
    makeNavBtn('‹', '上個月', () => {
      viewMonth -= 1;
      if (viewMonth < 1) {
        viewMonth = 12;
        viewYear -= 1;
      }
      renderPopoverCalendar();
    })
  );

  const rightNav = document.createElement('div');
  rightNav.className = 'flex items-center gap-0.5';
  rightNav.append(
    makeNavBtn('›', '下個月', () => {
      viewMonth += 1;
      if (viewMonth > 12) {
        viewMonth = 1;
        viewYear += 1;
      }
      renderPopoverCalendar();
    }),
    makeNavBtn('»', '下一年', () => {
      viewYear += 1;
      renderPopoverCalendar();
    })
  );

  header.append(leftNav, titleEl, rightNav);
  pop.appendChild(header);

  const wkRow = document.createElement('div');
  wkRow.className = 'grid grid-cols-7 gap-0.5 mb-1 text-center text-xs font-medium text-stone-500 dark:text-stone-400';
  WEEKDAYS.forEach(w => {
    const cell = document.createElement('div');
    cell.className = 'py-1';
    cell.textContent = w;
    wkRow.appendChild(cell);
  });
  pop.appendChild(wkRow);

  const grid = document.createElement('div');
  grid.className = 'grid grid-cols-7 gap-0.5 text-center';
  for (let i = 0; i < firstDow; i++) {
    grid.appendChild(document.createElement('div'));
  }
  for (let d = 1; d <= daysInMonth; d++) {
    const iso = `${viewYear}-${pad2(viewMonth)}-${pad2(d)}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = String(d);
    const isSelected = iso === selectedIso;
    const isToday = iso === todayIso;
    btn.className = isSelected
      ? 'h-8 rounded-md bg-brand-600 text-white font-bold text-xs font-mono'
      : isToday
        ? 'h-8 rounded-md ring-1 ring-brand-500 text-brand-700 dark:text-brand-300 font-bold text-xs font-mono hover:bg-brand-50 dark:hover:bg-brand-900/40'
        : 'h-8 rounded-md text-stone-800 dark:text-stone-100 text-xs font-mono hover:bg-stone-100 dark:hover:bg-stone-800';
    btn.addEventListener('click', () => {
      if (activeInputEl) {
        const el = activeInputEl;
        const cb = activeOnChange;
        setRocInputIso(el, iso);
        el.dispatchEvent(new Event('change', { bubbles: true }));
        if (cb) cb(iso);
      }
      closeRocPopover();
    });
    grid.appendChild(btn);
  }
  pop.appendChild(grid);

  const footer = document.createElement('div');
  footer.className = 'flex items-center justify-between gap-2 mt-2 pt-2 border-t border-stone-200 dark:border-stone-700';

  const todayBtn = document.createElement('button');
  todayBtn.type = 'button';
  todayBtn.textContent = '今天';
  todayBtn.className = 'px-2.5 py-1 rounded-md text-xs font-semibold text-brand-700 dark:text-brand-300 hover:bg-brand-50 dark:hover:bg-brand-900/40 transition';
  todayBtn.addEventListener('click', () => {
    if (activeInputEl) {
      const el = activeInputEl;
      const cb = activeOnChange;
      setRocInputIso(el, todayIso);
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (cb) cb(todayIso);
    }
    closeRocPopover();
  });

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.textContent = '清除';
  clearBtn.className = 'px-2.5 py-1 rounded-md text-xs font-medium text-stone-600 dark:text-stone-300 hover:bg-stone-100 dark:hover:bg-stone-800 transition';
  clearBtn.addEventListener('click', () => {
    if (activeInputEl) {
      const el = activeInputEl;
      const cb = activeOnChange;
      setRocInputIso(el, '');
      el.dispatchEvent(new Event('change', { bubbles: true }));
      if (cb) cb('');
    }
    closeRocPopover();
  });

  footer.append(todayBtn, clearBtn);
  pop.appendChild(footer);
}

export function setRocInputIso(inputEl, iso) {
  if (!inputEl) return;
  const cleanIso = String(iso || '').trim();
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(cleanIso) ? cleanIso : parseRocDateInput(cleanIso);
  inputEl.dataset.iso = parsed;
  inputEl.value = parsed ? formatRocDate(parsed) : '';
  inputEl.classList.remove('border-rose-500');
}

export function getRocInputIso(inputEl) {
  if (!inputEl) return '';
  const typed = String(inputEl.value || '').trim();
  if (!typed) {
    inputEl.dataset.iso = '';
    return '';
  }
  const parsed = parseRocDateInput(typed);
  if (parsed) {
    inputEl.dataset.iso = parsed;
    return parsed;
  }
  return inputEl.dataset.iso || '';
}

export function initRocDatePicker(inputEl, { onChange } = {}) {
  if (!inputEl || inputEl.dataset.rocEnhanced === 'true') {
    return inputEl;
  }
  inputEl.dataset.rocEnhanced = 'true';
  inputEl.setAttribute('autocomplete', 'off');
  inputEl.setAttribute('inputmode', 'numeric');
  if (!inputEl.placeholder) {
    inputEl.placeholder = '例：115/12/24';
  }
  if (!inputEl.id) {
    inputEl.id = `roc-date-${Math.random().toString(36).slice(2, 8)}`;
  }

  // 若已有預設 ISO 值則轉換為民國顯示
  if (inputEl.dataset.iso) {
    setRocInputIso(inputEl, inputEl.dataset.iso);
  } else if (inputEl.value) {
    const parsed = parseRocDateInput(inputEl.value);
    if (parsed) setRocInputIso(inputEl, parsed);
  }

  // 包覆輸入框並加入右側日曆圖示鈕
  const wrap = document.createElement('div');
  wrap.className = 'relative flex items-center w-full';
  wrap.dataset.rocWrapFor = inputEl.id;
  inputEl.parentNode?.insertBefore(wrap, inputEl);
  inputEl.classList.add('w-full', 'pr-8');
  wrap.appendChild(inputEl);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.setAttribute('aria-label', '開啟民國月曆');
  btn.setAttribute('title', '開啟民國月曆');
  btn.dataset.rocTriggerFor = inputEl.id;
  btn.className = 'absolute right-1.5 w-6 h-6 rounded flex items-center justify-center text-stone-500 hover:text-brand-700 dark:text-stone-400 dark:hover:text-brand-300 hover:bg-stone-100 dark:hover:bg-stone-800 disabled:opacity-40 transition';
  btn.innerHTML = '<i class="ph ph-calendar-blank text-base"></i>';
  wrap.appendChild(btn);

  const openPicker = () => {
    if (inputEl.disabled || inputEl.readOnly) return;
    const pop = ensureRocPopover();
    if (activeInputEl === inputEl && !pop.classList.contains('hidden')) {
      closeRocPopover();
      return;
    }
    activeInputEl = inputEl;
    activeOnChange = onChange || null;
    const curIso = getRocInputIso(inputEl) || todayIsoTw();
    const m = curIso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (m) {
      viewYear = Number(m[1]);
      viewMonth = Number(m[2]);
    }
    renderPopoverCalendar();
    pop.classList.remove('hidden');
    positionPopover(pop, inputEl);
  };

  btn.addEventListener('click', openPicker);

  inputEl.addEventListener('blur', () => {
    const raw = String(inputEl.value || '').trim();
    if (!raw) {
      inputEl.dataset.iso = '';
      inputEl.classList.remove('border-rose-500');
      if (onChange) onChange('');
      return;
    }
    const parsed = parseRocDateInput(raw);
    if (parsed) {
      setRocInputIso(inputEl, parsed);
      inputEl.classList.remove('border-rose-500');
      if (onChange) onChange(parsed);
    } else {
      inputEl.dataset.iso = '';
      inputEl.classList.add('border-rose-500');
    }
  });

  // 同步 button disabled 狀態
  const syncDisabled = () => {
    btn.disabled = Boolean(inputEl.disabled);
  };
  syncDisabled();
  const obs = new MutationObserver(syncDisabled);
  obs.observe(inputEl, { attributes: true, attributeFilter: ['disabled'] });

  return inputEl;
}
