export function installTaskUi($, perform) {
  let lastRender = '';
  let lastAccessRender = '';
  function actionButton(label, message, style = 'secondary', confirmation) {
    const button = document.createElement('button'); button.type = 'button'; button.className = style; button.textContent = label;
    button.addEventListener('click', async event => {
      // A double click must not approve the next request as it moves into place.
      if (confirmation && event.detail > 1) return;
      button.disabled = true;
      if (await perform(message) && confirmation) {
        $('access-result').textContent = confirmation;
        $('access-result').hidden = false;
      }
      button.disabled = false;
    });
    return button;
  }
  function accessCard(origin, description) {
    const card = document.createElement('div'); card.className = 'task site-card';
    const heading = document.createElement('strong'); heading.textContent = origin;
    const detail = document.createElement('p'); detail.textContent = description;
    const actions = document.createElement('div'); actions.className = 'actions'; card.append(heading, detail, actions);
    return { card, actions };
  }
  function requestCard({ origin, sessionId, capability, taskName }) {
    const debug = capability === 'debug';
    const common = { origin, sessionId, capability };
    const card = document.createElement('article');
    card.className = 'task site-card request';
    const title = document.createElement('h2');
    title.textContent = debug ? 'Allow debugging?' : 'Allow website access?';
    const site = document.createElement('strong');
    site.textContent = origin;
    const task = document.createElement('p');
    const name = document.createElement('bdi');
    name.textContent = taskName;
    task.append('Task: ', name);
    const explanation = document.createElement('p');
    explanation.textContent = debug
      ? 'Debugging can expose sensitive activity. CPU profiles can include other pages sharing this renderer. Use an isolated profile for sensitive work.'
      : 'The agent can read and act on this site using your sign-in. It must retry the action after approval.';

    const actions = document.createElement('div');
    actions.className = 'actions';
    const kind = debug ? 'Debugging' : 'Access';
    actions.append(
      actionButton('Allow for this task', { type: 'access.grant', ...common, scope: 'once' }, '',
        `${kind} allowed for this task on ${origin}. The agent can now retry.`),
      actionButton('Always block', { type: 'access.block', ...common }, 'danger', `${kind} blocked on ${origin}.`),
    );
    const more = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'Allow for future tasks';
    more.append(summary, actionButton('Always allow', { type: 'access.grant', ...common, scope: 'always' },
      'secondary', `${kind} allowed on ${origin} for this and future tasks.`));
    card.append(title, site, task, explanation, actions, more);
    return card;
  }
  function renderAccess(state) {
    const access = state.access;
    if (!access) return;
    $('allow-all-sites').checked = access.allowAll;
    $('access-warning').textContent = access.warning || ''; $('access-warning').hidden = !access.warning;
    const next = JSON.stringify([access, state.sessions.map(session => [session.sessionId, session.name])]);
    if (next === lastAccessRender) return; lastAccessRender = next;
    $('access-requests').replaceChildren(); $('saved-sites').replaceChildren(); $('temporary-sites').replaceChildren();
    $('access-result').hidden = true;
    $('sites-empty').hidden = access.sites.length > 0;
    $('temporary-title').hidden = !access.once.length;
    for (const pending of access.pending) $('access-requests').append(requestCard(pending));
    for (const site of access.sites) {
      const ordinary = { allow: 'Allowed', block: 'Blocked', ask: 'Ask first' }[site.ordinary];
      const debug = { allow: 'allowed', block: 'blocked', ask: 'ask first' }[site.debug];
      const { card, actions } = accessCard(site.origin, `Browser access: ${ordinary}. Debugging: ${debug}.`);
      if (site.ordinary !== 'allow') actions.append(actionButton('Allow browsing', { type: 'access.grant', origin: site.origin, scope: 'always', capability: 'ordinary' }));
      if (site.ordinary !== 'block') actions.append(actionButton('Block site', { type: 'access.block', origin: site.origin }, 'danger'));
      if (site.ordinary !== 'ask' || site.debug !== 'ask') actions.append(actionButton('Revoke access', { type: 'access.revoke', origin: site.origin }, 'danger'));
      if (site.ordinary === 'allow' && site.debug !== 'allow') actions.append(actionButton('Allow debugging', { type: 'access.grant', origin: site.origin, scope: 'always', capability: 'debug' }));
      if (site.debug === 'allow') actions.append(actionButton('Revoke debugging', { type: 'access.revoke', origin: site.origin, capability: 'debug' }, 'danger'));
      actions.append(actionButton('Remove from list', { type: 'access.forget', origin: site.origin }));
      $('saved-sites').append(card);
    }
    const temporary = new Map();
    for (const grant of access.once) {
      const entry = temporary.get(grant.origin) || new Set();
      const task = state.sessions.find(session => session.sessionId === grant.sessionId)?.name || 'Browser task';
      entry.add(`${task} (${grant.capability === 'debug' ? 'debugging' : 'browsing'})`); temporary.set(grant.origin, entry);
    }
    for (const [origin, tasks] of temporary) {
      const { card, actions } = accessCard(origin, [...tasks].join('; '));
      actions.append(actionButton('Revoke access', { type: 'access.revoke', origin }, 'danger')); $('temporary-sites').append(card);
    }
  }
  $('stop-all').addEventListener('click', () => perform({ type: 'stop' }));
  $('site-form').addEventListener('submit', async event => {
    event.preventDefault(); await perform({ type: 'access.grant', origin: $('site-origin').value.trim(), capability: 'ordinary', scope: 'always' });
  });
  $('block-origin').addEventListener('click', () => perform({ type: 'access.block', origin: $('site-origin').value.trim() }));
  $('allow-all-sites').addEventListener('change', () => perform({ type: 'access.allowAll', enabled: $('allow-all-sites').checked }));
  return function renderTasks(state) {
    $('stop-all').disabled = !state.sessions.length;
    renderAccess(state);
    const next = JSON.stringify(state.sessions); if (next === lastRender) return; lastRender = next;
    $('sessions').replaceChildren();
    if (!state.sessions.length) { const empty = document.createElement('p'); empty.className = 'hint'; empty.textContent = 'No active tasks. Agents open or reuse the tabs they need.'; $('sessions').append(empty); }
    for (const session of state.sessions) {
      const card = document.createElement('div'); card.className = 'task';
      const name = document.createElement('strong'); name.textContent = session.name;
      const info = document.createElement('p'); info.textContent = `${session.tabs.length} ${session.tabs.length === 1 ? 'tab' : 'tabs'}`;
      const actions = document.createElement('div'); actions.className = 'actions';
      for (const [label, type] of [['Show', 'show'], ['Stop', 'stop']]) {
        const button = document.createElement('button'); button.type = 'button'; button.className = type === 'stop' ? 'danger' : 'secondary'; button.textContent = label;
        button.disabled = type === 'show' && !session.tabs.length;
        button.addEventListener('click', () => perform({ type, sessionId: session.sessionId })); actions.append(button);
      }
      card.append(name, info, actions); $('sessions').append(card);
    }
  };
}
