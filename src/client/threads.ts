import { api } from './api.js';
import { bodySnippet, esc, fmtDate, isSafeImageDataUri, unescapeNl } from './dom.js';
import { attachImagePaste, commentBodyHtml, commentImagesHtml } from './images.js';
import { renderMarkdown, stripMarkdown, tokenLineHtml } from './markdown.js';
import { intentFieldHtml, selectedIntent, syncIntentFields } from './intent.js';
import {
  PR_PENDING_LABEL,
  PR_PENDING_TITLE,
  prPendingBody,
  prPendingInitialText,
} from './prPending.js';
import { state } from './state.js';
import { threadFoldActions, threadFoldPlan } from './threadFold.js';
import { commentFoldToggle, shouldFoldComment } from './commentFold.js';
import { refresh } from './app.js';

/* ---------- comment threads ---------- */

export function isAgentComment(c) {
  return (c.author || 'user') === 'agent';
}

// Text of the author pill. AI findings say "AI"; a comment imported from the
// PR/MR names its reviewer instead, because someone on the PR wrote it.
export function whoPillText(c) {
  return c.external ? 'PR @' + c.external.author : 'AI';
}

// The author pill on a comment card. An imported comment links back to its
// PR/MR comment; comments.json is hand-editable, so only an https URL is
// turned into a link.
function whoPillHtml(c) {
  if (!isAgentComment(c)) return '';
  if (!c.external) return '<span class="who-pill">AI</span>';
  const text = esc(whoPillText(c));
  const url = c.external.url;
  if (typeof url !== 'string' || !/^https:\/\//.test(url)) {
    return '<span class="who-pill external-pill">' + text + '</span>';
  }
  return '<a class="who-pill external-pill" href="' + esc(url) +
    '" target="_blank" rel="noopener noreferrer" title="PR/MR の元コメントを開く">' +
    text + ' ↗</a>';
}

export function docTargetText(c) {
  const t = c.htmlTarget;
  if (!t) return 'ドキュメント全体';
  if (t.kind === 'text' && t.selectedText) return '“' + bodySnippet(t.selectedText) + '”';
  return t.label || t.tag || '要素';
}

export function commentLocShort(c) {
  if (c.documentId) return docTargetText(c);
  if (c.file === null || c.file === undefined) return '全体';
  // File-level comment: a file with no line anchor (see ReviewComment.file).
  if (c.startLine === null || c.startLine === undefined) return c.file + ' 全体';
  const range = c.startLine === c.endLine
    ? 'L' + c.startLine
    : 'L' + c.startLine + '-' + c.endLine;
  return c.file + ':' + range;
}

function byCreatedAsc(a, b) {
  return String(a.createdAt).localeCompare(String(b.createdAt));
}

// Split a flat list of comments (sharing one anchor, or the overall bucket)
// into top-level comments (createdAt asc) each with its replies grouped by
// parentId. A reply whose parent is absent from the list is surfaced as a
// top-level entry so it is never silently hidden.
export function threadStructure(list) {
  const tops = [];
  const topIds = {};
  const repliesByParent = {};
  list.forEach(function (c) {
    if (c.parentId === null || c.parentId === undefined) {
      tops.push(c);
      topIds[c.id] = true;
    }
  });
  list.forEach(function (c) {
    if (c.parentId === null || c.parentId === undefined) return;
    if (topIds[c.parentId]) {
      (repliesByParent[c.parentId] = repliesByParent[c.parentId] || []).push(c);
    } else {
      tops.push(c);
    }
  });
  tops.sort(byCreatedAsc);
  Object.keys(repliesByParent).forEach(function (k) {
    repliesByParent[k].sort(byCreatedAsc);
  });
  return { tops: tops, repliesByParent: repliesByParent };
}

/* ---------- thread collapse state ---------- */

// A thread whose every comment is settled (resolved) starts collapsed to a
// one-line summary, like GitHub's resolved threads.
// Only an explicit user toggle is persisted (localStorage); the default is
// recomputed from statuses on every render, so a thread that gets reopened
// expands again by itself.
const THREAD_COLLAPSE_KEY = 'ark-thread-collapse';

try { state.threadCollapse = JSON.parse(localStorage.getItem(THREAD_COLLAPSE_KEY)) || {}; } catch (e) { state.threadCollapse = {}; }

function saveThreadCollapse() {
  try { localStorage.setItem(THREAD_COLLAPSE_KEY, JSON.stringify(state.threadCollapse)); } catch (e) { /* ignore */ }
}

export function setThreadCollapsed(topId, on) {
  state.threadCollapse[topId] = on ? 1 : 0;
  saveThreadCollapse();
}

// Drop persisted toggles for comments that no longer exist (same pattern as
// loadViewed's pruning).
export function pruneThreadCollapse() {
  const ids = {};
  state.comments.forEach(function (c) { ids[c.id] = true; });
  let changed = false;
  Object.keys(state.threadCollapse).forEach(function (k) {
    if (!ids[k]) { delete state.threadCollapse[k]; changed = true; }
  });
  if (changed) saveThreadCollapse();
}

// Only an explicit resolve settles a comment. wontfix / dismissed are records
// of a judgement (or of an untouched AI finding at review end), so treating
// them as done would quietly clear things the user never confirmed; they stay
// on the list as 要確認 instead.
export const SETTLED_STATUSES = { resolved: true };

export function isThreadCollapsed(top, replies) {
  if (Object.prototype.hasOwnProperty.call(state.threadCollapse, top.id)) {
    return !!state.threadCollapse[top.id];
  }
  if (!SETTLED_STATUSES[top.status]) return false;
  for (let i = 0; i < replies.length; i++) {
    if (!SETTLED_STATUSES[replies[i].status]) return false;
  }
  return true;
}

// Rolls a whole thread up into one of three states, so the sidebar can say
// whose turn it is at a glance:
//   open    — something is still on the agent (an open/seen user comment,
//             or any working comment — the agent said it is on it)
//   check   — the ball is in the user's court: the agent answered/fixed, a
//             wontfix/dismissed judgement awaits confirmation, or an AI review
//             finding (open/seen agent comment) awaits a reply
//   settled — every comment is resolved
export function threadState(top, replies) {
  const all = [top].concat(replies);
  let needsCheck = false;
  for (let i = 0; i < all.length; i++) {
    const st = all[i].status;
    // working is set only by the agent (resolve-comment --status working),
    // on its own reply or on the user's comment: either way the agent is on
    // it, so the thread is 未解決 whoever wrote the comment.
    if (st === 'working') return 'open';
    if (st === 'open' || st === 'seen') {
      // An open agent comment is an AI finding waiting on the user, not on
      // the agent (wait-comments never delivers agent comments), so it must
      // not push the thread into 未解決.
      if (isAgentComment(all[i])) { needsCheck = true; continue; }
      return 'open';
    }
    if (!SETTLED_STATUSES[st]) needsCheck = true;
  }
  return needsCheck ? 'check' : 'settled';
}

export const THREAD_STATE_LABEL = { open: '未解決', check: '要確認', settled: '解決済み' };

// The code the comment was written against, captured at comment time (see
// CommentCodeSnapshot). Line anchors drift as fixes land, so this is the only
// reliable record of what the comment pointed at — but it is bulky next to the
// comment text, so it stays folded until the reader asks for it. Rendered from
// escaped text only: comments.json is hand-editable, so nothing here is
// trusted as markup, and no highlighting is attempted.
function codeSnapshotHtml(c) {
  const code = c.code;
  if (!code || !Array.isArray(code.lines) || !code.lines.length) return '';
  const before = Array.isArray(code.before) ? code.before : [];
  const after = Array.isArray(code.after) ? code.after : [];
  // Server-baked Shiki tokens, one entry per line of before+lines+after (see
  // CommentCodeSnapshot.tokens). Applied per line: a line whose tokens don't
  // reassemble its stored text renders as plain escaped text, and the rest of
  // the block still gets its colours.
  const tokens = Array.isArray(code.tokens) ? code.tokens : null;
  // `before` ends at startLine - 1 and `after` starts at endLine + 1, so the
  // whole block numbers contiguously from there. A comment with a non-numeric
  // anchor (hand-edited file) renders without line numbers rather than with
  // wrong ones.
  let n = typeof c.startLine === 'number' ? c.startLine - before.length : null;
  let row = 0;
  const rows = [];
  const push = function (text, cls) {
    const num = n === null ? '' : String(n);
    if (n !== null) n++;
    const plain = String(text);
    const highlighted = tokens ? tokenLineHtml(tokens[row], plain) : null;
    row++;
    rows.push('<tr class="' + cls + '"><td class="n">' + esc(num) +
      '</td><td class="t">' + (highlighted === null ? esc(plain) : highlighted) + '</td></tr>');
  };
  before.forEach(function (t) { push(t, 'ctx'); });
  code.lines.forEach(function (t) { push(t, 'hit'); });
  after.forEach(function (t) { push(t, 'ctx'); });
  const range = typeof c.startLine === 'number'
    ? ' ' + (c.startLine === c.endLine ? 'L' + c.startLine : 'L' + c.startLine + '-L' + c.endLine)
    : '';
  const sideText = c.side === 'old' ? '（変更前）' : '';
  return '<details class="code-snapshot">' +
    '<summary title="コメントを書いた時点で表示されていたコード（その後の修正では変化しない）">' +
    'コメント当時のコード' + sideText + esc(range) + '</summary>' +
    '<table>' + rows.join('') + '</table></details>';
}

/* ---------- long comment body folding ---------- */

// 長いコメント本文・エージェント応答を折りたたむ（判定は commentFold.ts）。
// 高さはカードが描画されるまで測れない（組み立て時はまだ DOM の外で、解決済み
// スレッドは display: none で始まる）ので、ResizeObserver で要素が描画された
// とき・幅が変わったとき・画像の読み込みで伸びたときに測り直す。
// コールバックは描画（paint）の前に走り、要素は折りたたんだ状態で作るので、
// 長い本文が一瞬全文で見えることはない。展開状態は state.commentFoldOpen に
// 持ち、3 秒ポーリングでカードが作り直されても保つ。
const commentFoldSyncs = new Map();
let commentFoldObserver = null;

function observeCommentFold(el, sync) {
  if (!commentFoldObserver) {
    commentFoldObserver = new ResizeObserver(function (entries) {
      // 再描画で DOM から外れた古いカードは、監視を外さないと observer が
      // 参照し続けてメモリに残る。新しいカードの監視開始で毎回ここが呼ばれる
      // ので、そのたびに掃除する。
      commentFoldSyncs.forEach(function (_sync, target) {
        if (!target.isConnected) {
          commentFoldObserver.unobserve(target);
          commentFoldSyncs.delete(target);
        }
      });
      entries.forEach(function (entry) {
        const fn = commentFoldSyncs.get(entry.target);
        if (fn) fn();
      });
    });
  }
  commentFoldSyncs.set(el, sync);
  commentFoldObserver.observe(el);
}

// `el` はカード内の本文要素（.body / .agent-response-text）、`key` は展開状態の
// キー（コメント id + 部位）。ボタンは el の直後に置く。返信フォームや PR 下書き
// フォームの textarea はカードの別要素なので対象にならない。
function attachCommentFold(el, key) {
  el.classList.add('comment-fold');
  if (!state.commentFoldOpen[key]) el.classList.add('folded');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'thread-fold-toggle comment-fold-toggle';
  btn.hidden = true;
  el.after(btn);

  function sync() {
    const h = el.scrollHeight;
    // display: none の中（折りたたんだスレッドなど）。見えたときに
    // ResizeObserver が呼び直すので、今の状態のまま置いておく。
    if (!h) return;
    const open = !!state.commentFoldOpen[key];
    const need = shouldFoldComment(h);
    el.classList.toggle('folded', need && !open);
    btn.hidden = !need;
    const t = commentFoldToggle(open);
    btn.textContent = t.label;
    btn.title = t.title;
  }
  btn.addEventListener('click', function () {
    const open = !state.commentFoldOpen[key];
    if (open) state.commentFoldOpen[key] = true;
    else delete state.commentFoldOpen[key];
    sync();
    // 全文を下まで読んでから折りたたむと、カードが画面の上へ外れて読んでいた
    // 位置を見失うので、ボタンが見える位置まで戻す。
    if (!open) btn.scrollIntoView({ block: 'nearest' });
  });
  observeCommentFold(el, sync);
}

export function commentCard(c: any, isReply?: boolean) {
  const div = document.createElement('div');
  div.className = 'comment-card' + (isReply ? ' reply-card' : '') +
    (isAgentComment(c) ? ' agent-comment' : '');
  div.dataset.commentId = c.id;

  // Replies are visually nested under their parent, so the anchor location is
  // already implied; show a "↳ 返信" marker instead of repeating it.
  let posText;
  if (isReply) {
    posText = '↳ 返信';
  } else if (c.documentId) {
    posText = esc(docTargetText(c));
  } else if (c.file === null || c.file === undefined) {
    posText = 'レビュー全体';
  } else if (c.startLine === null || c.startLine === undefined) {
    posText = esc(c.file) + '（ファイル全体）';
  } else {
    const range = c.startLine === c.endLine ? 'L' + c.startLine : 'L' + c.startLine + '-L' + c.endLine;
    posText = esc(c.file) + ' ' + (c.side === 'new' ? '' : '(旧) ') + esc(range);
  }
  // Body rendered as Markdown, with [画像: <id>] markers rewritten to their
  // inline image;
  // whatever attachment isn't referenced by a marker still falls through to
  // the below-the-body strip (commentImagesHtml), so nothing goes unshown.
  const bodyRendered = commentBodyHtml(c.body, c.images, c.fences);
  const remainingImages = (c.images || []).filter(function (id) { return !bodyRendered.usedIds[id]; });
  let html =
    '<div class="meta">' +
    whoPillHtml(c) +
    '<span class="status-pill status-' + esc(c.status) + '">' + esc(c.status) + '</span>' +
    // 修正依頼 is the default, so only the answer-only choice is marked.
    (c.intent === 'question' ? '<span class="intent-pill">質問</span>' : '') +
    '<span>' + posText + '</span>' +
    '<span>' + esc(fmtDate(c.createdAt)) + '</span>' +
    '</div>' +
    // The snapshot belongs to the thread, not to each message, so it renders
    // once on the top-level card even though replies carry an inherited copy.
    (isReply ? '' : codeSnapshotHtml(c)) +
    // An agent reply appended by resolve-comment has no body (its text is the
    // agentResponse below), so skip the empty padded block.
    (bodyRendered.html ? '<div class="body">' + bodyRendered.html + '</div>' : '') +
    // Images the user pasted into the comment form (stored ids, served from
    // /api/images/<id>; only ids matching the strict shape render).
    commentImagesHtml(remainingImages);
  if (c.agentResponse && c.agentResponse.message) {
    // The reply's fences were highlighted after the same unescapeNl
    // normalization applied here, so fence positions line up.
    html += '<div class="agent-response"><span class="who">agent</span>' +
      // 長い応答の折りたたみ（attachCommentFold）は本文だけに掛け、下に続く
      // コミット・修正差分のリンクと画像は折りたたみ中も見えるようにする。
      '<div class="agent-response-text">' +
      renderMarkdown(unescapeNl(c.agentResponse.message), null, c.agentResponse.fences) +
      '</div>';
    // A linked fix commit renders as a chip; clicking opens /commit/<sha>
    // (this commit's diff) in a new tab. sha is hex-only so it needs no
    // attribute escaping beyond esc() for the visible text.
    if (c.agentResponse.commit) {
      var sha = c.agentResponse.commit;
      html += '<a class="commit-link" href="/commit/' + encodeURIComponent(sha) +
        '" target="_blank" rel="noopener" title="このコミットの差分を新しいタブで開く">🔗 ' +
        esc(sha.slice(0, 7)) + '</a>';
    }
    // A linked fix snapshot renders like a commit link but opens
    // /snapshot/<id>. The id is validated against its fixed shape before it
    // lands in an href, same policy as image data URIs.
    if (c.agentResponse.snapshot && /^snap_[a-z0-9]+$/.test(c.agentResponse.snapshot)) {
      html += '<a class="commit-link" href="/snapshot/' +
        encodeURIComponent(c.agentResponse.snapshot) +
        '" target="_blank" rel="noopener" title="この修正の差分を新しいタブで開く">📄 修正差分</a>';
    }
    // Inline images attached by the agent. Only data: image URIs pass the
    // sanitizer; anything else (javascript:, http:, ...) is silently dropped
    // so the UI never emits an external request or an unsafe src. Each image
    // links to itself so a click opens the full-size capture in a new tab.
    if (c.agentResponse.images && c.agentResponse.images.length) {
      var imgs = '';
      for (var ii = 0; ii < c.agentResponse.images.length; ii++) {
        var uri = c.agentResponse.images[ii];
        if (!isSafeImageDataUri(uri)) continue;
        imgs += '<a class="agent-image-link" href="' + esc(uri) +
          '" target="_blank" rel="noopener" title="原寸を新しいタブで開く">' +
          '<img class="agent-image" src="' + esc(uri) + '" alt="agent の添付画像"></a>';
      }
      if (imgs) html += '<div class="agent-images">' + imgs + '</div>';
    }
    html += '</div>';
  }
  div.innerHTML = html;
  const bodyEl = div.querySelector(':scope > .body');
  if (bodyEl) attachCommentFold(bodyEl, c.id + ':body');
  const responseEl = div.querySelector(':scope > .agent-response > .agent-response-text');
  if (responseEl) attachCommentFold(responseEl, c.id + ':response');

  const actions = document.createElement('div');
  actions.className = 'actions';
  // One-click fix request: posts a canned reply as the user, which rides the
  // normal reply pipeline (wait-comments only delivers user comments). The
  // canned text is a self-contained instruction, so the consumer needs no
  // knowledge of this button. Shown on every unresolved card, not just AI
  // findings and not just the head of a thread: the usual moment for it is
  // right after reading the agent's last answer — which, in a long thread,
  // is the bottom card, not the top one. Posting from a reply lands in the
  // same thread (the server normalizes parentId to the top-level comment).
  if (c.status !== 'resolved') {
    const fixBtn = document.createElement('button');
    fixBtn.className = 'primary';
    fixBtn.textContent = '🔧 修正を依頼';
    fixBtn.title = !isReply && isAgentComment(c)
      ? '返信を書かずに、この指摘の修正をエージェントに依頼する'
      : '返信を書かずに、このスレッドのやりとりどおりの修正をエージェントに依頼する';
    fixBtn.addEventListener('click', function () {
      fixBtn.disabled = true;
      api('POST', '/api/comments', {
        parentId: c.id,
        body: !isReply && isAgentComment(c)
          ? '上記の指摘の通り修正してください'
          : '上記のやりとりの通り修正してください',
        intent: 'fix',
        // A request made on a reply written on a snapshot page is about the
        // same lines, so that page lists it under them too.
        snapshotAnchor: c.snapshotAnchor,
      })
        .then(refresh)
        .catch(function (err) {
          fixBtn.disabled = false;
          alert('修正依頼に失敗しました: ' + err);
        });
    });
    actions.appendChild(fixBtn);
  }
  if (c.status !== 'resolved') {
    const btn = document.createElement('button');
    btn.textContent = 'Resolve';
    // A top-level resolve settles the whole thread server-side (replies
    // still open/seen are resolved too), so say so in the tooltip.
    btn.title = isReply
      ? 'この返信を解決する'
      : 'このコメントを解決する（未解決の返信もまとめて解決）';
    btn.addEventListener('click', function () {
      api('POST', '/api/comments/' + encodeURIComponent(c.id) + '/resolve', {})
        .then(refresh)
        .catch(function (err) { alert('更新に失敗しました: ' + err); });
    });
    actions.appendChild(btn);
    // エージェントへ「もう一度届ける」唯一の手段: open に戻して wait-comments
    // に再配達させる。対象は 2 つの状況 —
    //   seen     … 配達済みだが応答が返ってこないまま止まっている（手動リカバリ）
    //   working  … 「作業中・終わったら返信する」のまま止まっている（同上）
    //   answered … 応答済み、または Unresolve で解決を取り消した後の再依頼
    // エージェント処理中に押すと同じ id で二重に届く点は変わらないので、
    // あくまで手動の再依頼と位置づける。wait-comments はユーザーのコメントしか
    // 配達しないため、AI 指摘（agent 発）では押しても何も起きない = 出さない。
    if (!isAgentComment(c) && (c.status === 'seen' || c.status === 'working' || c.status === 'answered')) {
      const resend = document.createElement('button');
      resend.textContent = 'エージェントに再送';
      resend.title = 'このコメントを open に戻してエージェントに再度配達する（応答が止まったときの再送・解決取り消し後の再依頼）';
      resend.addEventListener('click', function () {
        api('PATCH', '/api/comments/' + encodeURIComponent(c.id), { status: 'open' })
          .then(refresh)
          .catch(function (err) { alert('更新に失敗しました: ' + err); });
      });
      actions.appendChild(resend);
    }
  } else {
    // resolved の取り消し。誤って解決したコメントや、解決後に議論が再開した
    // スレッドを戻す手段で、トップレベル・返信の両方に出す（Resolve ボタンは
    // status !== 'resolved' のときだけなので、両者は自然に排他になる）。
    // open ではなく answered に戻すのは、これが「表示上の解決取り消し」だから:
    // 画面には要確認として残るが、wait-comments の配達対象（open）には入らず
    // 待機中のエージェントを叩き起こさない。エージェントへの再依頼は上の
    // 「エージェントに再送」ボタンの役割（answered からも押せる）。
    const reopen = document.createElement('button');
    reopen.textContent = 'Unresolve';
    // resolve はトップレベルから返信へカスケードするが、サーバーはこの PATCH
    // では対象コメントの status しか書き換えない（非対称）。まとめて解決された
    // 返信は戻らないので、その旨をトップレベルの tooltip に添える。
    reopen.title = isReply
      ? '解決を取り消して要確認に戻す（エージェントには通知しない）'
      : '解決を取り消して要確認に戻す（エージェントには通知しない／まとめて解決された返信は元に戻らない）';
    reopen.addEventListener('click', function () {
      api('PATCH', '/api/comments/' + encodeURIComponent(c.id), { status: 'answered' })
        .then(refresh)
        .catch(function (err) { alert('更新に失敗しました: ' + err); });
    });
    actions.appendChild(reopen);
  }
  // 「PR に下書き投稿」: このコメントの文面を PR/MR の Pending レビュー
  // コメントにするようエージェントに依頼する。状態・投稿者を問わず全カードに
  // 置き、表示は body.pr-pending-on（app.ts の syncPrPendingButtons）で切り替える。
  const pendingBtn = document.createElement('button');
  pendingBtn.type = 'button';
  pendingBtn.className = 'pr-pending-btn';
  pendingBtn.textContent = PR_PENDING_LABEL;
  pendingBtn.title = PR_PENDING_TITLE;
  pendingBtn.addEventListener('click', function () {
    openPrPendingForm(div, c, pendingBtn);
  });
  actions.appendChild(pendingBtn);
  // Soft delete (any status, any author). A top-level delete takes its
  // replies with it on the server side, so warn accordingly.
  const del = document.createElement('button');
  del.className = 'delete-btn';
  del.textContent = '削除';
  del.title = 'コメントを削除する（画面と集計から消える。データ上は論理削除）';
  del.addEventListener('click', function () {
    const isTop = c.parentId === null || c.parentId === undefined;
    const msg = isTop
      ? 'このコメントを削除しますか？返信もまとめて削除されます。'
      : 'この返信を削除しますか？';
    if (!confirm(msg)) return;
    api('POST', '/api/comments/' + encodeURIComponent(c.id) + '/delete', {})
      .then(refresh)
      .catch(function (err) { alert('削除に失敗しました: ' + err); });
  });
  actions.appendChild(del);
  div.appendChild(actions);
  return div;
}

// The 「PR に下書き投稿」 form under a comment card: the text to post on the
// PR/MR, prefilled from the card (see prPendingInitialText) and editable. It
// is sent as a reply in this thread, so the request inherits the thread's
// anchor (the server copies it from the parent) and the agent knows which
// lines the PR comment belongs on. intent is question: posting to the PR/MR
// never touches code, and read-only mode forces question anyway. The form
// reuses the reply form's markup, so its prefilled textarea counts as a
// draft (isEditingDraft) and the polling re-render leaves it alone.
function openPrPendingForm(card, c, btn) {
  btn.disabled = true;
  const form = document.createElement('div');
  form.className = 'reply-form pr-pending-form';
  form.innerHTML =
    '<div class="form-meta">PR/MR に Pending（未公開）コメントとして投稿する文面</div>' +
    '<textarea placeholder="PR/MR に投稿する文面（Ctrl+Enterで送信）"></textarea>' +
    '<div class="buttons">' +
    '<button class="primary pr-pending-send">' + esc(PR_PENDING_LABEL) + 'を依頼</button>' +
    '<button class="pr-pending-cancel">キャンセル</button>' +
    '</div>';
  card.appendChild(form);
  const textarea = form.querySelector('textarea');
  textarea.value = prPendingInitialText(c);
  textarea.rows = Math.min(20, Math.max(3, textarea.value.split('\n').length + 1));
  textarea.focus();

  function close() {
    form.remove();
    btn.disabled = false;
  }
  function submit() {
    const text = textarea.value.trim();
    if (!text) return;
    const send: any = form.querySelector('.pr-pending-send');
    send.disabled = true;
    api('POST', '/api/comments', {
      parentId: c.id,
      body: prPendingBody(text),
      intent: 'question',
    }).then(function () {
      // Same order as the reply form: drop the draft first so the refresh
      // is not deferred by it.
      close();
      refresh();
    }).catch(function (err) {
      alert('PR への下書き投稿の依頼に失敗しました: ' + err);
      send.disabled = false;
    });
  }
  form.querySelector('.pr-pending-send').addEventListener('click', submit);
  form.querySelector('.pr-pending-cancel').addEventListener('click', close);
  textarea.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') submit();
  });
}

// Render a thread (top-level cards, each followed by its nested replies and a
// reply form) into a container. Shared by line threads, the overall section
// and the orphan section. Each thread gets a slim summary header that
// toggles the body; settled threads start collapsed.
export function renderThread(container, list) {
  const s = threadStructure(list);
  s.tops.forEach(function (top) {
    const block = document.createElement('div');
    block.className = 'comment-thread-block';
    block.dataset.topId = top.id;
    const replies = s.repliesByParent[top.id] || [];

    const summary = document.createElement('div');
    summary.className = 'thread-summary';
    const caret = document.createElement('span');
    caret.className = 'thread-caret';
    const pill = document.createElement('span');
    pill.className = 'status-pill status-' + top.status;
    pill.textContent = top.status;
    const snippet = document.createElement('span');
    snippet.className = 'thread-snippet';
    snippet.textContent = bodySnippet(stripMarkdown(top.body));
    summary.appendChild(caret);
    if (isAgentComment(top)) {
      const who = document.createElement('span');
      who.className = 'who-pill' + (top.external ? ' external-pill' : '');
      who.textContent = whoPillText(top);
      summary.appendChild(who);
    }
    summary.appendChild(pill);
    summary.appendChild(snippet);
    if (replies.length) {
      const count = document.createElement('span');
      count.className = 'thread-reply-count';
      count.textContent = '返信 ' + replies.length;
      summary.appendChild(count);
    }

    const body = document.createElement('div');
    body.className = 'thread-body';
    body.appendChild(commentCard(top));
    if (replies.length) {
      const nest = document.createElement('div');
      nest.className = 'reply-thread';
      appendReplies(nest, top, replies);
      body.appendChild(nest);
    }
    appendReplyUI(body, top);

    function syncCaret() {
      const on = block.classList.contains('collapsed');
      caret.textContent = on ? '▸' : '▾';
      summary.title = on ? 'クリックで展開' : 'クリックで折りたたむ';
    }
    summary.addEventListener('click', function () {
      const on = !block.classList.contains('collapsed');
      block.classList.toggle('collapsed', on);
      setThreadCollapsed(top.id, on);
      syncCaret();
    });

    if (isThreadCollapsed(top, replies)) block.classList.add('collapsed');
    syncCaret();
    block.appendChild(summary);
    block.appendChild(body);
    container.appendChild(block);
  });
}

// Long threads keep only the top card and the latest replies in view; the
// replies between them sit behind a row of toggles (see threadFold.ts) that
// reveal them one at a time or all at once. Every middle card is rendered up
// front and the toggles only flip `hidden`; the revealed range lives in
// state.threadFoldOpen so the 3s polling re-render keeps it as it was.
function appendReplies(nest, top, replies) {
  const plan = threadFoldPlan(top, replies, state.threadFoldOpen[top.id]);
  if (!plan.foldable) {
    replies.forEach(function (r) { nest.appendChild(commentCard(r, true)); });
    return;
  }
  const bar = document.createElement('div');
  bar.className = 'thread-fold-actions';
  const wraps = plan.middle.map(function (r) {
    const wrap = document.createElement('div');
    wrap.className = 'thread-fold-middle';
    wrap.appendChild(commentCard(r, true));
    return wrap;
  });
  function sync() {
    const p = threadFoldPlan(top, replies, state.threadFoldOpen[top.id]);
    wraps.forEach(function (wrap, i) { wrap.hidden = i < p.hidden.length; });
    bar.textContent = '';
    threadFoldActions(p).forEach(function (a) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'thread-fold-toggle';
      btn.textContent = a.label;
      btn.title = a.title;
      btn.addEventListener('click', function () {
        if (a.open) state.threadFoldOpen[top.id] = a.open;
        else delete state.threadFoldOpen[top.id];
        sync();
      });
      bar.appendChild(btn);
    });
  }
  sync();
  nest.appendChild(bar);
  wraps.forEach(function (wrap) { nest.appendChild(wrap); });
  plan.tail.forEach(function (r) { nest.appendChild(commentCard(r, true)); });
}

// `top` is the top-level comment of the thread. Replies POST only parentId +
// body; the server copies the anchor from the parent (so a reply can never
// drift from its thread) and normalizes parentId to the top-level id.
export function appendReplyUI(td, top) {
  const wrap = document.createElement('div');
  wrap.className = 'reply-wrap';
  const btn = document.createElement('button');
  btn.className = 'reply-toggle';
  btn.textContent = '返信';
  wrap.appendChild(btn);
  td.appendChild(wrap);

  btn.addEventListener('click', function () {
    btn.style.display = 'none';
    const form = document.createElement('div');
    form.className = 'reply-form';
    form.innerHTML =
      '<textarea placeholder="返信を入力（Ctrl+Enterで送信 / 画像はペーストで添付）"></textarea>' +
      intentFieldHtml() +
      '<div class="buttons">' +
      '<button class="primary reply-submit">返信する</button>' +
      '<button class="reply-cancel">キャンセル</button>' +
      '</div>';
    wrap.appendChild(form);
    syncIntentFields(form);
    const textarea = form.querySelector('textarea');
    const attachments = attachImagePaste(form, textarea);
    textarea.focus();

    function close() {
      form.remove();
      btn.style.display = '';
    }
    function submit() {
      const images = attachments.ids();
      if (attachments.busy()) {
        alert('画像をアップロード中です。完了までお待ちください。');
        return;
      }
      // An image alone is a valid reply; the server still requires a body.
      const body = textarea.value.trim() || (images.length ? '（画像添付）' : '');
      if (!body) return;
      (form.querySelector('.reply-submit') as any).disabled = true;
      api('POST', '/api/comments', {
        parentId: top.id,
        body: body,
        intent: selectedIntent(form),
        images: images,
      }).then(function () {
        // Close the form (removing its textarea) before refreshing so the
        // just-submitted text no longer counts as an in-progress draft;
        // otherwise the refresh defers forever and the form stays frozen.
        close();
        refresh();
      }).catch(function (err) {
        alert('返信の保存に失敗しました: ' + err);
        (form.querySelector('.reply-submit') as any).disabled = false;
      });
    }
    form.querySelector('.reply-submit').addEventListener('click', submit);
    form.querySelector('.reply-cancel').addEventListener('click', close);
    textarea.addEventListener('keydown', function (e) {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') submit();
    });
  });
}
