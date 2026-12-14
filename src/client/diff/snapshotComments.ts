import { api } from '../api.js';
import { bodySnippet } from '../dom.js';
import { stripMarkdown } from '../markdown.js';
import { app, connState, state } from '../state.js';
import { isEditingDraft } from '../app.js';
import { commentCard, isThreadCollapsed, setThreadCollapsed } from '../threads.js';
import { findRowFor, openSnapshotReplyForm, snapshotReplyText } from './form.js';
import { tryExpandTo, widgetRow } from './table.js';

/* ---------- comments on the /snapshot/<id> page ----------
 * The page lists only the replies written on it (snapshotAnchor names this
 * snapshot), each under the lines it was written on, so a question asked here
 * can be read here together with the agent's answer. Every one of them is a
 * reply to the fix's comment, whose own anchor is a line of the main review —
 * which is why they are placed by snapshotAnchor and not by renderThread's
 * top/reply structure. */

function onThisPage(c) {
  const a = c.snapshotAnchor;
  return !c.deleted && !c.manualEdit && !!a && typeof a === 'object' &&
    a.snapshotId === window.__SNAPSHOT__.id;
}

function byCreatedAsc(a, b) {
  return String(a.createdAt).localeCompare(String(b.createdAt));
}

// One line's conversation, shaped like a main-page thread block (summary
// header + cards) so collapse and the cards' own buttons behave the same. The
// oldest comment stands in as the thread head for the summary and the
// persisted collapse toggle. Cards render as replies, which is what they are
// on the server: Resolve and 削除 act on that one comment only, and the
// parent's code snapshot (inherited with its anchor) is not repeated here.
function snapshotThreadBlock(list, withReply) {
  const head = list[0];
  const rest = list.slice(1);
  const block = document.createElement('div');
  block.className = 'comment-thread-block';
  block.dataset.topId = head.id;

  const summary = document.createElement('div');
  summary.className = 'thread-summary';
  const caret = document.createElement('span');
  caret.className = 'thread-caret';
  const pill = document.createElement('span');
  pill.className = 'status-pill status-' + head.status;
  pill.textContent = head.status;
  const snippet = document.createElement('span');
  snippet.className = 'thread-snippet';
  snippet.textContent = bodySnippet(stripMarkdown(snapshotReplyText(head.body)));
  summary.appendChild(caret);
  summary.appendChild(pill);
  summary.appendChild(snippet);
  if (rest.length) {
    const count = document.createElement('span');
    count.className = 'thread-reply-count';
    count.textContent = 'コメント ' + list.length;
    summary.appendChild(count);
  }

  const body = document.createElement('div');
  body.className = 'thread-body';
  list.forEach(function (c) { body.appendChild(commentCard(c, true)); });
  if (withReply) {
    const last = list[list.length - 1].snapshotAnchor;
    const wrap = document.createElement('div');
    wrap.className = 'reply-wrap';
    const btn = document.createElement('button');
    btn.className = 'reply-toggle';
    btn.textContent = '返信';
    btn.title = 'この行への追加のコメントを書く（対象コメントのスレッドに返信として送信）';
    btn.addEventListener('click', function () {
      openSnapshotReplyForm({
        file: last.file,
        side: last.side,
        startLine: last.startLine,
        endLine: last.endLine,
      });
    });
    wrap.appendChild(btn);
    body.appendChild(wrap);
  }

  function syncCaret() {
    const on = block.classList.contains('collapsed');
    caret.textContent = on ? '▸' : '▾';
    summary.title = on ? 'クリックで展開' : 'クリックで折りたたむ';
  }
  summary.addEventListener('click', function () {
    const on = !block.classList.contains('collapsed');
    block.classList.toggle('collapsed', on);
    setThreadCollapsed(head.id, on);
    syncCaret();
  });
  if (isThreadCollapsed(head, rest)) block.classList.add('collapsed');
  syncCaret();
  block.appendChild(summary);
  block.appendChild(body);
  return block;
}

export function renderSnapshotComments() {
  document.querySelectorAll('tr.thread-row, .orphan-section').forEach(function (el) {
    el.remove();
  });

  const byAnchor = {};
  state.comments.forEach(function (c) {
    const a = c.snapshotAnchor;
    const key = a.file + '\u0000' + a.side + '\u0000' + a.endLine;
    (byAnchor[key] = byAnchor[key] || []).push(c);
  });

  const orphans = [];
  Object.keys(byAnchor).forEach(function (key) {
    const list = byAnchor[key].slice().sort(byCreatedAsc);
    const a = list[0].snapshotAnchor;
    let row = findRowFor(a.file, a.side, a.endLine);
    // Gaps between hunks start collapsed on every load, so a comment on an
    // expanded context line has no row until its gap is opened again.
    if (!row && tryExpandTo(a.file, a.side, a.endLine)) {
      row = findRowFor(a.file, a.side, a.endLine);
    }
    if (!row) {
      orphans.push(list);
      return;
    }
    const w = widgetRow('thread-row', a.side);
    w.td.appendChild(snapshotThreadBlock(list, true));
    // Keep the open form directly under its anchor row.
    const after = row.nextElementSibling && row.nextElementSibling.classList.contains('comment-form-row')
      ? row.nextElementSibling : row;
    after.after(w.tr);
  });

  if (orphans.length) {
    const sec = document.createElement('section');
    sec.className = 'orphan-section';
    sec.innerHTML = '<h2>この修正差分に位置づけできないコメント</h2>' +
      '<p class="hint">コメントした行がこのページの差分に見つかりません。</p>';
    // No 返信 button: it opens the form at the thread's row, which is missing.
    orphans.forEach(function (list) { sec.appendChild(snapshotThreadBlock(list, false)); });
    app.appendChild(sec);
  }
}

export function snapshotRefresh() {
  return api('GET', '/api/comments').then(function (res) {
    const cs = (res.comments || []).filter(onThisPage);
    // Never yank the DOM out from under an in-progress draft. Leave
    // lastCommentsJson untouched so the change is re-detected next tick.
    if (isEditingDraft()) {
      connState.textContent = '入力中のため更新を保留中…';
      return;
    }
    connState.textContent = '';
    const json = JSON.stringify(cs);
    if (json !== state.lastCommentsJson) {
      state.lastCommentsJson = json;
      state.comments = cs;
      renderSnapshotComments();
    }
  }).catch(function () {
    connState.textContent = 'サーバー未接続（agent-review-kit serve を起動してください）';
  });
}
