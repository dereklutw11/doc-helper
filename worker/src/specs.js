/**
 * 標案招標文件／契約規範庫 API (/api/specs)
 * - GET    /api/specs         ：列出所有標案規範（含版次、上傳／更新時間、與最近 10 個標案清單）
 * - GET    /api/specs/:id     ：取得單筆規範完整文字內容
 * - POST   /api/specs         ：新增或自動升版標案規範（同標案＋同標題／同檔名自動遞增版次 v2, v3...）
 * - DELETE /api/specs/:id     ：刪除標案規範（上傳者本人或管理員可刪）
 */

const DEFAULT_ADMIN_EMAILS = ['derek.lu@ceci.com.tw'];
const MAX_SPEC_CHARS = 500000;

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
          'SELECT id, project_tag, title, file_name, char_count, version, uploaded_by, created_at, updated_at FROM tender_specs WHERE project_tag = ? ORDER BY COALESCE(NULLIF(updated_at, \'\'), created_at) DESC LIMIT 200'
        ).bind(projectTag)
      : env.DB.prepare(
          'SELECT id, project_tag, title, file_name, char_count, version, uploaded_by, created_at, updated_at FROM tender_specs ORDER BY COALESCE(NULLIF(updated_at, \'\'), created_at) DESC LIMIT 200'
        );

    const { results } = await query.all();
    const specs = (results || []).map(r => ({
      id: r.id,
      projectTag: r.project_tag,
      title: r.title,
      fileName: r.file_name || '',
      charCount: Number(r.char_count || 0),
      version: Math.max(1, Number(r.version || 1)),
      uploadedBy: r.uploaded_by || '',
      createdAt: r.created_at,
      updatedAt: r.updated_at || r.created_at
    }));

    // 最近 10 個標案（依最近更新時間排序）
    const recentProjects = [];
    const seen = new Set();
    for (const sp of specs) {
      if (sp.projectTag && !seen.has(sp.projectTag)) {
        seen.add(sp.projectTag);
        recentProjects.push(sp.projectTag);
        if (recentProjects.length >= 10) break;
      }
    }

    return jsonResponse({ specs, recentProjects }, 200, corsHeaders);
  }

  // GET /api/specs/:id
  const idMatch = path.match(/^\/api\/specs\/(\d+)$/);
  if (request.method === 'GET' && idMatch) {
    const id = Number(idMatch[1]);
    const row = await env.DB.prepare('SELECT * FROM tender_specs WHERE id = ?').bind(id).first();
    if (!row) {
      return jsonResponse({ error: '找不到指定的標案規範' }, 404, corsHeaders);
    }
    return jsonResponse(
      {
        spec: {
          id: row.id,
          projectTag: row.project_tag,
          title: row.title,
          fileName: row.file_name || '',
          contentText: row.content_text || '',
          charCount: Number(row.char_count || 0),
          version: Math.max(1, Number(row.version || 1)),
          uploadedBy: row.uploaded_by || '',
          createdAt: row.created_at,
          updatedAt: row.updated_at || row.created_at
        }
      },
      200,
      corsHeaders
    );
  }

  // POST /api/specs — 同標案＋同標題或同檔名自動更新版次 (v1 -> v2 -> v3...)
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

    if (!projectTag || !title || !contentText) {
      return jsonResponse({ error: '請填寫標案名稱／編號、規範標題與內容' }, 400, corsHeaders);
    }

    const trimmedContent = contentText.slice(0, MAX_SPEC_CHARS);
    const now = new Date().toISOString();

    // 檢查同標案是否已有相同標題或相同檔名之規範，若有則自動遞增版次
    const existing = fileName
      ? await env.DB.prepare(
          'SELECT id, version, created_at FROM tender_specs WHERE project_tag = ? AND (title = ? OR (file_name != \'\' AND file_name = ?)) LIMIT 1'
        )
          .bind(projectTag, title, fileName)
          .first()
      : await env.DB.prepare(
          'SELECT id, version, created_at FROM tender_specs WHERE project_tag = ? AND title = ? LIMIT 1'
        )
          .bind(projectTag, title)
          .first();

    if (existing) {
      const nextVer = Math.max(1, Number(existing.version || 1)) + 1;
      await env.DB.prepare(
        `UPDATE tender_specs
         SET title = ?, file_name = ?, content_text = ?, char_count = ?, version = ?, uploaded_by = ?, updated_at = ?
         WHERE id = ?`
      )
        .bind(title, fileName, trimmedContent, trimmedContent.length, nextVer, userEmail, now, existing.id)
        .run();

      return jsonResponse(
        {
          isVersionUpdate: true,
          spec: {
            id: existing.id,
            projectTag,
            title,
            fileName,
            charCount: trimmedContent.length,
            version: nextVer,
            uploadedBy: userEmail,
            createdAt: existing.created_at,
            updatedAt: now
          }
        },
        200,
        corsHeaders
      );
    }

    const res = await env.DB.prepare(
      `INSERT INTO tender_specs (project_tag, title, file_name, content_text, char_count, version, uploaded_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`
    )
      .bind(projectTag, title, fileName, trimmedContent, trimmedContent.length, userEmail, now, now)
      .run();

    const newId = res?.meta?.last_row_id || 0;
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
    await env.DB.prepare('DELETE FROM tender_specs WHERE id = ?').bind(id).run();
    return jsonResponse({ deleted: true, id }, 200, corsHeaders);
  }

  return jsonResponse({ error: 'Not Found' }, 404, corsHeaders);
}
