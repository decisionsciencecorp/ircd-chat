// Client state and the reducer that keeps it current.
//
// reduce(state, action) mutates `state` in place and bumps state.rev so the UI
// can tell something changed. Actions are plain objects produced by the
// controller from IRC lines or user intent.

import { casefold, isChannelName } from './irc.js';
import {
  addHistory,
  addMessage,
  addSystem,
  createLog,
  failLatestOwn,
  failPending,
  reconcileEcho,
} from './messages.js';

export function createState() {
  return {
    rev: 0,
    connection: { status: 'idle', error: null, retryInMs: null },
    self: { nick: null, account: null, away: false, awayMessage: null },
    caps: [],
    isupport: {},
    users: new Map(), // key -> {nick, away, awayMessage, account}
    conversations: new Map(), // key -> conversation
    activeKey: null,
    invites: [], // {id, channel, from}
    directory: { loading: false, items: [], rev: 0 },
    toasts: [], // {id, text, level}
    registeredOnce: false, // true after the first 001 of this sign-in
    seq: 0,
  };
}

function newConversation(name, type) {
  return {
    key: casefold(name),
    name,
    type, // 'channel' | 'dm'
    joined: false,
    topic: '',
    modes: new Set(['n', 't']), // ircd default for new channels until 324 says otherwise
    members: new Map(), // key -> {nick, op}
    namesBuffer: null,
    log: createLog(),
  };
}

export function ensureConversation(state, name, type = isChannelName(name) ? 'channel' : 'dm') {
  const key = casefold(name);
  let c = state.conversations.get(key);
  if (!c) {
    c = newConversation(name, type);
    state.conversations.set(key, c);
  }
  return c;
}

export function getConversation(state, name) {
  return name ? state.conversations.get(casefold(name)) || null : null;
}

export function ensureUser(state, nick) {
  const key = casefold(nick);
  let u = state.users.get(key);
  if (!u) {
    u = { nick, away: false, awayMessage: null, account: null };
    state.users.set(key, u);
  } else if (u.nick !== nick) {
    u.nick = nick; // case change
  }
  return u;
}

export function isSelf(state, nick) {
  return Boolean(nick && state.self.nick && casefold(nick) === casefold(state.self.nick));
}

/**
 * Parse a MODE change string with its arguments, using CHANMODES/PREFIX from ISUPPORT.
 * Returns [{add, mode, param}].
 */
export function parseModeChanges(modeStr, args, isupport = {}) {
  const chanmodes = String(isupport.CHANMODES || 'b,,,nti').split(',');
  const [typeA = '', typeB = '', typeC = ''] = chanmodes;
  const prefixMatch = /^\(([^)]*)\)/.exec(String(isupport.PREFIX || '(o)@'));
  const prefixModes = prefixMatch ? prefixMatch[1] : 'o';
  const out = [];
  let add = true;
  let argi = 0;
  for (const ch of String(modeStr || '')) {
    if (ch === '+') add = true;
    else if (ch === '-') add = false;
    else {
      let param = null;
      const takes =
        typeA.includes(ch) || typeB.includes(ch) || prefixModes.includes(ch) || (add && typeC.includes(ch));
      if (takes && argi < args.length) param = args[argi++];
      out.push({ add, mode: ch, param });
    }
  }
  return out;
}

function toast(state, text, level = 'error') {
  state.seq += 1;
  state.toasts.push({ id: state.seq, text, level });
  if (state.toasts.length > 5) state.toasts.shift();
}

function pickActive(state) {
  if (state.activeKey && state.conversations.has(state.activeKey)) return;
  const chans = channelList(state);
  state.activeKey = chans.length ? chans[0].key : dmList(state)[0]?.key || null;
}

function removeMember(conv, nick) {
  conv.members.delete(casefold(nick));
}

function forEachChannelWith(state, nick, fn) {
  const key = casefold(nick);
  for (const c of state.conversations.values()) {
    if (c.type === 'channel' && c.members.has(key)) fn(c);
  }
}

/** Apply one action. Returns the state. */
export function reduce(state, action) {
  const a = action;
  switch (a.type) {
    case 'connection':
      state.connection = { status: a.status, error: a.error || null, retryInMs: a.retryInMs ?? null };
      if (a.status === 'failed' || a.status === 'idle') state.registeredOnce = false;
      if (a.status === 'disconnected' || a.status === 'reconnecting') {
        for (const c of state.conversations.values()) {
          c.joined = false;
          c.namesBuffer = null;
          failPending(c.log);
        }
      }
      break;

    case 'signedIn':
      state.self = { nick: a.nick, account: a.account, away: false, awayMessage: null };
      break;

    case 'registered':
      state.registeredOnce = true;
      state.self.nick = a.nick;
      state.caps = [...(a.caps || [])];
      state.isupport = { ...(a.isupport || {}) };
      state.self.away = false;
      state.self.awayMessage = null;
      break;

    case 'isupport':
      state.isupport = { ...state.isupport, ...a.tokens };
      break;

    case 'reset': {
      const fresh = createState();
      Object.assign(state, fresh, { rev: state.rev });
      break;
    }

    case 'join': {
      const conv = ensureConversation(state, a.channel, 'channel');
      if (conv.name !== a.channel && isSelf(state, a.nick)) conv.name = a.channel;
      const u = ensureUser(state, a.nick);
      if (a.account) u.account = a.account;
      if (isSelf(state, a.nick)) {
        conv.joined = true;
        conv.members.clear();
        state.invites = state.invites.filter((i) => casefold(i.channel) !== conv.key);
        if (a.focus || !state.activeKey) state.activeKey = conv.key;
      }
      conv.members.set(casefold(a.nick), { nick: a.nick, op: conv.members.get(casefold(a.nick))?.op || false });
      break;
    }

    case 'part': {
      const conv = getConversation(state, a.channel);
      if (!conv) break;
      if (isSelf(state, a.nick)) {
        state.conversations.delete(conv.key);
        if (state.activeKey === conv.key) {
          state.activeKey = null;
          pickActive(state);
        }
      } else {
        removeMember(conv, a.nick);
      }
      break;
    }

    case 'kick': {
      const conv = getConversation(state, a.channel);
      if (!conv) break;
      removeMember(conv, a.nick);
      const why = a.reason && a.reason !== a.by ? ` (${a.reason})` : '';
      if (isSelf(state, a.nick)) {
        conv.joined = false;
        conv.members.clear();
        addSystem(conv.log, `You were removed from ${conv.name} by ${a.by}${why}`, a.time);
      } else {
        addSystem(conv.log, `${a.nick} was removed by ${a.by}${why}`, a.time);
      }
      break;
    }

    case 'quit': {
      forEachChannelWith(state, a.nick, (c) => removeMember(c, a.nick));
      const u = state.users.get(casefold(a.nick));
      if (u) {
        u.away = false;
        u.awayMessage = null;
        u.offline = true;
      }
      break;
    }

    case 'nick': {
      const fromKey = casefold(a.from);
      const toKey = casefold(a.to);
      const u = state.users.get(fromKey) || { nick: a.to, away: false, awayMessage: null, account: null };
      state.users.delete(fromKey);
      u.nick = a.to;
      u.offline = false;
      state.users.set(toKey, u);
      for (const c of state.conversations.values()) {
        const m = c.members.get(fromKey);
        if (m) {
          c.members.delete(fromKey);
          c.members.set(toKey, { ...m, nick: a.to });
        }
      }
      if (isSelf(state, a.from)) state.self.nick = a.to;
      const dm = state.conversations.get(fromKey);
      if (dm && dm.type === 'dm' && !state.conversations.has(toKey)) {
        state.conversations.delete(fromKey);
        dm.key = toKey;
        dm.name = a.to;
        state.conversations.set(toKey, dm);
        if (state.activeKey === fromKey) state.activeKey = toKey;
      }
      break;
    }

    case 'names': {
      const conv = ensureConversation(state, a.channel, 'channel');
      if (!conv.namesBuffer) conv.namesBuffer = new Map();
      for (const n of a.names) {
        ensureUser(state, n.nick);
        conv.namesBuffer.set(casefold(n.nick), { nick: n.nick, op: n.op });
      }
      break;
    }

    case 'namesEnd': {
      const conv = getConversation(state, a.channel);
      if (!conv || !conv.namesBuffer) break;
      conv.members = conv.namesBuffer;
      conv.namesBuffer = null;
      break;
    }

    case 'who': {
      const u = ensureUser(state, a.nick);
      u.away = Boolean(a.away);
      if (!a.away) u.awayMessage = null;
      u.offline = false;
      if (a.channel) {
        const conv = getConversation(state, a.channel);
        if (conv && conv.type === 'channel') {
          const key = casefold(a.nick);
          conv.members.set(key, { nick: a.nick, op: Boolean(a.op) });
        }
      }
      if (isSelf(state, a.nick)) state.self.away = Boolean(a.away);
      break;
    }

    case 'topic': {
      const conv = ensureConversation(state, a.channel, 'channel');
      conv.topic = a.topic || '';
      if (a.by) {
        addSystem(
          conv.log,
          a.topic ? `${a.by} set the topic: ${a.topic}` : `${a.by} cleared the topic`,
          a.time,
        );
      }
      break;
    }

    case 'modeIs': {
      const conv = getConversation(state, a.channel);
      if (!conv) break;
      conv.modes = new Set(String(a.modes || '').replace(/^\+/, '').split('').filter(Boolean));
      break;
    }

    case 'mode': {
      const conv = getConversation(state, a.channel);
      if (!conv) break;
      const prefixMatch = /^\(([^)]*)\)/.exec(String(state.isupport.PREFIX || '(o)@'));
      const prefixModes = prefixMatch ? prefixMatch[1] : 'o';
      const typeA = String(state.isupport.CHANMODES || 'b,,,nti').split(',')[0] || '';
      for (const ch of a.changes) {
        if (prefixModes.includes(ch.mode)) {
          if (!ch.param) continue;
          const key = casefold(ch.param);
          const m = conv.members.get(key);
          if (m && ch.mode === 'o') m.op = ch.add;
        } else if (!typeA.includes(ch.mode)) {
          if (ch.add) conv.modes.add(ch.mode);
          else conv.modes.delete(ch.mode);
        }
      }
      break;
    }

    case 'away': {
      const u = ensureUser(state, a.nick);
      u.away = a.message != null;
      u.awayMessage = a.message ?? null;
      if (isSelf(state, a.nick)) {
        state.self.away = u.away;
        state.self.awayMessage = u.awayMessage;
      }
      break;
    }

    case 'selfAway':
      state.self.away = Boolean(a.away);
      state.self.awayMessage = a.away ? a.message ?? state.self.awayMessage : null;
      if (state.self.nick) {
        const u = ensureUser(state, state.self.nick);
        u.away = state.self.away;
        u.awayMessage = state.self.awayMessage;
      }
      break;

    case 'message': {
      const conv = ensureConversation(state, a.target, a.convType);
      if (a.author && !isChannelName(a.author)) {
        const u = ensureUser(state, a.author);
        u.offline = false;
        if (a.account) u.account = a.account;
      }
      addMessage(conv.log, {
        msgid: a.msgid,
        author: a.author,
        account: a.account,
        text: a.text,
        time: a.time,
        tags: a.tags,
        kind: a.kind || 'privmsg',
      });
      break;
    }

    case 'localEcho': {
      const conv = ensureConversation(state, a.target);
      addMessage(conv.log, {
        id: a.id,
        author: state.self.nick,
        account: state.self.account,
        text: a.text,
        time: a.time,
        pending: a.pending,
      });
      break;
    }

    case 'echo': {
      const conv = ensureConversation(state, a.target);
      const hit = reconcileEcho(conv.log, {
        text: a.text,
        msgid: a.msgid,
        time: a.time,
        tags: a.tags,
        account: a.account,
      });
      if (!hit) {
        addMessage(conv.log, {
          msgid: a.msgid,
          author: state.self.nick,
          account: a.account,
          text: a.text,
          time: a.time,
          tags: a.tags,
          kind: a.kind || 'privmsg',
        });
      }
      break;
    }

    case 'sendFailed': {
      const conv = getConversation(state, a.target);
      if (!conv) break;
      if (!failPending(conv.log, { oldestOnly: true }) && state.self.nick) {
        failLatestOwn(conv.log, state.self.nick, (a.time || 0) - 60_000);
      }
      if (a.reason) addSystem(conv.log, a.reason, a.time);
      break;
    }

    case 'history': {
      const conv = getConversation(state, a.target);
      if (!conv) break;
      if (a.ok) {
        addHistory(conv.log, a.messages);
        // A short page means the server has nothing older.
        if (a.messages.length < a.limit) conv.log.reachedStart = true;
      } else if (a.kind === 'before') {
        conv.log.reachedStart = true; // do not retry a failing page forever
      }
      conv.log.loadingOlder = false;
      conv.log.rev++;
      break;
    }

    case 'historyLoading': {
      const conv = getConversation(state, a.target);
      if (conv) {
        conv.log.loadingOlder = true;
        conv.log.rev++;
      }
      break;
    }

    case 'system': {
      const conv = getConversation(state, a.target);
      if (conv) addSystem(conv.log, a.text, a.time);
      else toast(state, a.text, a.level || 'info');
      break;
    }

    case 'openDm': {
      const conv = ensureConversation(state, a.nick, 'dm');
      ensureUser(state, a.nick);
      if (a.focus !== false) state.activeKey = conv.key;
      break;
    }

    case 'closeConversation': {
      state.conversations.delete(casefold(a.name));
      if (state.activeKey === casefold(a.name)) {
        state.activeKey = null;
        pickActive(state);
      }
      break;
    }

    case 'setActive':
      if (state.conversations.has(casefold(a.name))) state.activeKey = casefold(a.name);
      break;

    case 'invite': {
      const exists = state.invites.some((i) => casefold(i.channel) === casefold(a.channel));
      if (!exists) {
        state.seq += 1;
        state.invites.push({ id: state.seq, channel: a.channel, from: a.from });
      }
      break;
    }

    case 'dismissInvite':
      state.invites = state.invites.filter((i) => i.id !== a.id);
      break;

    case 'listStart':
      state.directory = { loading: true, items: [], rev: state.directory.rev + 1 };
      break;

    case 'listItem':
      state.directory.items.push({ channel: a.channel, users: a.users, topic: a.topic });
      break;

    case 'listEnd':
      state.directory.loading = false;
      state.directory.items.sort((x, y) => casefold(x.channel).localeCompare(casefold(y.channel)));
      state.directory.rev += 1;
      break;

    case 'toast':
      toast(state, a.text, a.level || 'error');
      break;

    case 'dismissToast':
      state.toasts = state.toasts.filter((t) => t.id !== a.id);
      break;

    default:
      throw new Error(`unknown action ${a.type}`);
  }
  state.rev += 1;
  return state;
}

// ---------------------------------------------------------------- selectors

export function channelList(state) {
  return [...state.conversations.values()]
    .filter((c) => c.type === 'channel')
    .sort((a, b) => a.key.localeCompare(b.key));
}

export function dmList(state) {
  return [...state.conversations.values()]
    .filter((c) => c.type === 'dm')
    .sort((a, b) => a.key.localeCompare(b.key));
}

export function activeConversation(state) {
  return state.activeKey ? state.conversations.get(state.activeKey) || null : null;
}

/** Members sorted: ops first, then by nick. Each entry carries the user's away state. */
export function memberList(state, conv) {
  if (!conv) return [];
  if (conv.type === 'dm') {
    const self = state.self.nick ? [state.self.nick] : [];
    return [...self, conv.name].map((nick) => {
      const u = state.users.get(casefold(nick));
      return { nick, op: false, away: Boolean(u?.away), awayMessage: u?.awayMessage || null };
    });
  }
  return [...conv.members.values()]
    .map((m) => {
      const u = state.users.get(casefold(m.nick));
      return { nick: m.nick, op: m.op, away: Boolean(u?.away), awayMessage: u?.awayMessage || null };
    })
    .sort((x, y) => (x.op === y.op ? casefold(x.nick).localeCompare(casefold(y.nick)) : x.op ? -1 : 1));
}

export function userAway(state, nick) {
  return Boolean(state.users.get(casefold(nick))?.away);
}

export function isOp(state, conv) {
  if (!conv || conv.type !== 'channel' || !state.self.nick) return false;
  return Boolean(conv.members.get(casefold(state.self.nick))?.op);
}

/** True when the signed-in user may change the topic (op, or channel is -t). */
export function canEditTopic(state, conv) {
  if (!conv || conv.type !== 'channel' || !conv.joined) return false;
  return isOp(state, conv) || !conv.modes.has('t');
}
