import { describe, it, expect } from 'vitest';
import { extractDocMeta, handleSpecsRequest, normalizeSpecBaseName } from './specs.js';

function createMockSpecsDB() {
  let nextSpecId = 1;
  let nextRevId = 1;
  const specs = [];
  const revisions = [];
  const users = [{ email: 'alice@ceci.com.tw', display_name: '王小明' }];

  const prepare = sql => {
    let args = [];
    const stmt = {
      bind(...params) {
        args = params;
        return stmt;
      },
      async all() {
        if (sql.includes('FROM user_permissions')) {
          return { results: users };
        }
        if (sql.includes('FROM tender_spec_revisions')) {
          const specId = args[0];
          const matched = revisions
            .filter(r => r.spec_id === specId)
            .sort((a, b) => b.version - a.version || b.id - a.id);
          return { results: matched };
        }
        if (sql.includes('FROM tender_specs WHERE project_tag = ?')) {
          const tag = args[0];
          return { results: specs.filter(s => s.project_tag === tag) };
        }
        if (sql.includes('FROM tender_specs')) {
          return { results: [...specs] };
        }
        return { results: [] };
      },
      async first() {
        if (sql.includes('COUNT(*) AS cnt FROM tender_spec_revisions')) {
          const specId = args[0];
          return { cnt: revisions.filter(r => r.spec_id === specId).length };
        }
        if (sql.includes('FROM tender_specs WHERE id = ?')) {
          return specs.find(s => s.id === args[0]) || null;
        }
        return null;
      },
      async run() {
        if (sql.includes('INSERT INTO tender_specs')) {
          const id = nextSpecId++;
          specs.push({
            id,
            project_tag: args[0],
            title: args[1],
            file_name: args[2],
            content_text: args[3],
            char_count: args[4],
            version: 1,
            uploaded_by: args[5],
            uploaded_by_name: args[6],
            content_hash: args[7],
            doc_version_label: args[8],
            doc_date: args[9],
            created_at: args[10],
            updated_at: args[11]
          });
          return { meta: { last_row_id: id } };
        }
        if (sql.includes('UPDATE tender_specs')) {
          const id = args[11];
          const row = specs.find(s => s.id === id);
          if (row) {
            row.title = args[0];
            row.file_name = args[1];
            row.content_text = args[2];
            row.char_count = args[3];
            row.version = args[4];
            row.uploaded_by = args[5];
            row.uploaded_by_name = args[6];
            row.content_hash = args[7];
            row.doc_version_label = args[8];
            row.doc_date = args[9];
            row.updated_at = args[10];
          }
          return { meta: { changes: row ? 1 : 0 } };
        }
        if (sql.includes('INSERT INTO tender_spec_revisions')) {
          const id = nextRevId++;
          const isFixedV1 = sql.includes('VALUES (?, ?, ?, ?, 1,');
          if (isFixedV1) {
            revisions.push({
              id,
              spec_id: args[0],
              project_tag: args[1],
              title: args[2],
              file_name: args[3],
              version: 1,
              char_count: args[4],
              content_hash: args[5],
              doc_version_label: args[6],
              doc_date: args[7],
              uploaded_by: args[8],
              uploaded_by_name: args[9],
              note: args[10],
              created_at: args[11]
            });
          } else {
            revisions.push({
              id,
              spec_id: args[0],
              project_tag: args[1],
              title: args[2],
              file_name: args[3],
              version: args[4],
              char_count: args[5],
              content_hash: args[6],
              doc_version_label: args[7],
              doc_date: args[8],
              uploaded_by: args[9],
              uploaded_by_name: args[10],
              note: args[11],
              created_at: args[12]
            });
          }
          return { meta: { last_row_id: id } };
        }
        if (sql.includes('DELETE FROM tender_spec_revisions')) {
          const idx = revisions.findIndex(r => r.spec_id === args[0]);
          if (idx >= 0) revisions.splice(idx, 1);
          return { meta: { changes: 1 } };
        }
        if (sql.includes('DELETE FROM tender_specs')) {
          const idx = specs.findIndex(s => s.id === args[0]);
          if (idx >= 0) specs.splice(idx, 1);
          return { meta: { changes: 1 } };
        }
        return { meta: {} };
      }
    };
    return stmt;
  };

  return { prepare };
}

describe('Tender Specs Versioning & Conflict Detection', () => {
  it('extracts ROC/Western dates and version labels accurately', () => {
    const meta1 = extractDocMeta('技術規範_v2_1140601.pdf', '技術規範', '');
    expect(meta1.docVersionLabel).toBe('v2');
    expect(meta1.versionRank).toBe(2);
    expect(meta1.docDate).toBe('2025-06-01');

    const meta2 = extractDocMeta('施工規範.odt', '第二版 2026-03-15', '');
    expect(meta2.docVersionLabel).toBe('第二版');
    expect(meta2.versionRank).toBe(2);
    expect(meta2.docDate).toBe('2026-03-15');
  });

  it('normalizes base names across different versions and dates', () => {
    expect(normalizeSpecBaseName('技術規範_v1_1140101.pdf')).toBe(
      normalizeSpecBaseName('技術規範_v2_1140601.odt')
    );
  });

  it('resolves Chinese display name, blocks duplicate/older uploads with 409, and saves revisions on force update', async () => {
    const env = { DB: createMockSpecsDB() };
    const corsHeaders = {};
    const user = { email: 'alice@ceci.com.tw' };

    // 1. Initial upload (v2, 1140601)
    const r1 = await handleSpecsRequest(
      new Request('https://api.example/api/specs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectTag: '蘇花第1標',
          title: '契約技術規範_v2',
          fileName: '契約技術規範_v2_1140601.pdf',
          contentText: '第一章 總則 規範內容版次二'
        })
      }),
      env,
      corsHeaders,
      user
    );
    expect(r1.status).toBe(201);
    const j1 = await r1.json();
    expect(j1.spec.uploadedByName).toBe('王小明');
    expect(j1.spec.docVersionLabel).toBe('v2');
    expect(j1.spec.docDate).toBe('2025-06-01');

    // 2. Duplicate upload (same text) -> 409 duplicate
    const rDup = await handleSpecsRequest(
      new Request('https://api.example/api/specs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectTag: '蘇花第1標',
          title: '契約技術規範_另存',
          fileName: 'copy.pdf',
          contentText: '第一章 總則 規範內容版次二'
        })
      }),
      env,
      corsHeaders,
      user
    );
    expect(rDup.status).toBe(409);
    const jDup = await rDup.json();
    expect(jDup.conflictType).toBe('duplicate');

    // 3. Older version upload -> 409 older_version
    const rOld = await handleSpecsRequest(
      new Request('https://api.example/api/specs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectTag: '蘇花第1標',
          title: '契約技術規範_v1',
          fileName: '契約技術規範_v1_1140101.pdf',
          contentText: '第一章 總則 舊版內容'
        })
      }),
      env,
      corsHeaders,
      user
    );
    expect(rOld.status).toBe(409);
    const jOld = await rOld.json();
    expect(jOld.conflictType).toBe('older_version');
    expect(jOld.warnings.length).toBe(2);

    // 4. Force upload -> 200 v2 revision saved
    const rForce = await handleSpecsRequest(
      new Request('https://api.example/api/specs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectTag: '蘇花第1標',
          title: '契約技術規範_v1',
          fileName: '契約技術規範_v1_1140101.pdf',
          contentText: '第一章 總則 舊版內容',
          force: true,
          targetSpecId: jOld.matchedSpec.id
        })
      }),
      env,
      corsHeaders,
      user
    );
    expect(rForce.status).toBe(200);
    const jForce = await rForce.json();
    expect(jForce.spec.version).toBe(2);

    // 5. Revisions list contains both v2 and v1
    const rRev = await handleSpecsRequest(
      new Request(`https://api.example/api/specs/${j1.spec.id}/revisions`, { method: 'GET' }),
      env,
      corsHeaders,
      user
    );
    expect(rRev.status).toBe(200);
    const jRev = await rRev.json();
    expect(jRev.revisions.length).toBe(2);
    expect(jRev.revisions[0].version).toBe(2);
    expect(jRev.revisions[1].version).toBe(1);
    expect(jRev.revisions[0].uploadedByName).toBe('王小明');
  });
});
