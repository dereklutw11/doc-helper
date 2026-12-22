/**
 * 標案招標文件／契約規範庫 API (/api/specs)
 * - GET    /api/specs               ：列出所有標案規範（含版次、上傳者中文姓名、文件版次／日期、最近 10 個標案與全部標案清單）
 * - GET    /api/specs/:id           ：取得單筆規範完整文字內容
 * - GET    /api/specs/:id/revisions ：取得單筆規範歷次上傳版本紀錄
 * - POST   /api/specs/check         ：上傳前預檢（完全重複或疑似更舊版次比對，不寫入資料庫）
 * - POST   /api/specs               ：新增或升版標案規範（預設啟用重複／舊版防呆回傳 409，支援 force: true 強制上傳並保留歷史）
 * - DELETE /api/specs/:id           ：刪除標案規範（上傳者本人或管理員可刪）
 */

const DEFAULT_ADMIN_EMAILS = ['derek.lu@ceci.com.tw'];
const MAX_SPEC_CHARS = 500000;

const CHINESE_NUM_MAP = new Map([
  ['一', 1],
  ['二', 2],
  ['三', 3],
  ['四', 4],
  ['五', 5],
  ['六', 6],
  ['七', 7],
  ['八', 8],
  ['九', 9],
  ['十', 10]
]);

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8'
    }
  });
}

function isAdminEmail(env, email) {
  const em = (email || '').trim().toLowerCase();
  const raw = env?.ADMIN_EMAILS || '';
  const list = raw
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
  const admins = new Set(list.length > 0 ? list : DEFAULT_ADMIN_EMAILS);
  return admins.has(em);
}

function parseChineseInt(raw) {
  const s = String(raw || '').trim();
  if (/^\d+$/.test(s)) return Number(s);
  if (s === '十') return 10;
  if (s.startsWith('十') && s.length === 2) {
    return 10 + (CHINESE_NUM_MAP.get(s[1]) || 0);
  }
  if (s.endsWith('十') && s.length === 2) {
    return (CHINESE_NUM_MAP.get(s[0]) || 0) * 10;
  }
  return CHINESE_NUM_MAP.get(s) || 0;
}

function formatValidDate(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  const d = Number(day);
  if (!Number.isInteger(y) || y < 1990 || y > 2100) return '';
  if (!Number.isInteger(m) || m < 1 || m > 12) return '';
  if (!Number.isInteger(d) || d < 1 || d > 31) return '';
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function extractDatesFromText(text) {
  const s = String(text || '');
  const found = [];

  // 西元年：2025-03-15, 2025/03/15, 2025.03.15, 2025年3月15日
  const westSep = /(?:19|20)\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}日?/g;
  for (const match of s.matchAll(westSep)) {
    const parts = match[0].match(/\d+/g);
    if (parts && parts.length === 3) {
      const dt = formatValidDate(parts[0], parts[1], parts[2]);
      if (dt) found.push(dt);
    }
  }

  // 民國年：114/03/15, 114.03.15, 114-03-15, 114年3月15日
  const rocSep = /(?<!\d)(1[0-4]\d)[-/.年]\d{1,2}[-/.月]\d{1,2}日?/g;
  for (const match of s.matchAll(rocSep)) {
    const parts = match[0].match(/\d+/g);
    if (parts && parts.length === 3) {
      const dt = formatValidDate(Number(parts[0]) + 1911, parts[1], parts[2]);
      if (dt) found.push(dt);
    }
  }

  // 緊湊西元年：20250315
  const westCompact = /(?<!\d)((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)/g;
  for (const match of s.matchAll(westCompact)) {
    const dt = formatValidDate(match[1], match[2], match[3]);
    if (dt) found.push(dt);
  }

  // 緊湊民國年：1140315
  const rocCompact = /(?<!\d)(1[0-4]\d)(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)/g;
  for (const match of s.matchAll(rocCompact)) {
    const dt = formatValidDate(Number(match[1]) + 1911, match[2], match[3]);
    if (dt) found.push(dt);
  }

  return found;
}

function extractVersionFromText(text) {
  const s = String(text || '');
  if (!s) return { docVersionLabel: '', versionRank: 0 };

  // v2.1, v2, ver 2.1, version 3, rev 2, rev.2
  const decVer = s.match(/(?:^|[\s_\-([（【])(?:version|ver|rev|v)\.? ?(\d{1,3}\.\d{1,2})(?=$|[\s_\-.)\]）】])/i);
  if (decVer) {
    const val = parseFloat(decVer[1]);
    if (Number.isFinite(val) && val > 0) {
      return { docVersionLabel: `v${decVer[1]}`, versionRank: val };
    }
  }
  const numVer = s.match(/(?:^|[\s_\-([（【])(?:version|ver|rev|v)\.? ?(\d{1,3})(?=$|[\s_\-.)\]）】])/i);
  if (numVer) {
    const val = parseFloat(numVer[1]);
    if (Number.isFinite(val) && val > 0) {
      return { docVersionLabel: `v${numVer[1]}`, versionRank: val };
    }
  }

  // 第2版, 第二版, 第3次修訂
  const zhVer = s.match(/第([0-9一二三四五六七八九十]{1,3})(?:版|次修訂|次修正)/);
  if (zhVer) {
    const val = parseChineseInt(zhVer[1]);
    if (val > 0) {
      return { docVersionLabel: zhVer[0], versionRank: val };
    }
  }

  // Rev.A, Rev B
  const revAlpha = s.match(/(?:^|[\s_\-([（【])rev\.?\s*([A-Z])(?=$|[\s_\-.)\]）】])/i);
  if (revAlpha) {
    const code = revAlpha[1].toUpperCase().charCodeAt(0) - 64;
    if (code >= 1 && code <= 26) {
      return { docVersionLabel: `Rev.${revAlpha[1].toUpperCase()}`, versionRank: code };
    }
  }

  return { docVersionLabel: '', versionRank: 0 };
}

export function extractDocMeta(fileName = '', title = '', contentText = '') {
  const nameAndTitle = `${fileName} ${title}`.trim();
  const headText = String(contentText || '').slice(0, 1500);

  let ver = extractVersionFromText(fileName);
  if (!ver.versionRank) ver = extractVersionFromText(title);
  if (!ver.versionRank) ver = extractVersionFromText(headText);

  const nameDates = extractDatesFromText(nameAndTitle);
  const headDates = nameDates.length > 0 ? [] : extractDatesFromText(headText);
  const candidateDates = nameDates.length > 0 ? nameDates : headDates;
  candidateDates.sort();
  const docDate = candidateDates.length > 0 ? candidateDates[candidateDates.length - 1] : '';

  return {
    docVersionLabel: ver.docVersionLabel,
    versionRank: ver.versionRank,
    docDate
  };
}

export function normalizeSpecBaseName(str = '') {
  let s = String(str || '').trim();
  if (!s) return '';
  // 移除副檔名
  s = s.replace(/\.(pdf|docx|odt|ods|odp|txt|doc)$/i, '');
  // 移除常見版次標記
  s = s.replace(/(?:^|[\s_\-([（【])(?:version|ver|rev|v)\.? ?\d{1,3}\.\d{1,2}(?=$|[\s_\-.)\]）】])/gi, ' ');
  s = s.replace(/(?:^|[\s_\-([（【])(?:version|ver|rev|v)\.? ?\d{1,3}(?=$|[\s_\-.)\]）】])/gi, ' ');
  s = s.replace(/(?:^|[\s_\-([（【])rev\.? ?[A-Z](?=$|[\s_\-.)\]）】])/gi, ' ');
  s = s.replace(/第[0-9一二三四五六七八九十]{1,3}(?:版|次修訂|次修正)/g, ' ');
  // 移除常見日期標記
  s = s.replace(/(?:19|20)\d{2}[-/.年]\d{1,2}[-/.月]\d{1,2}日?/g, ' ');
  s = s.replace(/(?<!\d)1[0-4]\d[-/.年]\d{1,2}[-/.月]\d{1,2}日?/g, ' ');
  s = s.replace(/(?<!\d)(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?!\d)/g, ' ');
  s = s.replace(/(?<!\d)1[0-4]\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?!\d)/g, ' ');
  // 僅保留中英文與數字以利比對
  return s.replace(/[\s_\-()[\]{}（）【】.,，。、]+/g, '').toLowerCase();
}

async function sha256Hex(text) {
  const normalized = String(text || '').replace(/\s+/g, ' ').trim();
  const data = new TextEncoder().encode(normalized);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

async function loadUserNameMap(db) {
  const map = new Map();
  try {
    const { results } = await db.prepare('SELECT email, display_name FROM user_permissions').all();
    for (const r of results || []) {
      const em = String(r.email || '').trim().toLowerCase();
      const name = String(r.display_name || '').trim();
      if (em && name) map.set(em, name);
    }
  } catch {
    // 容錯：若資料表不存在或無資料則回退至 Email 前綴
  }
  return map;
}

function resolveDisplayName(nameMap, email, storedName = '') {
  const sName = String(storedName || '').trim();
  if (sName) return sName;
  const em = String(email || '').trim().toLowerCase();
  if (em && nameMap.has(em)) return nameMap.get(em);
  if (em && em !== 'anonymous') return em.split('@')[0];
  return '';
}

function computeProjectSpecFingerprint(projectSpecs = []) {
  return [...projectSpecs]
    .sort((a, b) => Number(a.id || 0) - Number(b.id || 0))
    .map(sp => {
      const id = Number(sp.id || 0);
      const ver = Math.max(1, Number(sp.version || 1));
      const hashOrTs = sp.contentHash || sp.content_hash || sp.updatedAt || sp.updated_at || '';
      return `${id}:${ver}:${hashOrTs}`;
    })
    .join('|');
}

async function loadProjectBaselines(db) {
  const map = new Map();
  try {
    const { results } = await db
      .prepare(
        `SELECT project_tag, baseline_text, covered_specs_json, spec_fingerprint,
                updated_by, updated_by_name, updated_at
         FROM tender_project_baselines`
      )
      .all();
    for (const row of results || []) {
      if (row?.project_tag) {
        map.set(row.project_tag, row);
      }
    }
  } catch {
    // 容錯：遷移前若資料表尚未建立則視為無基準檔
  }
  return map;
}

function mapSpecSummary(row, nameMap) {
  const uploadedBy = row.uploaded_by || '';
  return {
    id: row.id,
    projectTag: row.project_tag,
    title: row.title,
    fileName: row.file_name || '',
    charCount: Number(row.char_count || 0),
    version: Math.max(1, Number(row.version || 1)),
    uploadedBy,
    uploadedByName: resolveDisplayName(nameMap, uploadedBy, row.uploaded_by_name),
    contentHash: row.content_hash || '',
    docVersionLabel: row.doc_version_label || '',
    docDate: row.doc_date || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at
  };
}

async function inspectSpecConflict(db, nameMap, { projectTag, title, fileName, trimmedContent, contentHash, incomingMeta }) {
  const { results: projectSpecs } = await db
    .prepare(
      `SELECT id, project_tag, title, file_name, char_count, version, uploaded_by, uploaded_by_name,
              content_hash, doc_version_label, doc_date, created_at, updated_at
       FROM tender_specs
       WHERE project_tag = ?
       ORDER BY COALESCE(NULLIF(updated_at, ''), created_at) DESC`
    )
    .bind(projectTag)
    .all();

  const rows = projectSpecs || [];
  if (rows.length === 0) {
    return { conflictType: 'new', matchedSpec: null, warnings: [] };
  }

  // 1. 內容雜湊完全重複偵測
  let dupRow = rows.find(r => r.content_hash && r.content_hash === contentHash);
  if (!dupRow) {
    // 相容舊資料（尚未計算 content_hash）：比對同字數＋同標題／檔名時讀取內文驗證
    const legacyCandidates = rows.filter(
      r => !r.content_hash && Number(r.char_count || 0) === trimmedContent.length && (r.title === title || (fileName && r.file_name === fileName))
    );
    for (const cand of legacyCandidates) {
      const full = await db.prepare('SELECT content_text FROM tender_specs WHERE id = ?').bind(cand.id).first();
      if (full && String(full.content_text || '').replace(/\s+/g, ' ').trim() === trimmedContent.replace(/\s+/g, ' ').trim()) {
        dupRow = cand;
        break;
      }
    }
  }
  if (dupRow) {
    const matched = mapSpecSummary(dupRow, nameMap);
    return {
      conflictType: 'duplicate',
      matchedSpec: matched,
      warnings: [`偵測到內容與既有「${matched.title}」(v${matched.version}) 完全相同，不需重複上傳。`]
    };
  }

  // 2. 同份規範識別：同標題、同檔名，或去除版次／日期後之基礎名稱相同
  const normTitle = normalizeSpecBaseName(title);
  const normFile = normalizeSpecBaseName(fileName);
  const sameRow = rows.find(r => {
    if (r.title === title) return true;
    if (fileName && r.file_name && r.file_name === fileName) return true;
    const rowNormTitle = normalizeSpecBaseName(r.title);
    const rowNormFile = normalizeSpecBaseName(r.file_name);
    if (normTitle && normTitle.length >= 2 && (normTitle === rowNormTitle || (rowNormFile && normTitle === rowNormFile))) return true;
    if (normFile && normFile.length >= 2 && (normFile === rowNormFile || (rowNormTitle && normFile === rowNormTitle))) return true;
    return false;
  });

  if (!sameRow) {
    return { conflictType: 'new', matchedSpec: null, warnings: [] };
  }

  const matched = mapSpecSummary(sameRow, nameMap);
  const existingMetaFromStored = extractDocMeta(
    matched.docVersionLabel || '',
    matched.docDate || '',
    ''
  );
  const existingFallback = extractDocMeta(matched.fileName, matched.title, '');
  const existingVerRank = existingMetaFromStored.versionRank || existingFallback.versionRank;
  const existingVerLabel = matched.docVersionLabel || existingFallback.docVersionLabel;
  const existingDocDate = matched.docDate || existingFallback.docDate;

  const warnings = [];
  if (incomingMeta.versionRank > 0 && existingVerRank > 0 && incomingMeta.versionRank < existingVerRank) {
    warnings.push(
      `本次偵測版次為「${incomingMeta.docVersionLabel}」，比既有版本「${existingVerLabel}」(系統 v${matched.version}) 更舊！`
    );
  }
  if (incomingMeta.docDate && existingDocDate && incomingMeta.docDate < existingDocDate) {
    warnings.push(
      `本次偵測文件日期為「${incomingMeta.docDate}」，比既有版本日期「${existingDocDate}」(系統 v${matched.version}) 更舊！`
    );
  }

  if (warnings.length > 0) {
    return {
      conflictType: 'older_version',
      matchedSpec: matched,
      warnings
    };
  }

  return {
    conflictType: 'update',
    matchedSpec: matched,
    warnings: []
  };
}

async function ensurePreviousRevisionSaved(db, prevRow, nameMap) {
  const cntRow = await db
    .prepare('SELECT COUNT(*) AS cnt FROM tender_spec_revisions WHERE spec_id = ?')
    .bind(prevRow.id)
    .first();
  if (Number(cntRow?.cnt || 0) > 0) return;
  const prevName = resolveDisplayName(nameMap, prevRow.uploaded_by, prevRow.uploaded_by_name);
  await db
    .prepare(
      `INSERT INTO tender_spec_revisions
        (spec_id, project_tag, title, file_name, version, char_count, content_hash, doc_version_label, doc_date, uploaded_by, uploaded_by_name, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      prevRow.id,
      prevRow.project_tag,
      prevRow.title,
      prevRow.file_name || '',
      Math.max(1, Number(prevRow.version || 1)),
      Number(prevRow.char_count || 0),
      prevRow.content_hash || '',
      prevRow.doc_version_label || '',
      prevRow.doc_date || '',
      prevRow.uploaded_by || '',
      prevName,
      '升版前自動保留舊版紀錄',
      prevRow.updated_at || prevRow.created_at
    )
    .run();
}

export async function handleSpecsRequest(request, env, corsHeaders, user) {
  if (!env.DB) {
    return jsonResponse({ error: 'D1 database not configured' }, 503, corsHeaders);
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const userEmail = (user?.email || '').trim().toLowerCase();

  // GET /api/specs
  if (request.method === 'GET' && path === '/api/specs') {
    const projectTag = (url.searchParams.get('projectTag') || '').trim();
    const query = projectTag
      ? env.DB.prepare(
          `SELECT id, project_tag, title, file_name, char_count, version, uploaded_by, uploaded_by_name,
                  content_hash, doc_version_label, doc_date, created_at, updated_at
           FROM tender_specs WHERE project_tag = ?
           ORDER BY COALESCE(NULLIF(updated_at, ''), created_at) DESC LIMIT 200`
        ).bind(projectTag)
      : env.DB.prepare(
          `SELECT id, project_tag, title, file_name, char_count, version, uploaded_by, uploaded_by_name,
                  content_hash, doc_version_label, doc_date, created_at, updated_at
           FROM tender_specs
           ORDER BY COALESCE(NULLIF(updated_at, ''), created_at) DESC LIMIT 200`
        );

    const [{ results }, nameMap, baselineRows] = await Promise.all([
      query.all(),
      loadUserNameMap(env.DB),
      loadProjectBaselines(env.DB)
    ]);
    const specs = (results || []).map(r => mapSpecSummary(r, nameMap));

    const projectStats = new Map();
    const specsByProject = new Map();
    for (const sp of specs) {
      if (!sp.projectTag) continue;
      if (!specsByProject.has(sp.projectTag)) {
        specsByProject.set(sp.projectTag, []);
      }
      specsByProject.get(sp.projectTag).push(sp);
      if (!projectStats.has(sp.projectTag)) {
        projectStats.set(sp.projectTag, {
          projectTag: sp.projectTag,
          count: 1,
          lastUpdatedAt: sp.updatedAt || sp.createdAt || ''
        });
      } else {
        const entry = projectStats.get(sp.projectTag);
        entry.count += 1;
        if ((sp.updatedAt || '') > entry.lastUpdatedAt) {
          entry.lastUpdatedAt = sp.updatedAt;
        }
      }
    }

    const baselines = {};
    for (const [tag, row] of baselineRows.entries()) {
      if (projectTag && tag !== projectTag) continue;
      const projSpecs = specsByProject.get(tag) || [];
      let coveredSpecs = [];
      try {
        const parsed = JSON.parse(row.covered_specs_json || '[]');
        coveredSpecs = Array.isArray(parsed) ? parsed : [];
      } catch {
        coveredSpecs = [];
      }
      const currentFingerprint = computeProjectSpecFingerprint(projSpecs);
      const currentIdSet = new Set(projSpecs.map(sp => Number(sp.id)));
      const coveredMap = new Map(coveredSpecs.map(c => [Number(c.id), Math.max(1, Number(c.version || 1))]));
      const newOrUpdatedCount = projSpecs.filter(
        sp => !coveredMap.has(Number(sp.id)) || coveredMap.get(Number(sp.id)) !== Math.max(1, Number(sp.version || 1))
      ).length;
      const removedCount = coveredSpecs.filter(c => !currentIdSet.has(Number(c.id))).length;
      const isStale = row.spec_fingerprint !== currentFingerprint || newOrUpdatedCount > 0 || removedCount > 0;

      baselines[tag] = {
        projectTag: tag,
        baselineText: row.baseline_text || '',
        coveredSpecs,
        specFingerprint: row.spec_fingerprint || '',
        currentFingerprint,
        isStale,
        newOrUpdatedCount,
        removedCount,
        updatedBy: row.updated_by || '',
        updatedByName: resolveDisplayName(nameMap, row.updated_by, row.updated_by_name),
        updatedAt: row.updated_at || ''
      };
    }

    const allProjects = Array.from(projectStats.values()).sort((a, b) =>
      String(b.lastUpdatedAt).localeCompare(String(a.lastUpdatedAt))
    );
    const recentProjects = allProjects.slice(0, 10).map(p => p.projectTag);

    return jsonResponse({ specs, recentProjects, allProjects, baselines }, 200, corsHeaders);
  }

  // GET /api/specs/:id/revisions
  const revMatch = path.match(/^\/api\/specs\/(\d+)\/revisions$/);
  if (request.method === 'GET' && revMatch) {
    const specId = Number(revMatch[1]);
    const [{ results }, nameMap] = await Promise.all([
      env.DB.prepare(
        `SELECT id, spec_id, project_tag, title, file_name, version, char_count, content_hash,
                doc_version_label, doc_date, uploaded_by, uploaded_by_name, note, created_at
         FROM tender_spec_revisions
         WHERE spec_id = ?
         ORDER BY version DESC, id DESC`
      )
        .bind(specId)
        .all(),
      loadUserNameMap(env.DB)
    ]);

    const revisions = (results || []).map(r => ({
      id: r.id,
      specId: r.spec_id,
      projectTag: r.project_tag,
      title: r.title,
      fileName: r.file_name || '',
      version: Math.max(1, Number(r.version || 1)),
      charCount: Number(r.char_count || 0),
      docVersionLabel: r.doc_version_label || '',
      docDate: r.doc_date || '',
      uploadedBy: r.uploaded_by || '',
      uploadedByName: resolveDisplayName(nameMap, r.uploaded_by, r.uploaded_by_name),
      note: r.note || '',
      createdAt: r.created_at
    }));

    return jsonResponse({ revisions }, 200, corsHeaders);
  }

  // GET /api/specs/:id
  const idMatch = path.match(/^\/api\/specs\/(\d+)$/);
  if (request.method === 'GET' && idMatch) {
    const id = Number(idMatch[1]);
    const [row, nameMap] = await Promise.all([
      env.DB.prepare('SELECT * FROM tender_specs WHERE id = ?').bind(id).first(),
      loadUserNameMap(env.DB)
    ]);
    if (!row) {
      return jsonResponse({ error: '找不到指定的標案規範' }, 404, corsHeaders);
    }
    return jsonResponse(
      {
        spec: {
          ...mapSpecSummary(row, nameMap),
          contentText: row.content_text || ''
        }
      },
      200,
      corsHeaders
    );
  }

  // POST /api/specs/check — 上傳前預檢（不寫入資料庫）
  if (request.method === 'POST' && path === '/api/specs/check') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: '請求格式錯誤' }, 400, corsHeaders);
    }
    const projectTag = String(body.projectTag || '').trim().slice(0, 80);
    const title = String(body.title || '').trim().slice(0, 140);
    const fileName = String(body.fileName || '').trim().slice(0, 140);
    const contentText = String(body.contentText || '').trim();
    if (!projectTag || !title || !contentText) {
      return jsonResponse({ error: '請填寫標案名稱／編號、規範標題與內容' }, 400, corsHeaders);
    }
    const trimmedContent = contentText.slice(0, MAX_SPEC_CHARS);
    const [contentHash, nameMap] = await Promise.all([sha256Hex(trimmedContent), loadUserNameMap(env.DB)]);
    const incomingMeta = extractDocMeta(fileName, title, trimmedContent);
    const result = await inspectSpecConflict(env.DB, nameMap, {
      projectTag,
      title,
      fileName,
      trimmedContent,
      contentHash,
      incomingMeta
    });

    return jsonResponse(
      {
        ...result,
        incoming: {
          projectTag,
          title,
          fileName,
          charCount: trimmedContent.length,
          contentHash,
          docVersionLabel: incomingMeta.docVersionLabel,
          docDate: incomingMeta.docDate
        }
      },
      200,
      corsHeaders
    );
  }

  // POST / PUT /api/specs/baseline — 建立或更新標案階段一審查基準（全組共用）
  if ((request.method === 'POST' || request.method === 'PUT') && path === '/api/specs/baseline') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: '請求格式錯誤' }, 400, corsHeaders);
    }

    const projectTag = String(body.projectTag || '').trim().slice(0, 80);
    const baselineText = String(body.baselineText || '').trim().slice(0, 80000);
    if (!projectTag || !baselineText) {
      return jsonResponse({ error: '請填寫標案名稱與審查基準內容' }, 400, corsHeaders);
    }

    const [{ results: projRows }, nameMap] = await Promise.all([
      env.DB.prepare(
        `SELECT id, title, file_name, version, char_count, content_hash, updated_at
         FROM tender_specs WHERE project_tag = ?`
      )
        .bind(projectTag)
        .all(),
      loadUserNameMap(env.DB)
    ]);

    const currentSpecs = projRows || [];
    const coveredList = currentSpecs.map(r => ({
      id: Number(r.id),
      title: r.title || '',
      fileName: r.file_name || '',
      version: Math.max(1, Number(r.version || 1)),
      charCount: Number(r.char_count || 0)
    }));
    const specFingerprint = computeProjectSpecFingerprint(currentSpecs);
    const now = new Date().toISOString();
    const updaterName = resolveDisplayName(nameMap, userEmail, user?.name || '');

    await env.DB.prepare(
      `INSERT INTO tender_project_baselines
        (project_tag, baseline_text, covered_specs_json, spec_fingerprint, updated_by, updated_by_name, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(project_tag) DO UPDATE SET
         baseline_text = excluded.baseline_text,
         covered_specs_json = excluded.covered_specs_json,
         spec_fingerprint = excluded.spec_fingerprint,
         updated_by = excluded.updated_by,
         updated_by_name = excluded.updated_by_name,
         updated_at = excluded.updated_at`
    )
      .bind(projectTag, baselineText, JSON.stringify(coveredList), specFingerprint, userEmail, updaterName, now)
      .run();

    return jsonResponse(
      {
        baseline: {
          projectTag,
          baselineText,
          coveredSpecs: coveredList,
          specFingerprint,
          currentFingerprint: specFingerprint,
          isStale: false,
          newOrUpdatedCount: 0,
          removedCount: 0,
          updatedBy: userEmail,
          updatedByName: updaterName,
          updatedAt: now
        }
      },
      200,
      corsHeaders
    );
  }

  // POST /api/specs — 同標案防重複／舊版警示，並保留版本歷史
  if (request.method === 'POST' && path === '/api/specs') {
    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: '請求格式錯誤' }, 400, corsHeaders);
    }

    const projectTag = String(body.projectTag || '').trim().slice(0, 80);
    const title = String(body.title || '').trim().slice(0, 140);
    const fileName = String(body.fileName || '').trim().slice(0, 140);
    const contentText = String(body.contentText || '').trim();
    const force = Boolean(body.force);
    const targetSpecId = Number(body.targetSpecId || 0);

    if (!projectTag || !title || !contentText) {
      return jsonResponse({ error: '請填寫標案名稱／編號、規範標題與內容' }, 400, corsHeaders);
    }

    const trimmedContent = contentText.slice(0, MAX_SPEC_CHARS);
    const now = new Date().toISOString();
    const [contentHash, nameMap] = await Promise.all([sha256Hex(trimmedContent), loadUserNameMap(env.DB)]);
    const incomingMeta = extractDocMeta(fileName, title, trimmedContent);
    const uploaderName = resolveDisplayName(nameMap, userEmail, user?.name || '');

    const check = await inspectSpecConflict(env.DB, nameMap, {
      projectTag,
      title,
      fileName,
      trimmedContent,
      contentHash,
      incomingMeta
    });

    if (!force && (check.conflictType === 'duplicate' || check.conflictType === 'older_version')) {
      return jsonResponse(
        {
          error: check.warnings[0],
          conflictType: check.conflictType,
          warnings: check.warnings,
          matchedSpec: check.matchedSpec,
          incoming: {
            projectTag,
            title,
            fileName,
            charCount: trimmedContent.length,
            contentHash,
            docVersionLabel: incomingMeta.docVersionLabel,
            docDate: incomingMeta.docDate
          }
        },
        409,
        corsHeaders
      );
    }

    let matchedRow = null;
    const matchId = force && targetSpecId > 0 ? targetSpecId : check.matchedSpec?.id || 0;
    if (matchId > 0) {
      matchedRow = await env.DB.prepare('SELECT * FROM tender_specs WHERE id = ?').bind(matchId).first();
    }

    if (matchedRow) {
      await ensurePreviousRevisionSaved(env.DB, matchedRow, nameMap);
      const nextVer = Math.max(1, Number(matchedRow.version || 1)) + 1;
      const revNote =
        force && check.conflictType === 'older_version'
          ? '使用者強制確認上傳（疑似較舊版次）'
          : force && check.conflictType === 'duplicate'
            ? '使用者強制確認重複上傳'
            : '更新版次';

      await env.DB.prepare(
        `UPDATE tender_specs
         SET title = ?, file_name = ?, content_text = ?, char_count = ?, version = ?,
             uploaded_by = ?, uploaded_by_name = ?, content_hash = ?,
             doc_version_label = ?, doc_date = ?, updated_at = ?
         WHERE id = ?`
      )
        .bind(
          title,
          fileName,
          trimmedContent,
          trimmedContent.length,
          nextVer,
          userEmail,
          uploaderName,
          contentHash,
          incomingMeta.docVersionLabel,
          incomingMeta.docDate,
          now,
          matchedRow.id
        )
        .run();

      await env.DB.prepare(
        `INSERT INTO tender_spec_revisions
          (spec_id, project_tag, title, file_name, version, char_count, content_hash, doc_version_label, doc_date, uploaded_by, uploaded_by_name, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          matchedRow.id,
          projectTag,
          title,
          fileName,
          nextVer,
          trimmedContent.length,
          contentHash,
          incomingMeta.docVersionLabel,
          incomingMeta.docDate,
          userEmail,
          uploaderName,
          revNote,
          now
        )
        .run();

      return jsonResponse(
        {
          isVersionUpdate: true,
          spec: {
            id: matchedRow.id,
            projectTag,
            title,
            fileName,
            charCount: trimmedContent.length,
            version: nextVer,
            uploadedBy: userEmail,
            uploadedByName: uploaderName,
            contentHash,
            docVersionLabel: incomingMeta.docVersionLabel,
            docDate: incomingMeta.docDate,
            createdAt: matchedRow.created_at,
            updatedAt: now
          }
        },
        200,
        corsHeaders
      );
    }

    const res = await env.DB.prepare(
      `INSERT INTO tender_specs
        (project_tag, title, file_name, content_text, char_count, version, uploaded_by, uploaded_by_name, content_hash, doc_version_label, doc_date, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        projectTag,
        title,
        fileName,
        trimmedContent,
        trimmedContent.length,
        userEmail,
        uploaderName,
        contentHash,
        incomingMeta.docVersionLabel,
        incomingMeta.docDate,
        now,
        now
      )
      .run();

    const newId = res?.meta?.last_row_id || 0;
    await env.DB.prepare(
      `INSERT INTO tender_spec_revisions
        (spec_id, project_tag, title, file_name, version, char_count, content_hash, doc_version_label, doc_date, uploaded_by, uploaded_by_name, note, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        newId,
        projectTag,
        title,
        fileName,
        trimmedContent.length,
        contentHash,
        incomingMeta.docVersionLabel,
        incomingMeta.docDate,
        userEmail,
        uploaderName,
        '首次上傳',
        now
      )
      .run();

    return jsonResponse(
      {
        isVersionUpdate: false,
        spec: {
          id: newId,
          projectTag,
          title,
          fileName,
          charCount: trimmedContent.length,
          version: 1,
          uploadedBy: userEmail,
          uploadedByName: uploaderName,
          contentHash,
          docVersionLabel: incomingMeta.docVersionLabel,
          docDate: incomingMeta.docDate,
          createdAt: now,
          updatedAt: now
        }
      },
      201,
      corsHeaders
    );
  }

  // DELETE /api/specs/:id
  if (request.method === 'DELETE' && idMatch) {
    const id = Number(idMatch[1]);
    const existing = await env.DB.prepare('SELECT id, uploaded_by FROM tender_specs WHERE id = ?')
      .bind(id)
      .first();
    if (!existing) {
      return jsonResponse({ error: '找不到指定的標案規範' }, 404, corsHeaders);
    }
    const isOwner = userEmail && existing.uploaded_by && existing.uploaded_by.toLowerCase() === userEmail;
    if (!isOwner && !isAdminEmail(env, userEmail)) {
      return jsonResponse({ error: 'Forbidden: 僅原上傳者或管理員可刪除此標案規範' }, 403, corsHeaders);
    }
    await env.DB.prepare('DELETE FROM tender_spec_revisions WHERE spec_id = ?').bind(id).run();
    await env.DB.prepare('DELETE FROM tender_specs WHERE id = ?').bind(id).run();
    return jsonResponse({ deleted: true, id }, 200, corsHeaders);
  }

  return jsonResponse({ error: 'Not Found' }, 404, corsHeaders);
}
