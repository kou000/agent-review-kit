import { api } from '../api.js';
import { baseLabel } from '../baseLabel.js';
import { copyPathButton, esc, fmtDate, openFileTabButton } from '../dom.js';
import { attachImagePaste } from '../images.js';
import { intentFieldHtml, selectedIntent, syncIntentFields } from '../intent.js';
import { app, connState, DIFF, diffMeta, state } from '../state.js';
import {
  applySettings,
  isEditingDraft,
  notifyAgentUpdates,
  refresh,
  renderBadge,
  updateBranchLabel,
  updatePrLink,
  updateProjectDirLabel,
} from '../app.js';
import { appendCollapseToggle, setCollapsed } from './collapse.js';
import { renderComments } from './comments.js';
import { buildMemoColumn, loadMemo } from './memo.js';
import { togglePin } from './pins.js';
import { buildFileTable } from './repoView.js';
import { buildReadOnlySidebar, buildSidebar, renderSidebarTree, treeOrder } from './sidebar.js';
import { buildDiffTable } from './table.js';
import {
  applyViewedState,
  computeFileHashes,
  isViewed,
  loadViewed,
  setFileViewed,
  updateViewedButton,
} from './viewed.js';

/* ---------- diff rendering ---------- */

/* ---------- syntax highlighting ----------
 * Highlighting is baked at generate time by Shiki (github-dark) into each
 * diff cell's `html` field (see codeCell). The client only renders that
 * pre-colored markup, so there is no runtime highlighter here. */

function statusLabel(st) {
  return { modified: 'modified', added: 'added', deleted: 'deleted', renamed: 'renamed', binary: 'binary' }[st] || st;
}

export function renderDiff() {
  const baseText = baseLabel(DIFF);
  diffMeta.title = baseText ? baseText.title : '';
  diffMeta.textContent = (baseText ? 'base: ' + baseText.text : 'working tree vs HEAD') +
    ' / generated: ' + fmtDate(DIFF.generatedAt) +
    (state.ignoreWhitespace ? ' / 空白の変更を無視' : '');

  // Compute per-file content hashes up front. Persisted viewed state is
  // fetched from the server asynchronously (see below) and applied once the
  // boxes exist, so `viewed` starts empty and every file builds as unviewed.
  computeFileHashes();
  state.viewed = {};

  state.expanders = {};

  const frag = document.createDocumentFragment();

  if (DIFF.files.length) {
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = '行番号をクリックでコメント、Shift+クリックまたはドラッグで範囲選択できます。';
    frag.appendChild(hint);
  }

  // Overall (not tied to a file/line) comments section, always present.
  // Its right column is the personal memo; the saved memo is fetched once and
  // applied to whichever memo textarea is mounted when it arrives.
  frag.appendChild(buildOverallSection());
  loadMemo();

  if (!DIFF.files.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-diff';
    empty.innerHTML = '差分がありません。変更を加えてから <code>agent-review-kit generate</code> を再実行してください。';
    frag.appendChild(empty);
    app.innerHTML = '';
    app.appendChild(frag);
    renderComments();
    return;
  }

  // Render .file boxes in tree-traversal order (see treeOrder) so the main
  // diff order matches the sidebar tree. `fi` stays the file's original index
  // in DIFF.files, keeping id (file-<index>) and tree data-target in sync.
  treeOrder(DIFF.files).forEach(function (fi) {
    const file = DIFF.files[fi];
    const box = document.createElement('div');
    box.className = 'file';
    box.id = 'file-' + fi;
    box.dataset.file = file.path;

    const header = document.createElement('div');
    header.className = 'file-header';
    let title = esc(file.path);
    if (file.status === 'renamed' && file.oldPath !== file.path) {
      title = esc(file.oldPath) + ' → ' + esc(file.path);
    }
    header.innerHTML = '<span class="file-status ' + esc(file.status) + '">' +
      esc(statusLabel(file.status)) + '</span><span class="file-name">' + title + '</span>';

    // Collapse toggle (chevron at the far left of the header): hides/shows the
    // file body only. Independent of 確認済み (viewed) and not persisted.
    appendCollapseToggle(header, box);

    header.appendChild(copyPathButton(file.path));
    // 💬: comment on the file as a whole. Line comments cover "this line is
    // wrong"; this covers what no single line owns — "this file should be
    // split", "why is this file touched at all", a question about the file.
    const fileCommentBtn = document.createElement('button');
    fileCommentBtn.type = 'button';
    fileCommentBtn.className = 'file-comment-btn';
    fileCommentBtn.textContent = '💬';
    fileCommentBtn.title = 'このファイル全体にコメント（行に紐づかない指摘・質問）';
    fileCommentBtn.setAttribute('aria-label', 'このファイル全体にコメント');
    fileCommentBtn.addEventListener('click', function () {
      toggleFileCommentForm(box, file.path);
    });
    header.appendChild(fileCommentBtn);
    // 削除されたファイルは working tree に無いので /file/<path> が開けない。
    if (file.status !== 'deleted') header.appendChild(openFileTabButton(file.path));

    // 確認済み (Viewed) toggle: collapses this file's body (via the shared
    // 'collapsed' class) and moves it to the "確認済み" section of the tree.
    // Placed to the left of 📌. Checkbox-like.
    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'viewed-btn';
    viewBtn.dataset.file = file.path;
    viewBtn.setAttribute('aria-label', 'このファイルを確認済みにする');
    viewBtn.innerHTML =
      '<span class="viewed-check" aria-hidden="true"></span>' +
      '<span class="viewed-label">確認済み</span>';
    viewBtn.addEventListener('click', function () {
      const on = !isViewed(file.path);
      setFileViewed(file.path, on);
      box.classList.toggle('viewed', on);
      setCollapsed(box, on);
      updateViewedButton(viewBtn, on);
      renderSidebarTree();
    });
    header.appendChild(viewBtn);

    // 📌 pin button: opens/refreshes the right-side display-only panel for
    // this file. `fi` is the file's original index in DIFF.files.
    const pinBtn = document.createElement('button');
    pinBtn.type = 'button';
    pinBtn.className = 'pin-btn';
    pinBtn.textContent = '📌';
    pinBtn.title = 'このファイルを右側パネルに固定表示（表示専用）';
    pinBtn.setAttribute('aria-label', 'このファイルを右側パネルに固定表示');
    pinBtn.dataset.fileIndex = fi;
    pinBtn.addEventListener('click', function () { togglePin(fi); });
    header.appendChild(pinBtn);

    // Apply persisted viewed state (collapse + button visuals) up front.
    // At initial build time `viewed` is always empty (loaded async below),
    // so these are effectively no-ops; kept for consistency.
    if (isViewed(file.path)) {
      box.classList.add('viewed');
      setCollapsed(box, true);
    }
    updateViewedButton(viewBtn, isViewed(file.path));

    box.appendChild(header);

    // Where renderComments() puts this file's file-level threads: under the
    // header, above the diff, so they read as being about the whole file.
    // Stays empty (and invisible) while the file has none.
    const fileComments = document.createElement('div');
    fileComments.className = 'file-comments';
    box.appendChild(fileComments);

    // 空白無視の表示で空白の変更しかないファイル。全体を畳んだ範囲として
    // 出すので（table.ts）、空白だけを変えた行のコメントは展開して表示される。
    if (file.whitespaceOnly) {
      const p = document.createElement('div');
      p.className = 'empty-diff';
      p.textContent = '空白の変更のみ（「空白の変更を無視」で非表示）';
      box.appendChild(p);
      if (Array.isArray(file.newLines) && file.newLines.length) {
        box.appendChild(buildDiffTable(file, true));
      }
      frag.appendChild(box);
      return;
    }

    if (file.status === 'binary' || !file.hunks.length) {
      const p = document.createElement('div');
      p.className = 'empty-diff';
      p.textContent = file.status === 'binary' ? 'バイナリファイル（表示できません）' : '内容の変更はありません';
      box.appendChild(p);
      frag.appendChild(box);
      return;
    }

    box.appendChild(buildDiffTable(file, true));
    frag.appendChild(box);
  });

  app.innerHTML = '';
  app.appendChild(frag);
  buildSidebar();
  renderComments();

  // Fetch persisted viewed state and apply it to the freshly built boxes.
  // Done after the DOM exists (and after renderComments) so async ordering
  // never leaves comments unrendered; a brief all-unviewed flash is fine.
  // Returned so main() can jump to a line only after viewed boxes collapse.
  return loadViewed().then(applyViewedState);
}

// Shared by the standalone /commit and /snapshot pages: same file boxes and
// diff tables as renderDiff (tree-traversal order, matching the sidebar
// tree). Collapse chevrons are included (same as the main diff); viewed/pin
// buttons and comment wiring are not. Context expanders still appear when the
// server embedded new-side content (newLines) for the page.
// interactive: number cells take comment selection (the snapshot page, whose
// comments go to the fix's thread as replies). The commit page stays display-only.
function renderReadOnlyFiles(frag, emptyText, interactive) {
  if (!DIFF.files.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-diff';
    empty.textContent = emptyText;
    frag.appendChild(empty);
  }

  treeOrder(DIFF.files).forEach(function (fi) {
    const file = DIFF.files[fi];
    const box = document.createElement('div');
    box.className = 'file';
    box.id = 'file-' + fi;
    box.dataset.file = file.path;

    const header = document.createElement('div');
    header.className = 'file-header';
    let title = esc(file.path);
    if (file.status === 'renamed' && file.oldPath !== file.path) {
      title = esc(file.oldPath) + ' → ' + esc(file.path);
    }
    header.innerHTML = '<span class="file-status ' + esc(file.status) + '">' +
      esc(statusLabel(file.status)) + '</span><span class="file-name">' + title + '</span>';
    appendCollapseToggle(header, box);
    header.appendChild(copyPathButton(file.path));
    if (file.status !== 'deleted') header.appendChild(openFileTabButton(file.path));
    box.appendChild(header);

    if (file.status === 'binary' || !file.hunks.length) {
      const p = document.createElement('div');
      p.className = 'empty-diff';
      p.textContent = file.status === 'binary' ? 'バイナリファイル（表示できません）' : '内容の変更はありません';
      box.appendChild(p);
    } else {
      box.appendChild(buildDiffTable(file, interactive === true));
    }
    frag.appendChild(box);
  });
}

// Read-only render for the /commit/<sha> page (window.__COMMIT__ set).
export function renderCommitPage() {
  const c = window.__COMMIT__;
  diffMeta.textContent = c.shortSha + ' / ' + c.author + ' / ' + fmtDate(c.date);

  state.expanders = {};

  const frag = document.createDocumentFragment();

  const banner = document.createElement('div');
  banner.className = 'commit-banner';
  banner.innerHTML =
    '<div class="commit-subject"></div><div class="commit-meta-line"></div>';
  banner.querySelector('.commit-subject').textContent = c.subject;
  banner.querySelector('.commit-meta-line').textContent =
    'commit ' + c.sha + ' — ' + c.author + ' — ' + fmtDate(c.date);
  frag.appendChild(banner);

  renderReadOnlyFiles(frag, 'このコミットには差分がありません。', false);

  app.innerHTML = '';
  app.appendChild(frag);
  buildReadOnlySidebar();
}

// Render for the /snapshot/<id> page (window.__SNAPSHOT__ set): one fix's
// diff, captured as a patch instead of a commit. The banner names the review
// comment the fix responds to. Comments written on the page are filled in by
// the polling (see snapshotComments.ts).
export function renderSnapshotPage() {
  const s = window.__SNAPSHOT__;
  diffMeta.textContent = '修正 #' + s.seq + ' / ' + fmtDate(s.createdAt);

  state.expanders = {};

  const frag = document.createDocumentFragment();

  const banner = document.createElement('div');
  banner.className = 'commit-banner';
  banner.innerHTML =
    '<div class="commit-subject"></div><div class="commit-meta-line"></div>' +
    '<div class="snapshot-comment"></div>' +
    '<div class="snapshot-hint">行番号をクリック（Shift+クリックで範囲）すると、この修正へのコメントを対象コメントのスレッドに返信として送れます。' +
    '送ったコメントとエージェントの回答はその行の下に表示されます</div>';
  banner.querySelector('.commit-subject').textContent =
    s.title || ('修正スナップショット #' + s.seq);
  banner.querySelector('.commit-meta-line').textContent =
    'snapshot ' + s.id + ' — 修正 #' + s.seq + ' — ' + fmtDate(s.createdAt) +
    ' — コメント ' + s.commentId;
  const commentEl = banner.querySelector('.snapshot-comment');
  if (s.commentBody) {
    commentEl.textContent = '対象コメント: ' + s.commentBody;
  } else {
    commentEl.remove();
  }
  frag.appendChild(banner);

  renderReadOnlyFiles(frag, 'このスナップショットには差分がありません。', true);

  app.innerHTML = '';
  app.appendChild(frag);
  buildReadOnlySidebar();
}

/* ---------- overall comments ---------- */

// A fresh section is created on every renderDiff (which wipes #app). It holds
// the list of file:null comments (filled by renderComments) plus a post form.
// The 💬 form for a file-level comment (no line anchor), opened from the file
// header and toggled off by a second click. It posts `file` with no side and
// no line numbers — the shape the server reads as "the whole file" (see
// validateCommentInput). Modelled on the overall-comment form; the difference
// is where it lives and that it closes after a successful post.
function toggleFileCommentForm(box, filePath) {
  const open = box.querySelector('.file-comment-form');
  if (open) {
    open.remove();
    return;
  }
  // A collapsed box (chevron or 確認済み) hides everything but the header, so
  // the form would open invisibly. Expanding keeps the 確認済み mark itself.
  setCollapsed(box, false);

  const form = document.createElement('div');
  form.className = 'file-comment-form comment-form';
  form.innerHTML =
    '<div class="form-meta"></div>' +
    '<textarea placeholder="このファイル全体へのコメント（Ctrl+Enterで送信 / 画像はペーストで添付）"></textarea>' +
    intentFieldHtml() +
    '<div class="buttons">' +
    '<button class="primary submit">コメントを追加</button>' +
    '<button class="cancel">キャンセル</button>' +
    '</div>';
  form.querySelector('.form-meta').textContent = filePath + ' 全体にコメント';
  // Above the file's existing file-level threads, so the newest draft is the
  // first thing under the header.
  const list = box.querySelector('.file-comments');
  box.insertBefore(form, list);
  syncIntentFields(form);

  const textarea: any = form.querySelector('textarea');
  const attachments = attachImagePaste(form, textarea);
  textarea.focus();

  function submit() {
    const images = attachments.ids();
    if (attachments.busy()) {
      alert('画像をアップロード中です。完了までお待ちください。');
      return;
    }
    // An image alone is a valid comment; the server still requires a body.
    const body = textarea.value.trim() || (images.length ? '（画像添付）' : '');
    if (!body) return;
    (form.querySelector('.submit') as any).disabled = true;
    api('POST', '/api/comments', {
      file: filePath,
      body: body,
      intent: selectedIntent(form),
      images: images,
    }).then(function () {
      // Remove the form (and its textarea) before refreshing: a still-mounted
      // draft makes isEditingDraft() defer the refresh forever.
      form.remove();
      refresh();
    }).catch(function (err) {
      alert('コメントの保存に失敗しました: ' + err);
      (form.querySelector('.submit') as any).disabled = false;
    });
  }

  form.querySelector('.submit').addEventListener('click', submit);
  form.querySelector('.cancel').addEventListener('click', function () { form.remove(); });
  textarea.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') submit();
  });
}

// 左列が全体コメント（一覧 + 投稿フォーム）、右列が自分用メモ。狭い画面では
// CSS でメモを上、全体コメントを下に積む。
function buildOverallSection() {
  const sec = document.createElement('section');
  sec.className = 'overall-section';
  sec.innerHTML =
    '<div class="overall-main">' +
    '<h2>全体コメント</h2>' +
    '<p class="hint">ファイルや行に紐づかない、レビュー全体への指摘・質問。</p>' +
    '<div class="overall-list"></div>' +
    '<div class="overall-form comment-form">' +
    '<textarea placeholder="レビュー全体へのコメント（Ctrl+Enterで送信 / 画像はペーストで添付）"></textarea>' +
    intentFieldHtml() +
    '<div class="buttons"><button class="primary overall-submit">コメントを追加</button></div>' +
    '</div>' +
    '</div>';
  sec.appendChild(buildMemoColumn());

  const form = sec.querySelector('.overall-form');
  const textarea = form.querySelector('textarea');
  const btn: any = sec.querySelector('.overall-submit');
  syncIntentFields(form);
  const attachments = attachImagePaste(form, textarea);

  function submit() {
    const images = attachments.ids();
    if (attachments.busy()) {
      alert('画像をアップロード中です。完了までお待ちください。');
      return;
    }
    // An image alone is a valid comment; the server still requires a body.
    const body = textarea.value.trim() || (images.length ? '（画像添付）' : '');
    if (!body) return;
    btn.disabled = true;
    api('POST', '/api/comments', {
      body: body,
      intent: selectedIntent(form),
      images: images,
    }).then(function () {
      textarea.value = '';
      attachments.clear();
      // Blur so a Ctrl+Enter submit (which keeps focus) doesn't leave the
      // textarea as activeElement — isEditingDraft() would otherwise defer
      // the refresh forever and the new comment would never appear.
      textarea.blur();
      btn.disabled = false;
      refresh();
    }).catch(function (err) {
      alert('コメントの保存に失敗しました: ' + err);
      btn.disabled = false;
    });
  }

  btn.addEventListener('click', submit);
  textarea.addEventListener('keydown', function (e) {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') submit();
  });
  return sec;
}

// Standalone read-only page for one repository file (/file/<path>,
// window.__FILE__ set): just the file header and the full-file table.
export function renderFilePage() {
  const f = window.__FILE__;
  diffMeta.textContent = f.path;
  const box = document.createElement('section');
  box.className = 'file';
  const header = document.createElement('div');
  header.className = 'file-header';
  header.innerHTML = '<span class="file-name"></span>';
  header.querySelector('.file-name').textContent = f.path;
  header.appendChild(copyPathButton(f.path));
  box.appendChild(header);
  box.appendChild(buildFileTable(f));
  app.appendChild(box);
}

export function diffRefresh() {
  return Promise.all([
    api('GET', '/api/comments'),
    api('GET', '/api/status'),
  ]).then(function (results) {
    // Soft-deleted comments never render, and HTML-document comments
    // (documentId set, file null) belong to their /doc/<id> page — without
    // this filter they would leak into the overall section here. Manual-edit
    // records (manualEdit) are agent-facing notifications, never shown.
    // Filtering at the single entry point covers every consumer: threads,
    // sidebar list and tree counts.
    const cs = (results[0].comments || []).filter(function (c) {
      return !c.deleted && !c.documentId && !c.manualEdit;
    });
    const status = results[1];
    // Never yank the DOM out from under an in-progress draft. Leave
    // lastCommentsJson untouched so the change is re-detected next tick.
    if (isEditingDraft()) {
      connState.textContent = '入力中のため更新を保留中…';
      return;
    }
    connState.textContent = '';
    if (status.generatedAt && DIFF.generatedAt && status.generatedAt !== DIFF.generatedAt) {
      location.reload();
      return;
    }
    // status.unresolved is branch-wide (it includes HTML-document
    // comments); this page's badge counts only what it can show.
    let unresolved = 0;
    cs.forEach(function (c) {
      if (c.status === 'open' || c.status === 'seen' || c.status === 'working') unresolved++;
    });
    renderBadge({ unresolved: unresolved });
    applySettings(status.settings);
    updateBranchLabel(status.branch);
    updatePrLink(status.pr);
    updateProjectDirLabel(status.projectDir);
    const json = JSON.stringify(cs);
    if (json !== state.lastCommentsJson) {
      state.lastCommentsJson = json;
      state.comments = cs;
      renderComments();
      notifyAgentUpdates(cs);
    }
  }).catch(function () {
    connState.textContent = 'サーバー未接続（agent-review-kit serve を起動してください）';
  });
}
