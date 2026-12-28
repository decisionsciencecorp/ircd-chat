// Browser entry point. Wires the core controller to the DOM. Keep logic in
// core/; this file only renders state and forwards user intent.

import { createClient } from '../core/client.js';
import { normalizeConfig } from '../core/config.js';
import { casefold } from '../core/irc.js';
import {
  activeConversation,
  canEditTopic,
  channelList,
  dmList,
  memberList,
  userAway,
} from '../core/state.js';
import { createComposer } from './composer.js';
import { $, clear, h, setText } from './dom.js';
import { renderMessages } from './messages-view.js';

const NARROW = window.matchMedia('(max-width: 768px)');

function safeStorage() {
  try {
    const k = '__ircd_chat_probe__';
    window.localStorage.setItem(k, '1');
    window.localStorage.removeItem(k);
    return window.localStorage;
  } catch {
    return null;
  }
}

async function loadConfig() {
  try {
    const res = await fetch('/config.json', { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return normalizeConfig(await res.json());
  } catch (e) {
    console.warn('config.json unavailable, using defaults:', e.message);
    return normalizeConfig({});
  }
}

async function main() {
  const config = await loadConfig();
  const client = createClient({
    config,
    location: window.location,
    createSocket: (url, protocols) => new WebSocket(url, protocols),
    storage: safeStorage(),
  });
  const { state } = client;

  // ---------------------------------------------------------------- view state
  const ui = {
    sidebarMode: 'home', // 'home' | 'dms'
    membersOpen: !NARROW.matches,
    drawerOpen: false,
    renderedKey: null,
    renderedRev: -1,
    renderedSelf: null,
    renderedLoading: null,
    renderedCanOlder: null,
    toastTimers: new Map(),
    unseenMention: false,
  };

  document.title = config.workspace;
  setText($('login-workspace'), config.workspace);
  setText($('workspace-name'), config.workspace);

  // ---------------------------------------------------------------- login
  const loginForm = $('login-form');
  const accountInput = $('login-account');
  const passwordInput = $('login-password');
  loginForm.addEventListener('submit', (e) => {
    e.preventDefault();
    const password = passwordInput.value;
    // Do not leave the password sitting in the DOM.
    passwordInput.value = '';
    client.signIn(accountInput.value, password);
  });

  // ---------------------------------------------------------------- shell controls
  const app = $('app');
  function setDrawer(open) {
    ui.drawerOpen = open;
    app.classList.toggle('drawer-open', open);
    $('scrim').hidden = !(open && NARROW.matches);
    $('drawer-toggle').setAttribute('aria-expanded', String(open));
  }
  $('drawer-toggle').addEventListener('click', () => setDrawer(!ui.drawerOpen));
  $('scrim').addEventListener('click', () => setDrawer(false));
  NARROW.addEventListener('change', () => {
    setDrawer(false);
    ui.membersOpen = !NARROW.matches;
    schedule();
  });

  function setMode(mode) {
    ui.sidebarMode = mode;
    app.classList.toggle('mode-dms', mode === 'dms');
    $('rail-home').classList.toggle('active', mode === 'home');
    $('rail-dms').classList.toggle('active', mode === 'dms');
  }
  $('rail-home').addEventListener('click', () => setMode('home'));
  $('rail-dms').addEventListener('click', () => setMode('dms'));

  function selectConversation(name) {
    client.setActive(name);
    if (NARROW.matches) setDrawer(false);
    composer.focus();
  }

  // User menu / away
  const userMenu = $('user-menu');
  $('user-menu-button').addEventListener('click', () => {
    userMenu.hidden = !userMenu.hidden;
    $('user-menu-button').setAttribute('aria-expanded', String(!userMenu.hidden));
    if (!userMenu.hidden) $('away-message').focus();
  });
  document.addEventListener('click', (e) => {
    if (!userMenu.hidden && !userMenu.contains(e.target) && !$('user-menu-button').contains(e.target)) {
      userMenu.hidden = true;
    }
  });
  $('away-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (state.self.away) client.setAway(null);
    else client.setAway($('away-message').value || 'Away');
    userMenu.hidden = true;
  });
  $('sign-out').addEventListener('click', () => {
    userMenu.hidden = true;
    client.signOut();
  });

  // Members panel
  $('member-count').addEventListener('click', () => {
    ui.membersOpen = !ui.membersOpen;
    schedule();
  });
  $('members-close').addEventListener('click', () => {
    ui.membersOpen = false;
    schedule();
  });

  // Dialogs
  function wireDialog(dialog) {
    for (const b of dialog.querySelectorAll('[data-close]')) b.addEventListener('click', () => dialog.close());
  }
  for (const id of ['create-dialog', 'invite-dialog', 'dm-dialog', 'topic-dialog']) wireDialog($(id));

  $('create-channel').addEventListener('click', () => {
    $('create-name').value = '';
    $('create-private').checked = false;
    $('create-dialog').showModal();
  });
  $('create-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = client.createChannel($('create-name').value, { isPrivate: $('create-private').checked });
    if (name) {
      $('create-dialog').close();
      if (NARROW.matches) setDrawer(false);
    }
  });

  $('new-dm').addEventListener('click', () => {
    $('dm-nick').value = '';
    $('dm-dialog').showModal();
  });
  $('dm-form').addEventListener('submit', (e) => {
    e.preventDefault();
    if (client.openDm($('dm-nick').value)) {
      $('dm-dialog').close();
      if (NARROW.matches) setDrawer(false);
      composer.focus();
    }
  });

  $('invite-button').addEventListener('click', () => {
    const conv = activeConversation(state);
    if (!conv) return;
    setText($('invite-title'), `Invite to ${conv.name}`);
    $('invite-nick').value = '';
    $('invite-dialog').showModal();
  });
  $('invite-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const conv = activeConversation(state);
    if (conv && client.invite($('invite-nick').value, conv.name)) $('invite-dialog').close();
  });

  $('conversation-topic').addEventListener('click', () => {
    const conv = activeConversation(state);
    if (!conv || !canEditTopic(state, conv)) return;
    $('topic-input').value = conv.topic || '';
    $('topic-dialog').showModal();
  });
  $('topic-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const conv = activeConversation(state);
    if (conv) client.setTopic(conv.name, $('topic-input').value);
    $('topic-dialog').close();
  });

  $('leave-channel').addEventListener('click', () => {
    const conv = activeConversation(state);
    if (conv) client.leave(conv.name);
  });

  const browseDialog = $('browse-dialog');
  $('browse-channels').addEventListener('click', () => {
    $('browse-filter').value = '';
    client.listChannels();
    browseDialog.showModal();
    renderDirectory();
  });
  $('browse-filter').addEventListener('input', () => renderDirectory());

  // Message list: load older history near the top.
  const list = $('message-list');
  list.addEventListener('scroll', () => {
    if (list.scrollTop < 80) {
      const conv = activeConversation(state);
      if (conv) client.loadOlder(conv.name);
    }
  });

  const composer = createComposer({
    form: $('composer'),
    input: $('composer-input'),
    list: $('mention-suggestions'),
    getCandidates: () => {
      const conv = activeConversation(state);
      const self = state.self.nick ? casefold(state.self.nick) : null;
      return memberList(state, conv)
        .map((m) => m.nick)
        .filter((n) => casefold(n) !== self);
    },
    onSend: (text) => {
      const conv = activeConversation(state);
      if (!conv) return false;
      return client.sendMessage(conv.name, text) > 0;
    },
  });

  // Mentions: flag the tab title when hidden.
  client.subscribe((_s, ev) => {
    if (ev.type === 'mention' && document.hidden) {
      ui.unseenMention = true;
      document.title = `● ${config.workspace}`;
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && ui.unseenMention) {
      ui.unseenMention = false;
      document.title = config.workspace;
    }
  });

  // ---------------------------------------------------------------- rendering
  let frame = null;
  function schedule() {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      render();
    });
  }
  client.subscribe((_s, ev) => {
    if (ev.type === 'change') schedule();
  });

  function presenceClass(nick) {
    const u = state.users.get(casefold(nick));
    if (u?.offline) return 'presence offline';
    return u?.away ? 'presence away' : 'presence';
  }

  function renderLogin() {
    const status = state.connection.status;
    const busy = ['connecting', 'authenticating', 'registering'].includes(status);
    const err = status === 'failed' ? state.connection.error : null;
    $('login-error').hidden = !err;
    setText($('login-error'), err || '');
    $('login-status').hidden = !busy;
    setText($('login-status'), busy ? 'Signing in…' : '');
    $('login-submit').disabled = busy;
  }

  function renderSidebar() {
    const active = state.activeKey;
    const chans = channelList(state);
    const chanList = $('channel-list');
    clear(chanList);
    for (const c of chans) {
      const isPrivate = c.modes.has('i');
      chanList.appendChild(
        h(
          'li',
          {},
          h(
            'button',
            {
              class: `side-item${c.key === active ? ' active' : ''}${c.joined ? '' : ' dim'}`,
              dataset: { testid: 'channel-item', channel: c.name, private: String(isPrivate) },
              'aria-current': c.key === active ? 'page' : null,
              onclick: () => selectConversation(c.name),
            },
            h('span', { class: 'hash', 'aria-hidden': 'true' }, '#'),
            h('span', { class: 'name' }, c.name.replace(/^#/, '')),
            isPrivate ? h('span', { class: 'lock', dataset: { testid: 'channel-lock' }, title: 'Private' }, '🔒') : null,
          ),
        ),
      );
    }
    const dms = $('dm-list');
    clear(dms);
    for (const d of dmList(state)) {
      const away = userAway(state, d.name);
      dms.appendChild(
        h(
          'li',
          {},
          h(
            'button',
            {
              class: `side-item${d.key === active ? ' active' : ''}`,
              dataset: { testid: 'dm-item', nick: d.name, away: String(away) },
              'aria-current': d.key === active ? 'page' : null,
              onclick: () => selectConversation(d.name),
            },
            h('span', { class: presenceClass(d.name), dataset: { testid: 'dm-presence' }, 'aria-label': away ? 'away' : 'active' }),
            h('span', { class: 'name' }, d.name),
          ),
        ),
      );
    }
    setText($('self-user'), state.self.nick || '');
    $('self-presence').className = state.self.away ? 'presence away' : 'presence';
    $('self-presence').dataset.away = String(state.self.away);
    setText($('self-status'), state.self.away ? state.self.awayMessage || 'Away' : '');
    setText($('away-toggle'), state.self.away ? 'Set yourself active' : 'Set yourself away');
    $('away-message').hidden = state.self.away;
  }

  function renderHeader(conv) {
    const isChan = conv?.type === 'channel';
    setText($('conversation-title'), conv ? conv.name : '');
    $('lock-icon').hidden = !(isChan && conv.modes.has('i'));
    const topicEl = $('conversation-topic');
    const editable = isChan && canEditTopic(state, conv);
    let topicText = '';
    if (isChan) topicText = conv.topic || (editable ? 'Add a topic' : '');
    else if (conv) topicText = userAway(state, conv.name) ? `Away: ${state.users.get(casefold(conv.name))?.awayMessage || ''}` : 'Direct message';
    setText(topicEl, topicText);
    topicEl.classList.toggle('editable', editable);
    topicEl.disabled = !editable;
    topicEl.title = editable ? 'Edit topic' : topicText;
    $('invite-button').hidden = !(isChan && conv.joined);
    $('leave-channel').hidden = !conv;
    setText($('leave-channel'), isChan ? 'Leave' : 'Close');
    $('member-count').hidden = !conv;
    const members = memberList(state, conv);
    setText($('member-count-n'), String(members.length));
    $('member-count').setAttribute('aria-expanded', String(ui.membersOpen));
    $('member-count').title = `${members.length} members`;
  }

  function renderMembers(conv) {
    const panel = $('member-panel');
    panel.hidden = !(conv && ui.membersOpen);
    if (panel.hidden) return;
    const ul = $('member-list');
    clear(ul);
    const selfKey = state.self.nick ? casefold(state.self.nick) : null;
    for (const m of memberList(state, conv)) {
      const isSelfMember = casefold(m.nick) === selfKey;
      ul.appendChild(
        h(
          'li',
          {},
          h(
            'button',
            {
              class: 'member',
              dataset: { testid: 'member-item', nick: m.nick, away: String(m.away), op: String(m.op) },
              title: isSelfMember ? 'You' : `Message ${m.nick}`,
              onclick: () => {
                if (isSelfMember) return;
                client.openDm(m.nick);
                if (NARROW.matches) ui.membersOpen = false;
                composer.focus();
              },
            },
            h('span', { class: m.away ? 'presence away' : 'presence', dataset: { testid: 'member-presence' } }),
            h('span', { class: 'member-name' }, m.nick, isSelfMember ? ' (you)' : ''),
            m.away && m.awayMessage ? h('span', { class: 'away-text' }, m.awayMessage) : null,
            m.op ? h('span', { class: 'badge', title: 'Channel operator' }, 'op') : null,
          ),
        ),
      );
    }
  }

  function historyTop(conv) {
    if (!conv || conv.type !== 'channel') return null;
    if (conv.log.loadingOlder) return h('div', { class: 'history-top', dataset: { testid: 'history-loading' } }, 'Loading older messages…');
    if (client.canLoadOlder(conv.name)) {
      return h(
        'div',
        { class: 'history-top' },
        h('button', { class: 'btn btn-small', dataset: { testid: 'load-older' }, onclick: () => client.loadOlder(conv.name) }, 'Load older messages'),
      );
    }
    if (conv.log.reachedStart) {
      return h('div', { class: 'history-top', dataset: { testid: 'history-start' } }, `This is the beginning of ${conv.name}.`);
    }
    return null;
  }

  function renderConversation(conv) {
    $('empty-state').hidden = Boolean(conv);
    list.hidden = !conv;
    composer.setEnabled(Boolean(conv) && client.isReady());
    composer.setPlaceholder(conv ? `Message ${conv.name}` : 'Message');
    if (!conv) {
      ui.renderedKey = null;
      return;
    }
    const canOlder = client.canLoadOlder(conv.name);
    const same = ui.renderedKey === conv.key;
    if (
      same &&
      ui.renderedRev === conv.log.rev &&
      ui.renderedSelf === state.self.nick &&
      ui.renderedLoading === conv.log.loadingOlder &&
      ui.renderedCanOlder === canOlder
    ) {
      return;
    }
    const prevHeight = list.scrollHeight;
    const prevTop = list.scrollTop;
    const atBottom = prevHeight - prevTop - list.clientHeight < 48;
    const prevFirst = list.querySelector('[data-testid="message"]')?.dataset.id || null;

    renderMessages(list, conv.log, { selfNick: state.self.nick, now: Date.now(), top: historyTop(conv) });

    const first = list.querySelector('[data-testid="message"]')?.dataset.id || null;
    if (!same) {
      list.scrollTop = list.scrollHeight;
    } else if (prevFirst && first !== prevFirst) {
      // Older messages were prepended: keep the same messages in view.
      list.scrollTop = prevTop + (list.scrollHeight - prevHeight);
    } else if (atBottom) {
      list.scrollTop = list.scrollHeight;
    } else {
      list.scrollTop = prevTop;
    }
    ui.renderedKey = conv.key;
    ui.renderedRev = conv.log.rev;
    ui.renderedSelf = state.self.nick;
    ui.renderedLoading = conv.log.loadingOlder;
    ui.renderedCanOlder = canOlder;

    // If the history does not fill the view, keep paging back.
    if (canOlder && !conv.log.loadingOlder && list.scrollHeight <= list.clientHeight + 8) {
      client.loadOlder(conv.name);
    }
  }

  function renderInvites() {
    const box = $('invites');
    clear(box);
    for (const inv of state.invites) {
      box.appendChild(
        h(
          'div',
          { class: 'invite', dataset: { testid: 'invite-notice', channel: inv.channel } },
          h('span', { class: 'invite-text' }, `${inv.from || 'Someone'} invited you to ${inv.channel}`),
          h('button', { class: 'btn btn-small btn-primary', dataset: { testid: 'invite-accept' }, onclick: () => client.acceptInvite(inv.id) }, 'Join'),
          h('button', { class: 'btn btn-small', dataset: { testid: 'invite-dismiss' }, onclick: () => client.dismissInvite(inv.id) }, 'Dismiss'),
        ),
      );
    }
  }

  function renderStatus() {
    const bar = $('status-bar');
    const s = state.connection.status;
    if (s === 'reconnecting') {
      const secs = state.connection.retryInMs ? Math.ceil(state.connection.retryInMs / 1000) : null;
      setText(bar, secs ? `Connection lost. Reconnecting in about ${secs}s…` : 'Connection lost. Reconnecting…');
      bar.hidden = false;
    } else if (s === 'authenticating' || s === 'registering' || s === 'connecting') {
      setText(bar, 'Reconnecting…');
      bar.hidden = false;
    } else {
      bar.hidden = true;
    }
  }

  function renderToasts() {
    const box = $('toasts');
    clear(box);
    for (const t of state.toasts) {
      if (!ui.toastTimers.has(t.id)) {
        ui.toastTimers.set(t.id, setTimeout(() => {
          ui.toastTimers.delete(t.id);
          client.dismissToast(t.id);
        }, 8000));
      }
      box.appendChild(
        h(
          'div',
          { class: `toast ${t.level}`, role: t.level === 'error' ? 'alert' : 'status', dataset: { testid: 'toast', level: t.level } },
          h('span', { class: 'toast-text' }, t.text),
          h('button', { class: 'icon-btn', 'aria-label': 'Dismiss', onclick: () => client.dismissToast(t.id) }, '×'),
        ),
      );
    }
  }

  function renderDirectory() {
    if (!browseDialog.open) return;
    const filter = casefold($('browse-filter').value.trim());
    const ul = $('browse-list');
    clear(ul);
    const items = state.directory.items.filter(
      (i) => !filter || casefold(i.channel).includes(filter) || casefold(i.topic).includes(filter),
    );
    setText(
      $('browse-status'),
      state.directory.loading ? 'Loading channels…' : items.length ? `${items.length} channel${items.length === 1 ? '' : 's'}` : 'No channels found.',
    );
    for (const item of items) {
      const conv = state.conversations.get(casefold(item.channel));
      const joined = Boolean(conv && conv.joined);
      ul.appendChild(
        h(
          'li',
          { class: 'browse-item', dataset: { testid: 'browse-item', channel: item.channel } },
          h(
            'div',
            { class: 'browse-info' },
            h('div', { class: 'browse-name' }, item.channel, h('span', { class: 'muted' }, ` · ${item.users} member${item.users === 1 ? '' : 's'}`)),
            item.topic ? h('div', { class: 'browse-topic' }, item.topic) : null,
          ),
          h(
            'button',
            {
              type: 'button',
              class: joined ? 'btn btn-small' : 'btn btn-small btn-primary',
              dataset: { testid: 'browse-join' },
              onclick: () => {
                client.join(item.channel, { focus: true });
                browseDialog.close();
                if (NARROW.matches) setDrawer(false);
              },
            },
            joined ? 'View' : 'Join',
          ),
        ),
      );
    }
  }

  function render() {
    const signedIn = state.registeredOnce;
    $('login').hidden = signedIn;
    app.hidden = !signedIn;
    if (!signedIn) {
      ui.renderedKey = null;
      renderLogin();
      if (state.connection.status === 'failed' || state.connection.status === 'idle') {
        if (!accountInput.value && state.self.account) accountInput.value = state.self.account;
      }
      renderToasts();
      return;
    }
    const conv = activeConversation(state);
    renderSidebar();
    renderHeader(conv);
    renderMembers(conv);
    renderInvites();
    renderStatus();
    renderConversation(conv);
    renderToasts();
    renderDirectory();
  }

  setMode('home');
  render();
  accountInput.focus();
  window.__chat = { ready: true }; // e2e probe: app booted (no state or secrets exposed)
}

main().catch((e) => {
  console.error('chat failed to start', e);
});
