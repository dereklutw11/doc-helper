/**
 * 共享歷史紀錄 API 處理模組 (Cloudflare D1)
 * 支援依模式（挑異常/函稿/簽辦/紀錄）、異常分類標籤與關鍵字查詢，
 * 讓同仁可快速檢視與還原過往檢核問題，無須重複操作。
 */

const VALID_MODES = ['anomaly', 'letter', 'memo', 'minutes'];
const MAX_LIMIT = 100;

function jsonResponse(data, status, corsHeaders) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/json; charset=utf-8'
    }
  });
}

function parseJsonSafe(raw, fallback) {
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export async function handleHistoryRequest(request, env, corsHeaders, user) {
  if (!env.DB) {
    return jsonResponse(
      {
        error: 'D1 database not configured',
        code: 'D1_NOT_CONFIGURED',
        message: '後端尚未綁定 Cloudflare D1 資料庫，前端將自動使用本機歷史紀錄。'
      },
      503,
      corsHeaders
    );
  }

  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, '');
  const idMatch = path.match(/^\/api\/history\/([a-zA-Z0-9_-]{4,64})$/);

  // GET /api/history — 取得分類歷史清單
  if (request.method === 'GET' && path === '/api/history') {
    const mode = (url.searchParams.get('mode') || '').trim();
    const category = (url.searchParams.get('category') || '').trim();
    const keyword = (url.searchParams.get('q') || '').trim();
    const rawLimit = parseInt(url.searchParams.get('limit') || '50', 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), MAX_LIMIT) : 50;

    const currentAuthor = (user?.email || 'anonymous').trim().toLowerCase();
    const conditions = ['author_email = ?'];
    const bindings = [currentAuthor];

    if (mode && VALID_MODES.includes(mode)) {
      conditions.push('mode = ?');
      bindings.push(mode);
    }
    if (category) {
      conditions.push('categories LIKE ?');
      bindings.push(`%${category}%`);
    }
    if (keyword) {
      conditions.push('(title LIKE ? OR input_summary LIKE ? OR categories LIKE ?)');
      const likeTerm = `%${keyword}%`;
      bindings.push(likeTerm, likeTerm, likeTerm);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const sql = `
      SELECT id, mode, categories, title, input_summary, score, status, model_used, author_email, created_at
      FROM audit_history
      ${whereClause}
      ORDER BY created_at DESC
      LIMIT ?
    `;
    bindings.push(limit);

    const { results } = await env.DB.prepare(sql).bind(...bindings).all();
    const items = (results || []).map(row => ({
      id: row.id,
      mode: row.mode,
      categories: parseJsonSafe(row.categories, []),
      title: row.title,
      inputSummary: row.input_summary,
      score: row.score,
      status: row.status,
      modelUsed: row.model_used,
      authorEmail: row.author_email,
      createdAt: row.created_at
    }));

    return jsonResponse({ items, storage: 'd1' }, 200, corsHeaders);
  }

  // GET /api/history/:id — 取得單筆完整檢核結果（僅限本人）
  if (request.method === 'GET' && idMatch) {
    const recordId = idMatch[1];
    const currentAuthor = (user?.email || 'anonymous').trim().toLowerCase();
    const row = await env.DB.prepare(
      `SELECT id, mode, categories, title, input_summary, score, status, model_used, result_json, author_email, created_at
       FROM audit_history WHERE id = ? AND author_email = ?`
    )
      .bind(recordId, currentAuthor)
      .first();

    if (!row) {
      return jsonResponse({ error: '找不到指定的歷史紀錄' }, 404, corsHeaders);
    }

    return jsonResponse(
      {
        id: row.id,
        mode: row.mode,
        categories: parseJsonSafe(row.categories, []),
        title: row.title,
        inputSummary: row.input_summary,
        score: row.score,
        status: row.status,
        modelUsed: row.model_used,
        result: parseJsonSafe(row.result_json, null),
        authorEmail: row.author_email,
        createdAt: row.created_at
      },
      200,
      corsHeaders
    );
  }

  // POST /api/history — 新增檢核紀錄
  if (request.method === 'POST' && path === '/api/history') {
    const body = await request.json();
    const mode = VALID_MODES.includes(body.mode) ? body.mode : 'anomaly';
    const title = String(body.title || '未命名檢核紀錄').trim().slice(0, 120);
    const inputSummary = String(body.inputSummary || '').trim().slice(0, 300);
    const categories = Array.isArray(body.categories)
      ? body.categories.map(c => String(c).trim().slice(0, 30)).filter(Boolean).slice(0, 10)
      : [];
    const score = Number.isFinite(Number(body.score)) ? Math.round(Number(body.score)) : 0;
    const status = String(body.status || '').trim().slice(0, 40);
    const modelUsed = String(body.modelUsed || '').trim().slice(0, 60);

    if (!body.result || typeof body.result !== 'object') {
      return jsonResponse({ error: '缺少有效的檢核結果內容 (result)' }, 400, corsHeaders);
    }

    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const authorEmail = String(user?.email || 'anonymous').trim().toLowerCase();

    await env.DB.prepare(
      `INSERT INTO audit_history
        (id, mode, categories, title, input_summary, score, status, model_used, result_json, author_email, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        id,
        mode,
        JSON.stringify(categories),
        title,
        inputSummary,
        score,
        status,
        modelUsed,
        JSON.stringify(body.result),
        authorEmail,
        createdAt
      )
      .run();

    return jsonResponse(
      {
        id,
        mode,
        categories,
        title,
        inputSummary,
        score,
        status,
        modelUsed,
        authorEmail,
        createdAt
      },
      201,
      corsHeaders
    );
  }

  // DELETE /api/history/:id — 刪除指定紀錄（僅限本人）
  if (request.method === 'DELETE' && idMatch) {
    const recordId = idMatch[1];
    const currentAuthor = (user?.email || 'anonymous').trim().toLowerCase();
    await env.DB.prepare('DELETE FROM audit_history WHERE id = ? AND author_email = ?')
      .bind(recordId, currentAuthor)
      .run();
    return jsonResponse({ deleted: true, id: recordId }, 200, corsHeaders);
  }

  return jsonResponse({ error: 'Not Found' }, 404, corsHeaders);
}
