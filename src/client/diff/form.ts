import { api } from '../api.js';
import { esc } from '../dom.js';
import { attachImagePaste } from '../images.js';
import { intentFieldHtml, selectedIntent, syncIntentFields } from '../intent.js';
import { PR_PENDING_LABEL, PR_PENDING_TITLE, prPendingBody } from '../prPending.js';
import { DIFF, state } from '../state.js';
import { refresh } from '../app.js';
import { clearSelectionHighlight, selectionRange } from './selection.js';
import { widgetRow } from './table.js';

/* ---------- comment form ---------- */

// How many lines around a commented range are stored with the comment (see
// CommentCodeSnapshot). Enough to recognize the spot after the diff has moved
// on, small enough that it stays cheap in comments.json and in the agent's
// context.
var CODE_CONTEXT_LINES = 5;

function findFile(filePath) {
  for (var i = 0; i < DIFF.files.length; i++) {
    if (DIFF.files[i].path === filePath) return DIFF.files[i];
  }
  return null;
}

// The text the review is showing for `side` of a file, as a { line: text }
// map. The new side prefers the embedded full-file content (the same data
// context expansion uses); otherwise both sides come from the hunk rows, so
// only what the diff actually renders is available. \r is stripped so a CRLF
// file compares cleanly server-side. Returns null for a file the page has no
// text for at all.
function sideLines(filePath, side) {
  var f = findFile(filePath);
  if (!f || f.status === 'binary') return null;
  var strip = function (s) { return String(s).replace(/\r$/, ''); };
  var byLine = {};
  if (side === 'new' && f.newLines) {
    for (var n = 0; n < f.newLines.length; n++) byLine[n + 1] = strip(f.newLines[n]);
    return byLine;
  }
  f.hunks.forEach(function (h) {
    h.rows.forEach(function (row) {
      var cell = side === 'new' ? row.right : row.left;
      if (cell) byLine[cell.line] = strip(cell.text);
    });
  });
  return byLine;
}

// The exact text the review is showing for new-side lines start..end of a
// file. Returns null when any line is not part of the rendered diff — manual
// edit is only offered on content the user can actually see.
function newSideText(filePath, startLine, endLine) {
  var f = findFile(filePath);
  if (!f || f.status === 'deleted' || f.status === 'binary') return null;
  var byLine = sideLines(filePath, 'new');
  if (!byLine) return null;
  var out = [];
  for (var l = startLine; l <= endLine; l++) {
    if (!(l in byLine)) return null;
    out.push(byLine[l]);
  }
  return out.join('\n');
}

// The code snapshot to store with a comment on lines start..end: the selected
// lines plus the contiguous CODE_CONTEXT_LINES around them that the page can
// show. Returns null when the range itself is not fully rendered — a partial
// snapshot would misrepresent what was commented on. Context stops at the
// first gap so the line numbering stays exact.
function captureCode(filePath, side, startLine, endLine) {
  var byLine = sideLines(filePath, side);
  if (!byLine) return null;
  var lines = [];
  for (var l = startLine; l <= endLine; l++) {
    if (!(l in byLine)) return null;
    lines.push(byLine[l]);
  }
  var before = [];
  for (var b = startLine - 1; b >= startLine - CODE_CONTEXT_LINES && b in byLine; b--) {
    before.unshift(byLine[b]);
  }
  var after = [];
  for (var a = endLine + 1; a <= endLine + CODE_CONTEXT_LINES && a in byLine; a++) {
    after.push(byLine[a]);
  }
  return { before: before, lines: lines, after: after };
}

export function findRowFor(file, side, line) {
  const tds: any = document.querySelectorAll(
    'td.num[data-file][data-side="' + side + '"][data-line="' + line + '"]'
  );
  for (let i = 0; i < tds.length; i++) {
    if (tds[i].dataset.file === file) return tds[i].closest('tr');
  }
  return null;
}

export function cancelForm() {
  if (state.openForm) {
    state.openForm.remove();
    state.openForm = null;
  }
  state.selection = null;
  clearSelectionHighlight();
}

// The comment body's header for a reply from the snapshot page: which fix,
// which lines, and the selected code quoted. A reply's anchor is copied from
// its parent (the server ignores position fields), so the agent reading the
// reply would otherwise meet the parent's location first; the header puts the
// snapshot location in the message itself. The quote keeps it findable after
// later fixes shift the line numbers.
function snapshotQuote(s, r) {
  const rangeText = r.startLine === r.endLine ? 'L' + r.startLine : 'L' + r.startLine + '-L' + r.endLine;
  const sideText = r.side === 'new' ? '変更後' : '変更前';
  let head = '**修正差分 #' + s.seq + '（' + s.id + '）** `' + r.file + '` ' + sideText + ' ' + rangeText;
  const code = captureCode(r.file, r.side, r.startLine, r.endLine);
  if (!code) return head;
  const text = code.lines.join('\n');
  // A fence longer than any backtick run inside the code, so the quote can't close early.
  const runs = text.match(/`+/g) || [];
  const fence = '`'.repeat(Math.max(3, ...runs.map(function (x) { return x.length + 1; })));
  const dot = r.file.lastIndexOf('.');
  const lang = dot > r.file.lastIndexOf('/') ? r.file.slice(dot + 1) : '';
  head += '\n\n' + fence + lang + '\n' + text + '\n' + fence;
  return head;
}

// What the user typed in a reply from the snapshot page: the body minus the
// snapshotQuote header. On that page the quoted lines are right above the
// thread, so a one-line summary of the header would say nothing. Any other
// body comes back unchanged.
export function snapshotReplyText(body) {
  const lines = String(body).split('\n');
  if (!/^\*\*修正差分 #/.test(lines[0])) return body;
  let i = 1;
  while (i < lines.length && lines[i] === '') i++;
  const open = /^(`{3,})/.exec(lines[i] || '');
  if (open) {
    // The closing fence is the bare backtick run (snapshotQuote picks one
    // longer than any run inside the code).
    i++;
    while (i < lines.length && lines[i] !== open[1]) i++;
    i++;
  }
  const rest = lines.slice(i).join('\n').trim();
  return rest || body;
}

// Comment form on the /snapshot/<id> page. The comment is posted as a reply
// to the review comment the fix answered (window.__SNAPSHOT__.commentId), so
// it travels through wait-comments like any reply and shows up in that thread
// on the main review page. No manual edit: the snapshot is the code at fix
// time, which the working tree may have moved past.
function showSnapshotReplyForm(r, anchorRow) {
  const s = window.__SNAPSHOT__;
  const rangeText = r.startLine === r.endLine ? 'L' + r.startLine : 'L' + r.startLine + '-L' + r.endLine;
  const sideText = r.side === 'new' ? '変更後' : '変更前';
  const w = widgetRow('comment-form-row', r.side);
  const wrap = document.createElement('div');
  wrap.className = 'comment-form';
  wrap.innerHTML =
    '<div class="form-meta">' + esc(r.file) + ' / ' + sideText + ' ' + rangeText +
    ' にコメント（対象コメントのスレッドに返信として送信）</div>' +
    '<textarea placeholder="コメントを入力（Ctrl+Enterで送信 / 画像はペーストで添付）"></textarea>' +
    intentFieldHtml() +
    '<div class="buttons">' +
    '<button class="primary submit">返信を送信</button>' +
    '<button class="cancel">キャンセル</button>' +
    '</div>';
  w.td.appendChild(wrap);
  anchorRow.after(w.tr);
  state.openForm = w.tr;
  syncIntentFields(wrap);

  const textarea = wrap.querySelector('textarea');
  const attachments = attachImagePaste(wrap, textarea);
  textarea.focus();

  function submit() {
    const images = attachments.ids();
    if (attachments.busy()) {
      alert('画像をアップロード中です。完了までお待ちください。');
      return;
    }
    const text = textarea.value.trim() || (images.length ? '（画像添付）' : '');
    if (!text) return;
    (wrap.querySelector('.submit') as any).disabled = true;
    api('POST', '/api/comments', {
      parentId: s.commentId,
      body: snapshotQuote(s, r) + '\n\n' + text,
      intent: selectedIntent(wrap),
      images: images,
      snapshotAnchor: {
        snapshotId: s.id,
        file: r.file,
        side: r.side,
        startLine: r.startLine,
        endLine: r.endLine,
      },
    }).then(function () {
      // Remove the form (and its textarea) before refreshing: a still-mounted
      // draft makes isEditingDraft() defer the refresh, and the new reply would
      // not appear under its lines.
      cancelForm();
      refresh();
    }).catch(function (err) {
      alert('コメントの送信に失敗しました: ' + err);
      (wrap.querySelector('.submit') as any).disabled = false;
    });
  }

  wrap.querySelector('.submit').addEventListener('click', submit);
  wrap.querySelector('.cancel').addEventListener('click', cancelForm);
  textarea.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') submit();
  });
}

// The 返信 button under a thread on the snapshot page: the same form as a
// line-number click on the thread's lines, so the follow-up carries the same
// snapshotAnchor and shows up in that thread again.
export function openSnapshotReplyForm(r) {
  cancelForm();
  const anchorRow = findRowFor(r.file, r.side, r.endLine);
  if (!anchorRow) return;
  showSnapshotReplyForm(r, anchorRow);
}

export function showCommentForm() {
  const r = selectionRange();
  if (!r) return;
  if (state.openForm) state.openForm.remove();

  const anchorRow = findRowFor(r.file, r.side, r.endLine);
  if (!anchorRow) return;

  if (window.__SNAPSHOT__) {
    showSnapshotReplyForm(r, anchorRow);
    return;
  }

  // The form opens in the half of the split view the selection is on, so the
  // saved thread later appears in the same place (see widgetRow).
  const w = widgetRow('comment-form-row', r.side);
  const tr = w.tr;
  const td = w.td;

  const rangeText = r.startLine === r.endLine
    ? 'L' + r.startLine
    : 'L' + r.startLine + '-L' + r.endLine;
  const sideText = r.side === 'new' ? '変更後' : '変更前';

  // Manual edit needs the on-screen text of the range: only offered on the
  // new side (the old side is the base), outside read-only mode, and when
  // every selected line is part of the rendered diff.
  const editableText = r.side === 'new' && !state.readOnlyMode
    ? newSideText(r.file, r.startLine, r.endLine)
    : null;

  // What the diff is showing for this range right now, stored with the comment
  // so it stays readable after later fixes shift the anchor (see
  // CommentCodeSnapshot). null = the range isn't fully rendered, so nothing to
  // store.
  const codeSnapshot = captureCode(r.file, r.side, r.startLine, r.endLine);

  const wrap = document.createElement('div');
  wrap.className = 'comment-form';
  wrap.innerHTML =
    '<div class="form-meta">' + esc(r.file) + ' / ' + sideText + ' ' + rangeText + ' にコメント</div>' +
    '<textarea placeholder="コメントを入力（Ctrl+Enterで送信 / 画像はペーストで添付）"></textarea>' +
    intentFieldHtml() +
    '<div class="buttons">' +
    '<button class="primary submit">コメントを追加</button>' +
    // 表示は body.pr-pending-on（設定 ON かつ PR/MR 登録中）で切り替える。
    '<button class="pr-pending-submit" title="' + esc(PR_PENDING_TITLE) + '">' +
    esc(PR_PENDING_LABEL) + '</button>' +
    (editableText !== null
      ? '<button class="manual-edit" title="選択範囲のコードをその場で書き換えてファイルに直接適用する">✏️ 手動修正</button>'
      : '') +
    '<button class="cancel">キャンセル</button>' +
    '</div>';
  td.appendChild(wrap);
  anchorRow.after(tr);
  state.openForm = tr;
  syncIntentFields(wrap);

  const textarea = wrap.querySelector('textarea');
  const attachments = attachImagePaste(wrap, textarea);
  textarea.focus();

  // prPending: the 「PR に下書き投稿」 button. Same comment at the same
  // anchor, but the body gets the request prefix so the agent posts it to the
  // PR/MR as a pending review comment, and intent is question (posting to the
  // PR/MR never touches code).
  function submit(prPending?: boolean) {
    const images = attachments.ids();
    if (attachments.busy()) {
      alert('画像をアップロード中です。完了までお待ちください。');
      return;
    }
    // An image alone is a valid comment; the server still requires a body.
    const body = textarea.value.trim() || (images.length ? '（画像添付）' : '');
    if (!body) return;
    const buttons: any = wrap.querySelectorAll('.submit, .pr-pending-submit');
    buttons.forEach(function (b) { b.disabled = true; });
    api('POST', '/api/comments', {
      file: r.file,
      side: r.side,
      startLine: r.startLine,
      endLine: r.endLine,
      startDiffLine: r.startDiffLine,
      endDiffLine: r.endDiffLine,
      body: prPending ? prPendingBody(body) : body,
      intent: prPending ? 'question' : selectedIntent(wrap),
      images: images,
      code: codeSnapshot,
    }).then(function () {
      cancelForm();
      refresh();
    }).catch(function (err) {
      alert((prPending ? 'PR への下書き投稿の依頼' : 'コメントの保存') + 'に失敗しました: ' + err);
      buttons.forEach(function (b) { b.disabled = false; });
    });
  }

  // Swap the form into manual-edit mode: a code textarea prefilled with
  // exactly what the diff shows for the range. Saving applies the change to
  // the file via POST /api/edit; the server regenerates the review before
  // answering, so a plain reload lands on the fresh diff.
  function showManualEdit() {
    wrap.innerHTML =
      '<div class="form-meta">' + esc(r.file) + ' / 変更後 ' + rangeText +
      ' を手動修正（保存でファイルへ直接適用）</div>' +
      '<textarea class="code-edit" spellcheck="false"></textarea>' +
      '<div class="buttons">' +
      '<button class="primary save">保存してファイルに適用</button>' +
      '<button class="cancel">キャンセル</button>' +
      '<span class="edit-hint">Ctrl+Enter で保存 / 空にして保存すると行を削除</span>' +
      '</div>';
    const ta = wrap.querySelector('textarea');
    ta.value = editableText;
    ta.rows = Math.min(30, Math.max(3, editableText.split('\n').length + 1));
    ta.focus();

    function save() {
      const saveBtn: any = wrap.querySelector('.save');
      saveBtn.disabled = true;
      api('POST', '/api/edit', {
        file: r.file,
        startLine: r.startLine,
        endLine: r.endLine,
        startDiffLine: r.startDiffLine,
        endDiffLine: r.endDiffLine,
        expectedText: editableText,
        newText: ta.value,
      }).then(function () {
        cancelForm();
        location.reload();
      }).catch(function (err) {
        const msg = String((err && err.message) || err);
        if (msg.indexOf('409') === 0 && msg.indexOf('stale') !== -1) {
          alert('ファイルの内容が表示中の差分と一致しません（差分が古くなっています）。ページを再読み込みします。');
          location.reload();
          return;
        }
        alert('手動修正の適用に失敗しました: ' + msg);
        saveBtn.disabled = false;
      });
    }
    wrap.querySelector('.save').addEventListener('click', save);
    wrap.querySelector('.cancel').addEventListener('click', cancelForm);
    ta.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') save();
    });
  }

  wrap.querySelector('.submit').addEventListener('click', function () { submit(); });
  wrap.querySelector('.pr-pending-submit').addEventListener('click', function () { submit(true); });
  wrap.querySelector('.cancel').addEventListener('click', cancelForm);
  const editBtn = wrap.querySelector('.manual-edit');
  if (editBtn) editBtn.addEventListener('click', showManualEdit);
  textarea.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') submit();
  });
}
