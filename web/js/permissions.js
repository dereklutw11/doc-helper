/**
 * Phase 2：「權限」管理分頁模組（僅管理員可見）
 * - 管理人員清單、區分「是否為營運管理組同仁」、指派計畫主辦（如 14124 → claudine@ceci.com.tw）
 * - 動態設定本組總人數上限（供計畫填報人數檢核）與 BR208 盈餘認列上限參數
 */

import { PROXY_BASE_URL } from './config.js';
import { appState } from './state.js';
import { resolveCurrentUserIdentity } from './history.js';
import { escapeHtml, showToast } from './ui-renderer.js';

let cachedUsers = [];
let cachedUnitSettings = {
  unitName: '營運管理組',
  unitHeadcountLimit: 52,
  unitMemberCount: 0,
  br208ProfitCapRate: 0.35
};
let cachedAllProjectNos = ['13120', '14124', '15091', '15138', '16937', '16938'];
let permFilterUnit = 'all'; // 'all' | 'unit' | 'other'
let permSearchKw = '';

function buildAuthHeaders(extra = {}) {
  const headers = { ...extra };
  if (appState.currentUserEmail) {
    headers['X-User-Email'] = appState.currentUserEmail;
  }
  return headers;
}

export async function loadPermissionsDashboard() {
  await resolveCurrentUserIdentity();
  const listEl = document.getElementById('permissions-table-body');
  if (listEl) {
    listEl.innerHTML = `<div class="p-8 text-center text-xs text-stone-400">正在載入人員權限設定...</div>`;
  }

  try {
    const [permRes, projRes] = await Promise.all([
      fetch(`${PROXY_BASE_URL}/api/permissions`, {
        method: 'GET',
        headers: buildAuthHeaders({ Accept: 'application/json' })
      }),
      fetch(`${PROXY_BASE_URL}/api/projects?includeArchived=true`, {
        method: 'GET',
        headers: buildAuthHeaders({ Accept: 'application/json' })
      })
    ]);

    const permData = await permRes.json();
    if (!permRes.ok) {
      if (listEl) {
        listEl.innerHTML = `<div class="p-8 text-center text-xs text-rose-600">${escapeHtml(permData?.error || '無存取權限')}</div>`;
      }
      return;
    }

    cachedUsers = Array.isArray(permData.users) ? permData.users : [];
    if (permData.settings) cachedUnitSettings = permData.settings;

    if (projRes.ok) {
      const projData = await projRes.json();
      if (Array.isArray(projData.projects) && projData.projects.length > 0) {
        cachedAllProjectNos = projData.projects.map(p => p.projNo);
      }
    }

    renderUnitSettingsBar();
    renderAssignProjectCheckboxes();
    renderPermissionsTable();
  } catch {
    if (listEl) {
      listEl.innerHTML = `<div class="p-8 text-center text-xs text-rose-600">無法連線至權限資料庫</div>`;
    }
  }
}

function renderUnitSettingsBar() {
  const limitInput = document.getElementById('setting-unit-headcount-limit');
  const capInput = document.getElementById('setting-br208-cap-pct');
  const memberBadge = document.getElementById('setting-unit-member-count');

  if (limitInput) limitInput.value = String(cachedUnitSettings.unitHeadcountLimit || 52);
  if (capInput) capInput.value = String(Math.round((cachedUnitSettings.br208ProfitCapRate || 0.35) * 100));
  if (memberBadge) {
    const otherCount = cachedUsers.filter(u => !u.isInUnit).length;
    memberBadge.textContent = `名單統計：營運管理組 ${cachedUnitSettings.unitMemberCount} 人 ｜ 其他組別 ${otherCount} 人`;
  }
}

function renderAssignProjectCheckboxes(selected = []) {
  const box = document.getElementById('perm-assigned-projects-box');
  if (!box) return;
  const selSet = new Set(selected);
  box.innerHTML = cachedAllProjectNos
    .map(
      no => `
      <label class="inline-flex items-center gap-1 px-2 py-1 rounded-md bg-stone-50 dark:bg-stone-800 border border-stone-200 dark:border-stone-700 text-[11px] cursor-pointer">
        <input type="checkbox" name="assignedProjects" value="${escapeHtml(no)}" ${selSet.has(no) ? 'checked' : ''} class="accent-brand-600" />
        <span class="font-mono font-medium">${escapeHtml(no)}</span>
      </label>
    `
    )
    .join('');
}

function renderPermissionsTable() {
  const container = document.getElementById('permissions-table-body');
  if (!container) return;

  const kw = permSearchKw.trim().toLowerCase();
  const filtered = cachedUsers.filter(u => {
    if (permFilterUnit === 'unit' && !u.isInUnit) return false;
    if (permFilterUnit === 'other' && u.isInUnit) return false;
    if (kw) {
      const hay = `${u.email} ${u.displayName} ${(u.assignedProjects || []).join(' ')}`.toLowerCase();
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    container.innerHTML = `<div class="p-8 text-center text-xs text-stone-400">尚無符合條件的人員資料，請從上方新增或批次匯入</div>`;
    return;
  }

  const roleBadge = role => {
    if (role === 'admin') {
      return '<span class="px-2 py-0.5 rounded-md bg-brand-100 dark:bg-brand-900/60 text-brand-800 dark:text-brand-300 text-[10px] font-semibold">總控管理員</span>';
    }
    if (role === 'pm') {
      return '<span class="px-2 py-0.5 rounded-md bg-sky-100 dark:bg-sky-900/50 text-sky-800 dark:text-sky-300 text-[10px] font-semibold">計畫主辦</span>';
    }
    return '<span class="px-2 py-0.5 rounded-md bg-stone-100 dark:bg-stone-800 text-stone-600 dark:text-stone-300 text-[10px] font-medium">一般同仁</span>';
  };

  const rows = filtered
    .map(u => {
      const unitPill = u.isInUnit
        ? '<span class="px-2 py-0.5 rounded-md bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-300 text-[10px] font-semibold">營運管理組</span>'
        : '<span class="px-2 py-0.5 rounded-md bg-amber-100 dark:bg-amber-900/40 text-amber-800 dark:text-amber-300 text-[10px] font-medium">其他組別（不計入人數上限）</span>';
      const projs =
        u.role === 'admin'
          ? '<span class="text-[11px] text-brand-700 dark:text-brand-400 font-medium">全部控管計畫</span>'
          : (u.assignedProjects || []).length > 0
            ? u.assignedProjects
                .map(
                  p =>
                    `<span class="inline-block px-1.5 py-0.5 rounded bg-stone-100 dark:bg-stone-800 font-mono text-[10px] text-stone-700 dark:text-stone-200 mr-1">${escapeHtml(p)}</span>`
                )
                .join('')
            : '<span class="text-[11px] text-stone-400">-</span>';

      return `
        <tr class="hover:bg-stone-50/80 dark:hover:bg-stone-800/40 transition">
          <td class="py-2.5 px-3 text-xs font-mono text-stone-800 dark:text-stone-100">${escapeHtml(u.email)}</td>
          <td class="py-2.5 px-2.5 text-xs text-stone-700 dark:text-stone-200">${escapeHtml(u.displayName || '-')}</td>
          <td class="py-2.5 px-2.5">${unitPill}</td>
          <td class="py-2.5 px-2.5">${roleBadge(u.role)}</td>
          <td class="py-2.5 px-2.5">${projs}</td>
          <td class="py-2.5 px-3 text-right whitespace-nowrap space-x-2">
            <button type="button" data-edit-user="${escapeHtml(u.email)}" class="text-[11px] text-brand-700 dark:text-brand-400 hover:underline font-medium">編輯</button>
            <button type="button" data-delete-user="${escapeHtml(u.email)}" class="text-[11px] text-rose-600 dark:text-rose-400 hover:underline">移除</button>
          </td>
        </tr>
      `;
    })
    .join('');

  container.innerHTML = `
    <div class="overflow-x-auto">
      <table class="w-full text-left border-collapse">
        <thead>
          <tr class="border-b border-stone-200 dark:border-stone-800 bg-stone-50/80 dark:bg-stone-800/50 text-[11px] text-stone-600 dark:text-stone-300">
            <th class="py-2.5 px-3 font-semibold">帳號 Email</th>
            <th class="py-2.5 px-2.5 font-semibold">姓名</th>
            <th class="py-2.5 px-2.5 font-semibold">所屬組別</th>
            <th class="py-2.5 px-2.5 font-semibold">系統角色</th>
            <th class="py-2.5 px-2.5 font-semibold">可檢視計畫</th>
            <th class="py-2.5 px-3 font-semibold text-right">操作</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-stone-100 dark:divide-stone-800">
          ${rows}
        </tbody>
      </table>
    </div>
  `;
}

export function bindPermissionsEvents() {
  // Save Unit Headcount Limit & BR208 Cap
  document.getElementById('btn-save-unit-settings')?.addEventListener('click', async () => {
    const limit = Number(document.getElementById('setting-unit-headcount-limit')?.value || 52);
    const capPct = Number(document.getElementById('setting-br208-cap-pct')?.value || 35);
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/permissions/settings`, {
        method: 'PUT',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          unitHeadcountLimit: limit,
          br208ProfitCapRate: capPct / 100
        })
      });
      if (res.ok) {
        const data = await res.json();
        cachedUnitSettings = data.settings;
        renderUnitSettingsBar();
        showToast('已更新營運管理組人數上限與 BR208 參數！');
      } else {
        showToast('更新設定失敗');
      }
    } catch {
      showToast('連線異常');
    }
  });

  // Sync limit directly from count of is_in_unit=1 members
  document.getElementById('btn-sync-headcount-from-unit')?.addEventListener('click', () => {
    if (cachedUnitSettings.unitMemberCount > 0) {
      const input = document.getElementById('setting-unit-headcount-limit');
      if (input) input.value = String(cachedUnitSettings.unitMemberCount);
      showToast(`已帶入營運管理組名單人數（${cachedUnitSettings.unitMemberCount} 人），請按「儲存參數」生效`);
    } else {
      showToast('目前尚無標記為「營運管理組」的人員');
    }
  });

  // Add / Update single user
  document.getElementById('form-save-permission')?.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const assignedProjects = fd.getAll('assignedProjects').map(String);
    const payload = {
      email: String(fd.get('email') || '').trim(),
      displayName: String(fd.get('displayName') || '').trim(),
      isInUnit: fd.get('isInUnit') === 'true',
      role: String(fd.get('role') || 'user'),
      assignedProjects
    };

    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/permissions`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) {
        showToast(data?.error || '儲存人員權限失敗');
        return;
      }
      e.target.reset();
      renderAssignProjectCheckboxes([]);
      showToast(`已儲存 ${payload.email} 的權限設定`);
      await loadPermissionsDashboard();
    } catch {
      showToast('儲存失敗');
    }
  });

  // Bulk import emails
  document.getElementById('btn-bulk-import-users')?.addEventListener('click', async () => {
    const raw = document.getElementById('perm-bulk-emails')?.value || '';
    const emails = raw
      .split(/[\r\n,;]+/)
      .map(s => s.trim())
      .filter(Boolean);
    if (emails.length === 0) {
      showToast('請先貼上 Email 名單（一行一筆）');
      return;
    }
    const isInUnit = document.getElementById('perm-bulk-is-unit')?.value === 'true';
    try {
      const res = await fetch(`${PROXY_BASE_URL}/api/permissions/bulk`, {
        method: 'POST',
        headers: buildAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ emails, isInUnit })
      });
      const data = await res.json();
      if (res.ok) {
        const box = document.getElementById('perm-bulk-emails');
        if (box) box.value = '';
        showToast(`已批次匯入 ${data.imported} 筆人員（${isInUnit ? '營運管理組' : '其他組別'}）`);
        await loadPermissionsDashboard();
      }
    } catch {
      showToast('批次匯入失敗');
    }
  });

  // Filter & Search
  document.getElementById('perm-filter-unit')?.addEventListener('change', e => {
    permFilterUnit = e.target.value;
    renderPermissionsTable();
  });
  document.getElementById('perm-search-input')?.addEventListener('input', e => {
    permSearchKw = e.target.value;
    renderPermissionsTable();
  });

  // Edit / Delete row delegation
  document.getElementById('permissions-table-body')?.addEventListener('click', async e => {
    const editBtn = e.target.closest('[data-edit-user]');
    if (editBtn) {
      const user = cachedUsers.find(u => u.email === editBtn.dataset.editUser);
      if (!user) return;
      const form = document.getElementById('form-save-permission');
      if (!form) return;
      form.elements.email.value = user.email;
      form.elements.displayName.value = user.displayName || '';
      form.elements.isInUnit.value = user.isInUnit ? 'true' : 'false';
      form.elements.role.value = user.role || 'user';
      renderAssignProjectCheckboxes(user.assignedProjects || []);
      form.scrollIntoView({ behavior: 'smooth', block: 'center' });
      showToast(`已帶入 ${user.email} 至編輯表單`);
      return;
    }

    const delBtn = e.target.closest('[data-delete-user]');
    if (delBtn) {
      const email = delBtn.dataset.deleteUser;
      if (!window.confirm(`確定要從權限清單移除 ${email} 嗎？`)) return;
      const res = await fetch(`${PROXY_BASE_URL}/api/permissions/${encodeURIComponent(email)}`, {
        method: 'DELETE',
        headers: buildAuthHeaders()
      });
      if (res.ok) {
        showToast(`已移除 ${email}`);
        await loadPermissionsDashboard();
      }
    }
  });
}
