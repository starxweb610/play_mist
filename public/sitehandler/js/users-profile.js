/* ─── users-profile.js – player profile popup ───────────────────────────────
 * Opens from a player's name or picture: username, display name, picture,
 * About, and their followers and following lists.
 * ─────────────────────────────────────────────────────────────────────────── */
(function () {
  const modal = document.getElementById('profileModal');
  const body = document.getElementById('profileBody');
  if (!modal || !body) return;

  // Bumped whenever the popup shows something else, so a late answer is dropped.
  let view = 0;
  let opener = null;

  const node = (tag, className, text) => {
    const n = document.createElement(tag);
    if (className) n.className = className;
    if (text !== undefined) n.textContent = text;
    return n;
  };

  function avatar(user, className) {
    const box = node('div', `admin-avatar-player ${className}`, user.username.charAt(0).toUpperCase());
    if (user.avatar) {
      const img = node('img');
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.onerror = () => img.remove();
      img.src = user.avatar;
      box.appendChild(img);
    }
    return box;
  }

  async function getJson(url) {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (res.redirected) { window.location.reload(); throw new Error('Please log in again.'); }
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed.');
    return data;
  }

  async function show(id) {
    const current = ++view;
    body.replaceChildren(node('p', 'modal-subtext', 'Loading…'));
    modal.classList.add('is-open');

    let data;
    try {
      data = await getJson(`/sitehandler/users/${id}/profile`);
    } catch (err) {
      if (current === view) body.replaceChildren(node('p', 'modal-subtext', err.message));
      return;
    }
    if (current !== view) return;
    const { user } = data;

    const head = node('div', 'profile-head');
    const names = node('div');
    names.append(
      node('div', 'profile-display', user.display_name || 'No display name'),
      node('div', 'text-dim text-sm', `@${user.username}`),
      node('span', `badge ${user.is_active ? 'badge--active' : 'badge--inactive'}`, user.is_active ? 'Active' : 'Inactive'),
    );
    head.append(avatar(user, 'profile-avatar'), names);

    const about = node('div', 'profile-about');
    about.append(node('div', 'profile-label', 'About'), node('p', user.bio ? '' : 'text-dim', user.bio || 'Nothing written yet.'));

    const tabs = node('div', 'profile-tabs');
    const list = node('div', 'profile-list');
    const buttons = [['followers', 'Followers'], ['following', 'Following']].map(([type, label]) => {
      const button = node('button', 'profile-tab', `${label} (${data[type]})`);
      button.type = 'button';
      button.addEventListener('click', () => {
        buttons.forEach((b) => b.classList.toggle('is-active', b === button));
        list.replaceChildren();
        loadConnections(user.id, type, 1, list, current);
      });
      return button;
    });
    tabs.append(...buttons);
    body.replaceChildren(head, about, tabs, list);
    buttons[0].click();
  }

  async function loadConnections(id, type, page, list, current) {
    const status = node('p', 'modal-subtext', 'Loading…');
    list.appendChild(status);
    // A tab switch empties the list, which detaches this request's placeholder.
    const stale = () => current !== view || !status.isConnected;

    let data;
    try {
      data = await getJson(`/sitehandler/users/${id}/connections?type=${type}&page=${page}`);
    } catch (err) {
      if (!stale()) status.textContent = err.message;
      return;
    }
    if (stale()) return;
    status.remove();

    if (!data.users.length && page === 1) {
      list.appendChild(node('p', 'modal-subtext', type === 'followers' ? 'No followers yet.' : 'Not following anyone.'));
      return;
    }
    data.users.forEach((person) => {
      const item = node('button', 'player-link profile-person');
      item.type = 'button';
      item.dataset.profile = person.id;
      const names = node('span');
      names.append(node('span', 'fw-600', `@${person.username}`));
      if (person.display_name) names.append(node('span', 'player-link-name', person.display_name));
      item.append(avatar(person, 'admin-avatar-sm'), names);
      if (!person.is_active) item.append(node('span', 'badge badge--inactive', 'Inactive'));
      list.appendChild(item);
    });
    if (data.more) {
      const more = node('button', 'pager-btn profile-more', 'Load more');
      more.type = 'button';
      more.addEventListener('click', () => {
        more.remove();
        loadConnections(id, type, page + 1, list, current);
      });
      list.appendChild(more);
    }
  }

  function close() {
    view += 1;
    modal.classList.remove('is-open');
    if (opener?.isConnected) opener.focus();
  }

  document.addEventListener('click', (e) => {
    const trigger = e.target.closest('[data-profile]');
    if (!trigger) return;
    if (!modal.contains(trigger)) opener = trigger;
    show(Number(trigger.dataset.profile));
  });
  document.getElementById('profileClose').addEventListener('click', close);
  modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && modal.classList.contains('is-open')) close(); });
})();
