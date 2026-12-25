/* ─── users-table.js – Player Accounts table ─────────────────────────────────
 * Fetches one page of players at a time from /sitehandler/users/list; search,
 * filters, sorting and paging all happen on the server.
 * ─────────────────────────────────────────────────────────────────────────── */
(function () {
  const table = document.getElementById('usersTable');
  const tbody = document.getElementById('usersTbody');
  if (!table || !tbody) return;

  const byId = (id) => document.getElementById(id);
  const el = {
    search: byId('filterSearch'), status: byId('filterStatus'),
    dateFrom: byId('filterDateFrom'), dateTo: byId('filterDateTo'),
    txMin: byId('filterTxMin'), txMax: byId('filterTxMax'),
    today: byId('filterToday'), reset: byId('filterReset'),
    empty: byId('usersEmpty'), summary: byId('usersSummary'),
    pageSize: byId('pageSize'), prev: byId('pagePrev'), next: byId('pageNext'),
    pageInfo: byId('pageInfo'), selectAll: byId('selectAll'),
    toolbar: byId('bulkToolbar'), count: byId('bulkCount'),
  };
  const inputs = ['search', 'status', 'dateFrom', 'dateTo', 'txMin', 'txMax'];

  // Kept for the tab, so banning or deleting a player brings you back to the
  // same page and filters.
  const STATE_KEY = 'adminUsersTable';
  const state = { page: 1, sort: 'created', dir: 'desc', todayOnly: false };
  try {
    const saved = JSON.parse(sessionStorage.getItem(STATE_KEY));
    if (saved) {
      Object.assign(state, saved.state);
      inputs.forEach((name) => { el[name].value = saved.inputs[name] || ''; });
      el.pageSize.value = saved.size || '25';
    }
  } catch (_) { /* start fresh */ }

  const save = () => {
    try {
      sessionStorage.setItem(STATE_KEY, JSON.stringify({
        state,
        size: el.pageSize.value,
        inputs: Object.fromEntries(inputs.map((name) => [name, el[name].value])),
      }));
    } catch (_) { /* private mode */ }
  };

  const today = () => {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  };

  const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  const avatar = (u) => `<div class="admin-avatar-sm admin-avatar-player">${esc(u.username.charAt(0).toUpperCase())}${
    u.avatar ? `<img src="${esc(u.avatar)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : ''}</div>`;

  function row(u) {
    const id = Number(u.id);
    const txUrl = `/sitehandler/users/${id}/transactions`;
    const created = new Date(u.created_at);
    return `<tr class="user-row">
      <td><input type="checkbox" name="ids" value="${id}" form="bulkForm" class="row-check"
            style="width:15px;height:15px;cursor:pointer;accent-color:var(--accent-color);" /></td>
      <td>
        <button type="button" class="player-link" data-profile="${id}" title="View profile">
          ${avatar(u)}
          <span><span class="fw-600">@${esc(u.username)}</span>${
            u.display_name ? `<span class="player-link-name">${esc(u.display_name)}</span>` : ''}</span>
        </button>
      </td>
      <td class="text-sm">${esc(u.email)}</td>
      <td><strong style="color: var(--accent-color);">${u.credits === null ? 1000 : Number(u.credits)}</strong></td>
      <td>${u.tx_count > 0
        ? `<a href="${txUrl}" class="badge badge--count">${Number(u.tx_count)}</a>`
        : '<span class="text-dim">0</span>'}</td>
      <td><span class="badge ${u.is_active ? 'badge--active' : 'badge--inactive'}">${u.is_active ? 'Active' : 'Inactive'}</span></td>
      <td class="text-sm text-dim">${esc(created.toLocaleDateString())} ${esc(created.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</td>
      <td>
        <div class="action-btns">
          <a href="${txUrl}" class="action-btn">Transactions</a>
          <form action="/sitehandler/users/${id}/toggle" method="POST" style="display:inline">
            <button type="submit" class="action-btn">${u.is_active ? 'Deactivate' : 'Activate'}</button>
          </form>
          <form action="/sitehandler/users/${id}/delete" method="POST" style="display:inline">
            <button type="submit" class="action-btn action-btn--danger"
              data-confirm="Delete player '${esc(u.username)}'? This cannot be undone.">Delete</button>
          </form>
        </div>
      </td>
    </tr>`;
  }

  // ── Selection (this page only) ─────────────────────────────────────────────
  function updateToolbar() {
    const boxes = tbody.querySelectorAll('.row-check');
    const checked = tbody.querySelectorAll('.row-check:checked').length;
    el.toolbar.style.display = checked ? 'flex' : 'none';
    el.count.textContent = `${checked} of ${boxes.length} on this page selected`;
    el.selectAll.indeterminate = checked > 0 && checked < boxes.length;
    el.selectAll.checked = boxes.length > 0 && checked === boxes.length;
  }
  el.selectAll.addEventListener('change', () => {
    tbody.querySelectorAll('.row-check').forEach((box) => { box.checked = el.selectAll.checked; });
    updateToolbar();
  });
  tbody.addEventListener('change', (e) => { if (e.target.matches('.row-check')) updateToolbar(); });
  // A picture that fails to load leaves the initial behind it.
  tbody.addEventListener('error', (e) => { if (e.target.tagName === 'IMG') e.target.remove(); }, true);

  // ── Loading ────────────────────────────────────────────────────────────────
  let request = null;

  function message(text) {
    el.empty.textContent = text;
    el.empty.style.display = text ? 'block' : 'none';
  }

  async function load() {
    request?.abort();
    request = new AbortController();
    const params = new URLSearchParams({
      page: state.page, size: el.pageSize.value, sort: state.sort, dir: state.dir,
      q: el.search.value.trim(), status: el.status.value,
      from: state.todayOnly ? today() : el.dateFrom.value,
      to: state.todayOnly ? today() : el.dateTo.value,
      txMin: el.txMin.value, txMax: el.txMax.value,
    });
    save();
    el.prev.disabled = el.next.disabled = true;
    tbody.style.opacity = '0.5';

    let data;
    try {
      const res = await fetch(`/sitehandler/users/list?${params}`, {
        signal: request.signal, headers: { Accept: 'application/json' },
      });
      // An expired session redirects to the login page instead of answering JSON.
      if (res.redirected) return window.location.reload();
      data = await res.json();
      if (!res.ok) throw new Error(data.error);
    } catch (err) {
      if (err.name === 'AbortError') return;
      tbody.innerHTML = '';
      tbody.style.opacity = '';
      el.summary.textContent = '';
      el.pageInfo.textContent = '';
      updateToolbar();
      return message(err.message || 'Could not load players.');
    }

    state.page = data.page;
    save();
    tbody.innerHTML = data.users.map(row).join('');
    tbody.style.opacity = '';
    message(data.total ? '' : 'No players match the current filters.');
    const start = (data.page - 1) * data.size;
    el.summary.textContent = data.total
      ? `Showing ${start + 1}–${start + data.users.length} of ${data.total} player${data.total === 1 ? '' : 's'}`
      : '0 players';
    el.pageInfo.textContent = `Page ${data.page} / ${data.pages}`;
    el.prev.disabled = data.page <= 1;
    el.next.disabled = data.page >= data.pages;
    updateToolbar();
  }

  // ── Wiring ─────────────────────────────────────────────────────────────────
  const reload = () => { state.page = 1; load(); };
  let debounce;
  [el.search, el.txMin, el.txMax].forEach((input) => input.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(reload, 300);
  }));
  [el.status, el.dateFrom, el.dateTo, el.pageSize].forEach((input) => input.addEventListener('change', reload));

  el.today.addEventListener('click', () => {
    state.todayOnly = !state.todayOnly;
    el.today.classList.toggle('filter-chip--active', state.todayOnly);
    reload();
  });
  el.reset.addEventListener('click', () => {
    inputs.forEach((name) => { el[name].value = ''; });
    state.todayOnly = false;
    el.today.classList.remove('filter-chip--active');
    reload();
  });
  el.prev.addEventListener('click', () => { state.page -= 1; load(); });
  el.next.addEventListener('click', () => { state.page += 1; load(); });

  const markSort = () => table.querySelectorAll('th.sortable').forEach((th) => {
    th.classList.remove('sort-asc', 'sort-desc');
    if (th.dataset.sort === state.sort) th.classList.add(`sort-${state.dir}`);
  });
  table.querySelectorAll('th.sortable').forEach((th) => th.addEventListener('click', () => {
    const key = th.dataset.sort;
    if (state.sort === key) state.dir = state.dir === 'asc' ? 'desc' : 'asc';
    else Object.assign(state, { sort: key, dir: th.dataset.type === 'num' ? 'desc' : 'asc' });
    markSort();
    reload();
  }));

  markSort();
  el.today.classList.toggle('filter-chip--active', state.todayOnly);
  load();
})();
