// Message list rendering. Builds nodes with textContent only.

import { buildRows, formatFull, formatTime, initials, nickHue } from '../core/format.js';
import { tokenize } from '../core/text.js';
import { h } from './dom.js';

/** Render tokenized text: links get rel="noopener noreferrer", mentions a highlight. */
export function renderText(text, selfNick) {
  const frag = document.createDocumentFragment();
  let mentionsSelf = false;
  for (const seg of tokenize(text, selfNick)) {
    if (seg.type === 'link') {
      frag.appendChild(
        h('a', { href: seg.href, target: '_blank', rel: 'noopener noreferrer', dataset: { testid: 'message-link' } }, seg.text),
      );
    } else if (seg.type === 'mention') {
      if (seg.self) mentionsSelf = true;
      frag.appendChild(
        h(
          'span',
          {
            class: seg.self ? 'mention mention-self' : 'mention',
            dataset: { testid: seg.self ? 'mention-self' : 'mention', nick: seg.nick },
          },
          seg.text,
        ),
      );
    } else {
      frag.appendChild(document.createTextNode(seg.text));
    }
  }
  return { frag, mentionsSelf };
}

function messageNode(msg, header, selfNick) {
  const kind = msg.kind || 'privmsg';
  const classes = ['msg', kind];
  if (header) classes.push('header');
  if (msg.pending) classes.push('pending');
  if (msg.failed) classes.push('failed');

  let textNode;
  let mentionsSelf = false;
  if (kind === 'system') {
    textNode = h('div', { class: 'msg-text', dataset: { testid: 'message-text' } }, msg.text);
  } else {
    const r = renderText(kind === 'action' ? `${msg.author} ${msg.text}` : msg.text, selfNick);
    mentionsSelf = r.mentionsSelf && msg.author !== selfNick;
    textNode = h('div', { class: 'msg-text', dataset: { testid: 'message-text' } }, r.frag);
  }
  if (mentionsSelf) classes.push('mentions-self');

  const time = h('time', { class: 'msg-time', datetime: new Date(msg.time).toISOString(), title: formatFull(msg.time) }, formatTime(msg.time));
  const state = msg.pending
    ? h('span', { class: 'msg-state', dataset: { testid: 'message-state' } }, 'Sending…')
    : msg.failed
      ? h('span', { class: 'msg-state', dataset: { testid: 'message-state' } }, 'Not delivered')
      : null;

  const showHeader = header && kind !== 'system';
  const left = showHeader
    ? h('div', { class: 'msg-avatar', 'aria-hidden': 'true', style: { '--hue': String(nickHue(msg.author)) } }, initials(msg.author))
    : h('div', { class: 'msg-gutter' }, kind === 'system' ? '' : formatTime(msg.time));

  const body = h(
    'div',
    { class: 'msg-body' },
    showHeader ? h('div', { class: 'msg-meta' }, h('span', { class: 'msg-author', dataset: { testid: 'message-author' } }, msg.author || ''), time, state) : null,
    textNode,
    !showHeader && state ? state : null,
  );

  return h(
    'div',
    {
      class: classes.join(' '),
      dataset: {
        testid: 'message',
        id: msg.id,
        msgid: msg.msgid || '',
        author: msg.author || '',
        kind,
        pending: String(msg.pending),
        failed: String(msg.failed),
      },
    },
    left,
    body,
  );
}

/** Render all rows for a conversation log into `container` (replacing its content). */
export function renderMessages(container, log, { selfNick, now, top }) {
  const frag = document.createDocumentFragment();
  if (top) frag.appendChild(top);
  for (const row of buildRows(log.items, now)) {
    if (row.type === 'day') {
      frag.appendChild(h('div', { class: 'day-sep', role: 'separator', dataset: { testid: 'day-separator', day: row.key } }, h('span', {}, row.label)));
    } else {
      frag.appendChild(messageNode(row.msg, row.header, selfNick));
    }
  }
  container.replaceChildren(frag);
}
