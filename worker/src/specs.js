/**
 * 標案招標文件／契約規範庫 API (/api/specs)
 * - GET    /api/specs         ：列出所有標案規範（含摘要與字數，可依 projectTag 篩選）
 * - GET    /api/specs/:id     ：取得單筆規範完整文字內容
 * - POST   /api/specs         ：新增標案規範（純文字存入 D1，單筆上限 500,000 字）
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
          'SELECT id, project_tag, title, file_name, char_count, uploaded_by, created_at FROM tender_specs WHERE project_tag = ? ORDER BY created_at DESC LIMIT 200'
        ).bind(projectTag)
      : env.DB.prepare(
          'SELECT id, project_tag, title, file_name, char_count, uploaded_by, created_at FROM tender_specs ORDER BY project_tag ASC, created_at DESC LIMIT 200'
        );

    const { results } = await query.all();
    const specs = (results || []).map(r => ({
      id: r.id,
      projectTag: r.project_tag,
      title: r.title,
      fileName: r.file_name || '',
      charCount: Number(r.char_count || 0),
      uploadedBy: r.uploaded_by || '',
      createdAt: r.created_at
    }));
    return jsonResponse({ specs }, 200, corsHeaders);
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
          uploadedBy: row.uploaded_by || '',
          createdAt: row.created_at
        }
      },
      200,
      corsHeaders
    );
  }

  // POST /api/specs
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
    const res = await env.DB.prepare(
      `INSERT INTO tender_specs (project_tag, title, file_name, content_text, char_count, uploaded_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(projectTag, title, fileName, trimmedContent, trimmedContent.length, userEmail, now)
      .run();

    const newId = res?.meta?.last_row_id || 0;
    return jsonResponse(
      {
        spec: {
          id: newId,
          projectTag,
          title,
          fileName,
          charCount: trimmedContent.length,
          uploadedBy: userEmail,
          createdAt: now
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
