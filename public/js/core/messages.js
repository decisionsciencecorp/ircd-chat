// Per-conversation message log.
//
// Messages are plain objects so later slices can attach threads, reactions,
// and edits without changing the store:
//   {id, msgid, author, account, text, time, tags, pending, failed, kind}
// kind: 'privmsg' | 'action' | 'notice' | 'system'

let seq = 0;

/** Make a message object with defaults. */
export function makeMessage(fields) {
  seq += 1;
  return {
    id: fields.id || `m${seq}`,
    msgid: fields.msgid || null,
    author: fields.author || null,
    account: fields.account || null,
    text: fields.text == null ? '' : String(fields.text),
    time: Number.isFinite(fields.time) ? fields.time : 0,
    tags: fields.tags || {},
    pending: Boolean(fields.pending),
    failed: Boolean(fields.failed),
    kind: fields.kind || 'privmsg',
  };
}

export function createLog() {
  return { items: [], byMsgid: new Map(), rev: 0, reachedStart: false, loadingOlder: false };
}

/** Window for matching a msgid-less local message to its history copy. */
export const MERGE_WINDOW_MS = 2 * 60 * 1000;

/** Numeric part of an ircd history msgid ("dsc123" -> 123), else null. */
export function historySeq(msgid) {
  const m = /^dsc(\d+)$/.exec(msgid || '');
  return m ? Number(m[1]) : null;
}

/** True when `a` sorts after `b`: by time, then by history sequence for equal times. */
function sortsAfter(a, b) {
  if (a.time !== b.time) return a.time > b.time;
  const sa = historySeq(a.msgid);
  const sb = historySeq(b.msgid);
  return sa !== null && sb !== null && sa > sb;
}

function insertSorted(items, msg) {
  let i = items.length;
  while (i > 0 && sortsAfter(items[i - 1], msg)) i--;
  items.splice(i, 0, msg);
}

function resort(log, msg) {
  const idx = log.items.indexOf(msg);
  if (idx !== -1) log.items.splice(idx, 1);
  insertSorted(log.items, msg);
}

function attach(log, target, incoming) {
  if (incoming.msgid) {
    target.msgid = incoming.msgid;
    log.byMsgid.set(incoming.msgid, target);
  }
  if (incoming.time && incoming.time !== target.time) {
    target.time = incoming.time;
    resort(log, target);
  }
  if (incoming.account) target.account = incoming.account;
  target.tags = { ...target.tags, ...incoming.tags };
  target.pending = false;
  target.failed = false;
}

/**
 * Add a message. Dedupes by msgid. A msgid-carrying copy of a msgid-less local
 * message (same author and text, within MERGE_WINDOW_MS) is merged into it.
 * Returns {msg, added} where added is false when merged/deduped.
 */
export function addMessage(log, fields) {
  const msg = makeMessage(fields);
  if (msg.msgid && log.byMsgid.has(msg.msgid)) {
    const existing = log.byMsgid.get(msg.msgid);
    return { msg: existing, added: false };
  }
  if (msg.msgid && msg.kind === 'privmsg') {
    const twin = log.items.find(
      (m) =>
        !m.msgid &&
        !m.pending &&
        m.kind === 'privmsg' &&
        m.author === msg.author &&
        m.text === msg.text &&
        Math.abs(m.time - msg.time) <= MERGE_WINDOW_MS,
    );
    if (twin) {
      attach(log, twin, msg);
      log.rev++;
      return { msg: twin, added: false };
    }
  }
  insertSorted(log.items, msg);
  if (msg.msgid) log.byMsgid.set(msg.msgid, msg);
  log.rev++;
  return { msg, added: true };
}

/** Add a batch of history messages. Returns the number actually added. */
export function addHistory(log, list) {
  let added = 0;
  for (const m of list) if (addMessage(log, m).added) added++;
  return added;
}

/** Local echo: add our own message as pending. */
export function addPending(log, { author, account = null, text, time }) {
  return addMessage(log, { author, account, text, time, pending: true }).msg;
}

/**
 * Reconcile an echo-message copy of our own line with the oldest pending
 * message with the same text (FIFO). Returns the reconciled message or null.
 */
export function reconcileEcho(log, { text, msgid = null, time = null, tags = {}, account = null }) {
  const target = log.items.find((m) => m.pending && m.text === text);
  if (!target) return null;
  if (msgid && log.byMsgid.has(msgid)) {
    // A copy already arrived (e.g. via history); drop the pending duplicate.
    log.items.splice(log.items.indexOf(target), 1);
    log.rev++;
    return log.byMsgid.get(msgid);
  }
  attach(log, target, { msgid, time, tags, account });
  log.rev++;
  return target;
}

/** Mark a pending message as sent without server confirmation. */
export function markSent(log, msg) {
  if (!msg.pending) return;
  msg.pending = false;
  log.rev++;
}

/** Mark pending messages failed (all, or the oldest one when `oldestOnly`). */
export function failPending(log, { oldestOnly = false } = {}) {
  let n = 0;
  for (const m of log.items) {
    if (!m.pending) continue;
    m.pending = false;
    m.failed = true;
    n++;
    if (oldestOnly) break;
  }
  if (n) log.rev++;
  return n;
}

/** Mark the newest non-failed message authored by `author` as failed (no echo-message). */
export function failLatestOwn(log, author, since) {
  for (let i = log.items.length - 1; i >= 0; i--) {
    const m = log.items[i];
    if (m.author === author && m.kind === 'privmsg' && !m.failed && !m.msgid && m.time >= since) {
      m.pending = false;
      m.failed = true;
      log.rev++;
      return m;
    }
  }
  return null;
}

/**
 * CHATHISTORY selector for the oldest known message: a history msgid
 * (dsc…; dse-… event-log ids are not valid selectors), else a timestamp.
 */
export function oldestSelector(log) {
  for (const m of log.items) {
    if (m.msgid && m.msgid.startsWith('dsc')) return `msgid=${m.msgid}`;
    if (m.kind === 'privmsg' && !m.pending && m.time) return `timestamp=${new Date(m.time).toISOString()}`;
  }
  return null;
}

/** Add a client-side system line (kick, topic change, errors). */
export function addSystem(log, text, time) {
  return addMessage(log, { kind: 'system', text, time }).msg;
}
