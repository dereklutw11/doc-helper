/**
 * 後端共用民國日期工具（統一以台灣時間 UTC+8 計算與顯示）
 */

export function getTaiwanDateParts(input = new Date()) {
  const date = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(date.getTime())) {
    return null;
  }
  const tw = new Date(date.getTime() + 8 * 3600 * 1000);
  const year = tw.getUTCFullYear();
  const month = tw.getUTCMonth() + 1;
  const day = tw.getUTCDate();
  const hours = tw.getUTCHours();
  const minutes = tw.getUTCMinutes();
  const seconds = tw.getUTCSeconds();
  const pad2 = n => String(n).padStart(2, '0');
  return {
    year,
    rocYear: year - 1911,
    month,
    day,
    hours,
    minutes,
    seconds,
    isoDate: `${year}-${pad2(month)}-${pad2(day)}`
  };
}

export function todayIsoTw(nowDate = new Date()) {
  const parts = getTaiwanDateParts(nowDate);
  return parts ? parts.isoDate : '';
}

export function formatRocDate(isoOrDate) {
  if (!isoOrDate) return '';
  if (typeof isoOrDate === 'string') {
    const trimmed = isoOrDate.trim();
    const dateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnly) {
      const rocY = Number(dateOnly[1]) - 1911;
      return `${rocY}/${dateOnly[2]}/${dateOnly[3]}`;
    }
    const rocSlash = trimmed.match(/^(\d{2,3})\/(\d{1,2})\/(\d{1,2})$/);
    if (rocSlash) {
      return `${Number(rocSlash[1])}/${rocSlash[2].padStart(2, '0')}/${rocSlash[3].padStart(2, '0')}`;
    }
  }
  const parts = getTaiwanDateParts(isoOrDate);
  if (!parts) return String(isoOrDate || '');
  const pad2 = n => String(n).padStart(2, '0');
  return `${parts.rocYear}/${pad2(parts.month)}/${pad2(parts.day)}`;
}

export function formatRocDateTime(isoOrDate) {
  if (!isoOrDate) return '';
  const parts = getTaiwanDateParts(isoOrDate);
  if (!parts) return String(isoOrDate || '');
  const pad2 = n => String(n).padStart(2, '0');
  return `${parts.rocYear}/${pad2(parts.month)}/${pad2(parts.day)} ${pad2(parts.hours)}:${pad2(parts.minutes)}`;
}

export function formatRocPeriodTag(year, month) {
  const rocY = Number(year) - 1911;
  const mm = String(Number(month)).padStart(2, '0');
  return `[${rocY}/${mm}]`;
}

/**
 * 統一計畫縮寫規則：14124 蘇花、13120 南迴，其餘為「編號 + 開頭英數(若有) + 前 2 個中文字」
 */
export function formatProjectShortName(projNo, projName = '') {
  const no = String(projNo || '').trim().toUpperCase();
  if (!no) return '組務／跨案';
  if (no === '14124') return '14124 蘇花';
  if (no === '13120') return '13120 南迴';
  const cleaned = String(projName || '')
    .trim()
    .replace(/^[「『《【\s]+/, '')
    .replace(/^\d{2,3}\s*年[「『《【\s]*/, '')
    .replace(/[」』》】]/g, '');
  const m = cleaned.match(/^([A-Za-z0-9]*[\u4e00-\u9fff]{1,2})/);
  if (m) return `${no} ${m[1]}`;
  return cleaned ? `${no} ${cleaned.slice(0, 4)}` : no;
}

export function compareProjectsCanonical(aNo, bNo) {
  const priority = no => {
    const u = String(no || '').trim().toUpperCase();
    if (u === '14124') return 0;
    if (u === '13120') return 1;
    if (!u || u === '組務／跨案' || u === '組務／其他') return 999;
    return 10;
  };
  const pa = priority(aNo);
  const pb = priority(bNo);
  if (pa !== pb) return pa - pb;
  return String(aNo || '').localeCompare(String(bNo || ''), 'zh-Hant', { numeric: true });
}
