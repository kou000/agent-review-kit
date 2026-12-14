/* agent-review-kit review UI — entry module (compiled to ES modules, no bundler) */

import { api } from './api.js';
import { bodySnippet, copyText } from './dom.js';
import { stripMarkdown } from './markdown.js';
import { prPendingAvailable } from './prPending.js';
import { syncIntentFields } from './intent.js';
import { restorePersistedWidths } from './resize.js';
import { badge, connState, DIFF, DOC, FULL_FILES, state } from './state.js';
import { commentLocShort, setThreadCollapsed } from './threads.js';
import { setCollapsed } from './diff/collapse.js';
import { cancelForm } from './diff/form.js';
import { jumpToLocation, setupLineJumpLinks } from './diff/lineJump.js';
import { rebuildDiffPins } from './diff/pins.js';
import { refreshDiffSummary } from './diff/sidebar.js';
import { alignIgnoreWhitespaceFiles } from './diff/whitespace.js';
import { setupDefinitionJump } from './diff/definition.js';
import {
  diffRefresh,
  renderCommitPage,
  renderDiff,
  renderFilePage,
  renderSnapshotPage,
} from './diff/render.js';
import { snapshotRefresh } from './diff/snapshotComments.js';
import { renderTreePage } from './diff/treePage.js';
import { docRefresh, initDocMode } from './doc/index.js';
import { setDocPanelCollapsed } from './doc/panel.js';

export function focusComment(id) {
  // 全コメント非表示中はカードに layout がなく scrollIntoView が効かない。
  // サイドバーやトーストからのジャンプは「見たい」意思表示なので解除する。
  if (!DOC && state.commentsHidden) setCommentsHidden(false);
  const card = document.querySelector(
    '.comment-card[data-comment-id="' + id + '"]'
  );
  if (!card) return;
  // A collapsed file box (chevron or 確認済み) hides everything but its
  // header, so a card inside it has no layout and scrollIntoView is a no-op.
  // Expand the box first; the viewed mark itself stays on.
  const fileBox = card.closest('.file');
  if (fileBox && fileBox.classList.contains('collapsed')) {
    setCollapsed(fileBox, false);
  }
  // A collapsed thread hides its cards; expand it before scrolling so the
  // jump from the sidebar always lands on something visible.
  const block: any = card.closest('.comment-thread-block');
  if (block && block.classList.contains('collapsed')) {
    block.classList.remove('collapsed');
    if (block.dataset.topId) setThreadCollapsed(block.dataset.topId, false);
    const caret = block.querySelector('.thread-caret');
    if (caret) caret.textContent = '▾';
  }
  if (typeof card.scrollIntoView === 'function') {
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  card.classList.add('comment-flash');
  setTimeout(function () { card.classList.remove('comment-flash'); }, 1500);
}

/* ---------- agent response toasts ---------- */

// Notify (top-right toast) when the agent responds to a comment. The last
// notified state of each agentResponse is persisted in localStorage so a
// response is announced exactly once per browser, surviving the automatic
// page reload that follows `generate`.
// The key is per page (diff / each document): both page kinds overwrite the
// stored map with only the comments they can see, so sharing one key would
// let concurrently open pages wipe each other's baseline and re-notify.
const AGENT_SEEN_KEY = 'ark-agent-seen' + (DOC ? '-doc-' + DOC.id : '');
const TOAST_MS = 10000;

function ensureToastStack() {
  if (state.toastStack && document.body.contains(state.toastStack)) return state.toastStack;
  state.toastStack = document.createElement('div');
  state.toastStack.id = 'toast-stack';
  document.body.appendChild(state.toastStack);
  return state.toastStack;
}

export function showToast(title, bodyText, onClick?) {
  const stack = ensureToastStack();
  const t = document.createElement('div');
  t.className = 'toast';
  t.setAttribute('role', 'status');

  const head = document.createElement('div');
  head.className = 'toast-title';
  head.textContent = title;

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'toast-close';
  close.textContent = '✕';
  close.setAttribute('aria-label', '通知を閉じる');

  const body = document.createElement('div');
  body.className = 'toast-body';
  body.textContent = bodyText;

  head.appendChild(close);
  t.appendChild(head);
  t.appendChild(body);
  stack.appendChild(t);

  function dismiss() {
    if (!t.parentNode) return;
    t.classList.add('toast-out');
    setTimeout(function () { t.remove(); }, 300);
  }
  close.addEventListener('click', function (e) {
    e.stopPropagation();
    dismiss();
  });
  if (onClick) {
    t.classList.add('clickable');
    t.addEventListener('click', function () {
      onClick();
      dismiss();
    });
  }
  setTimeout(dismiss, TOAST_MS);
}

// agentResponse.updatedAt changes on every agent resolve, so it (plus the
// message) uniquely identifies a response state. Comment status alone is
// excluded on purpose: the user's own Resolve click must not notify.
function agentFingerprint(c) {
  return c.agentResponse.updatedAt + '\u0000' + c.agentResponse.message;
}

export function notifyAgentUpdates(list) {
  let stored = null;
  try { stored = JSON.parse(localStorage.getItem(AGENT_SEEN_KEY)); } catch (e) { stored = null; }
  // First run in this browser: record the baseline silently instead of
  // toasting every historical response at once.
  const first = !stored || typeof stored !== 'object';
  const seen = first ? {} : stored;
  const next = {};
  list.forEach(function (c) {
    if (!c.agentResponse || !c.agentResponse.message) return;
    const fp = agentFingerprint(c);
    next[c.id] = fp;
    if (!first && seen[c.id] !== fp) {
      showToast('エージェントが返信しました (' + c.status + ')',
        commentLocShort(c) + ' — ' + bodySnippet(stripMarkdown(c.agentResponse.message)),
        function () { focusComment(c.id); });
    }
  });
  try { localStorage.setItem(AGENT_SEEN_KEY, JSON.stringify(next)); } catch (e) { /* ignore */ }
}

export function renderBadge(status) {
  const unresolved = status ? status.unresolved : null;
  if (unresolved === null || unresolved === undefined) {
    badge.textContent = '-';
    return;
  }
  badge.textContent = '未解決 ' + unresolved;
  badge.className = 'badge' + (unresolved === 0 ? ' zero' : '');
}

// True while the user has an in-progress draft in any comment/reply form:
// either the textarea is focused, or it holds unsent text. Used to defer the
// 3s auto-refresh so re-rendering (which rebuilds thread rows) or a reload
// never wipes what they are typing. Deferral ends as soon as the draft is
// submitted, cleared, or blurred-empty; the next tick then catches up.
export function isEditingDraft() {
  const areas = document.querySelectorAll('.comment-form textarea, .reply-form textarea');
  for (let i = 0; i < areas.length; i++) {
    const ta: any = areas[i];
    if (document.activeElement === ta) return true;
    if (ta.value && ta.value.trim() !== '') return true;
  }
  // Pasted-but-unsent images are a draft too: a re-render would rebuild the
  // form and silently drop the attachments (see attachImagePaste).
  if (document.querySelector('.comment-form.has-images, .reply-form.has-images')) return true;
  // The personal memo (diff page) defers only while focused: it is usually
  // non-empty, so the non-empty rule above would stall refresh indefinitely.
  // Unsaved memo text is covered by its own autosave (see diff/memo.ts).
  const active = document.activeElement;
  if (active && active.classList.contains('memo-textarea')) return true;
  return false;
}

// Shared entry point: every "something changed, re-sync" call site uses
// refresh(), so it dispatches on the page mode.
export function refresh() {
  if (DOC) return docRefresh();
  if (window.__SNAPSHOT__) return snapshotRefresh();
  return diffRefresh();
}

/* ---------- topbar controls (settings gear + mode badge) ---------- */

/* ---- 全コメント表示/非表示トグル ----
 * インラインのコメントスレッドが行間を広げてコードが読みづらくなるのを
 * 避けるため、コメント表示をまとめて消す topbar ボタン。
 * diff ページでは body クラス（CSS で thread-row 等を display:none）で隠す。
 * DOM には残るので、非表示中に届いた新着も再表示すればそのまま見える。
 * コメント投稿フォームは隠さないため、非表示中も新規投稿はできる。
 * doc ページはコメントが行間ではなく右パネルに出るので、既存のパネル
 * 折りたたみ（setDocPanelCollapsed、永続化キーもそちらの既存のもの）に
 * 委譲し、ボタンの見た目だけを共通化する。 */
const COMMENTS_HIDDEN_KEY = 'ark-comments-hidden';

export function updateCommentsToggle() {
  const btn = state.commentsToggleBtn;
  if (!btn) return;
  const hidden = DOC ? state.docPanelCollapsed : state.commentsHidden;
  btn.textContent =
    (hidden ? 'コメントを表示' : 'コメントを隠す') + ' (' + state.comments.length + ')';
  btn.title = hidden
    ? '非表示にしたコメントを再表示する'
    : 'すべてのコメント表示を隠す（コメントの投稿は引き続き可能）';
  btn.setAttribute('aria-pressed', hidden ? 'true' : 'false');
  btn.classList.toggle('active', hidden);
}

export function setCommentsHidden(on) {
  state.commentsHidden = !!on;
  document.body.classList.toggle('comments-hidden', state.commentsHidden);
  try { localStorage.setItem(COMMENTS_HIDDEN_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
  updateCommentsToggle();
}

function restoreCommentsHidden() {
  try {
    if (localStorage.getItem(COMMENTS_HIDDEN_KEY) === '1') setCommentsHidden(true);
  } catch (e) { /* ignore */ }
}

/* ---- 空白の変更を無視（GitHub の Hide whitespace） ----
 * generate が埋め込んだ `git diff -w` の差分（DIFF.ignoreWhitespaceFiles）に
 * DIFF.files を差し替えて描画し直す。既定は OFF（空白の変更も表示）。選択は
 * コメント非表示トグルと同じく localStorage に覚える。コメントは表示に依らず
 * 「ファイル・左右・行番号」で置くので、どちらの表示でも同じ行に出る
 * （diff/comments.ts。空白だけを変えた行は畳まれた範囲を展開して出す）。 */
const IGNORE_WHITESPACE_KEY = 'ark-ignore-whitespace';

function ignoreWhitespaceAvailable() {
  return Array.isArray(DIFF.ignoreWhitespaceFiles);
}

function updateIgnoreWhitespaceBtn() {
  const btn = state.ignoreWhitespaceBtn;
  if (!btn) return;
  const on = state.ignoreWhitespace;
  btn.textContent = (on ? '✓ ' : '') + '空白の変更を無視';
  btn.title = on
    ? '空白の変更を無視して表示中（クリックで空白の変更も表示）'
    : '空白（インデント等）だけの変更を差分から隠す';
  btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  btn.classList.toggle('active', on);
}

function applyIgnoreWhitespace(on) {
  state.ignoreWhitespace = !!on;
  if (state.ignoreWhitespace && !state.wsFiles) {
    state.wsFiles = alignIgnoreWhitespaceFiles(FULL_FILES, DIFF.ignoreWhitespaceFiles);
  }
  DIFF.files = state.ignoreWhitespace ? state.wsFiles : FULL_FILES;
  updateIgnoreWhitespaceBtn();
}

function setIgnoreWhitespace(on) {
  if (!ignoreWhitespaceAvailable() || !!on === state.ignoreWhitespace) return;
  // 描き直すと開いているフォーム・返信欄は作り直される。
  if (isEditingDraft() &&
    !confirm('入力中のコメントは破棄されます。表示を切り替えますか？')) return;
  try { localStorage.setItem(IGNORE_WHITESPACE_KEY, on ? '1' : '0'); } catch (e) { /* ignore */ }
  cancelForm();
  applyIgnoreWhitespace(on);
  renderDiff();
  refreshDiffSummary();
  rebuildDiffPins();
}

function restoreIgnoreWhitespace() {
  if (!ignoreWhitespaceAvailable()) return;
  try {
    if (localStorage.getItem(IGNORE_WHITESPACE_KEY) === '1') applyIgnoreWhitespace(true);
  } catch (e) { /* ignore */ }
}

// Every place that learns the current settings (status poll, settings PUT
// response) routes through here, so the read-only badge and the intent
// selectors can never disagree with the server.
export function applySettings(settings) {
  if (!settings) return;
  state.readOnlyMode = !!settings.readOnlyMode;
  state.prPendingCommentEnabled = settings.prPendingCommentEnabled === true;
  syncPrPendingButtons();
  syncIntentFields();
  if (state.modeBadge) state.modeBadge.hidden = !state.readOnlyMode;
  // 読み取り専用はエージェントに変更をさせないモードなので、リポジトリ状態を
  // 変える push 依頼も止める。サーバーはこのモード中の投稿を intent: question
  // に強制するため、押せてしまうと「質問」として届いて依頼が成立しない。
  if (state.pushRequestBtn) {
    state.pushRequestBtn.disabled = state.readOnlyMode;
    state.pushRequestBtn.title = state.readOnlyMode
      ? '読み取り専用モード中は push を依頼できません'
      : PUSH_REQUEST_TITLE;
  }
}

// 同じリポジトリの worktree を複数レビューしているとき、どのタブがどの
// ディレクトリかを見分けるために表示する。長いパスは CSS（direction: rtl）で
// 左側を省略するので、先頭の「/」が右端へ回らないよう LRM で挟む。
export function updateProjectDirLabel(projectDir) {
  if (!state.projectDirLabel || !projectDir) return;
  state.projectDirLabel.textContent = '\u200E' + projectDir + '\u200E';
  state.projectDirLabel.title = 'レビュー対象ディレクトリ: ' + projectDir;
  state.projectDir = projectDir;
  if (state.projectDirCopyBtn) state.projectDirCopyBtn.hidden = false;
}

// パスをコピーした直後に「コピーしました」を出しておく時間。
const PROJECT_DIR_COPY_FLASH_MS = 1500;

// 長いパスは左側が省略されて全体を選択できないので、コピーボタンを横に置く。
// 見た目はファイル帯の 📋（copyPathButton）にそろえるが、パスは最初の
// ポーリングまで分からないので、クリック時に state.projectDir を読む。
function createProjectDirCopyBtn() {
  const btn = document.createElement('button');
  btn.id = 'project-dir-copy-btn';
  btn.type = 'button';
  btn.className = 'copy-path-btn';
  btn.textContent = '📋';
  btn.title = 'パスをコピー';
  btn.setAttribute('aria-label', 'パスをコピー');
  btn.hidden = true;
  btn.addEventListener('click', function () {
    if (!state.projectDir) return;
    copyText(state.projectDir).then(function (ok) {
      btn.textContent = ok ? 'コピーしました' : '✕';
      btn.title = ok ? 'コピーしました' : 'コピーできませんでした';
      btn.classList.toggle('copied', ok);
      setTimeout(function () {
        btn.textContent = '📋';
        btn.title = 'パスをコピー';
        btn.classList.remove('copied');
      }, PROJECT_DIR_COPY_FLASH_MS);
    });
  });
  return btn;
}

export function updateBranchLabel(branch) {
  if (!state.branchLabel || !branch) return;
  state.branchLabel.textContent = '⎇ ' + branch;
  state.branchLabel.title = 'レビュー対象ブランチ（コメント等はブランチ単位で管理されます）';
}

// ステータスのポーリングごとに PR/MR リンクと取り込みボタンを同期する。
// pr.json は手で編集できるので、リンクにするのは https の URL だけ。
export function updatePrLink(pr) {
  const url = pr && typeof pr.url === 'string' && /^https:\/\//.test(pr.url) ? pr.url : null;
  state.prUrl = url;
  if (state.prImportBtn) state.prImportBtn.hidden = !url;
  syncPrPendingButtons();
  if (!state.prLink) return;
  state.prLink.hidden = !url;
  if (!url) return;
  const label = pr.provider === 'gitlab' ? 'MR !' + pr.number : 'PR #' + pr.number;
  state.prLink.textContent = label + ' ↗';
  state.prLink.href = url;
  state.prLink.title = 'このブランチの ' + (pr.provider === 'gitlab' ? 'MR' : 'PR') + ' を開く: ' + url;
}

// 「PR に下書き投稿」ボタン（コメントカード・行コメントフォーム）の表示切替。
// カードはコメントが変わったときしか描き直さないので、ボタンは常に DOM に
// 置いておき、body クラス（CSS で display を切替）でまとめて出し入れする。
// 設定と PR/MR 登録のどちらが変わっても追従できるよう、両方の更新箇所から呼ぶ。
// 読み取り専用モードでも押せるままにする（投稿は intent: question になるが、
// コードを変えない依頼なのでそれで成立する）。
function syncPrPendingButtons() {
  document.body.classList.toggle(
    'pr-pending-on',
    prPendingAvailable(state.prPendingCommentEnabled, state.prUrl)
  );
}

function closeSettingsPanel() {
  if (state.settingsPanel) {
    state.settingsPanel.remove();
    state.settingsPanel = null;
  }
}

function openSettingsPanel() {
  const panel = document.createElement('div');
  panel.id = 'settings-panel';
  panel.innerHTML =
    '<div class="settings-title">設定</div>' +
    '<label class="settings-row"><input type="checkbox" data-key="snapshotsEnabled">' +
    '<span>修正スナップショットを保存する' +
    '<span class="settings-hint">修正ごとに差分ページを作る（コミットは作らない）</span></span></label>' +
    '<label class="settings-row"><input type="checkbox" data-key="readOnlyMode">' +
    '<span>読み取り専用モード' +
    '<span class="settings-hint">エージェントはコードを修正せず、コメントへの回答のみ行う</span></span></label>' +
    '<label class="settings-row"><input type="checkbox" data-key="viewedAutoReset">' +
    '<span>差分が変わったファイルの確認済みを自動解除' +
    '<span class="settings-hint">OFFにすると、修正で差分が変わっても確認済みを維持する（手動解除は可能）</span></span></label>' +
    '<label class="settings-row"><input type="checkbox" data-key="deliveryNoteEnabled">' +
    '<span>コメント配信時に指示（note）を同梱' +
    '<span class="settings-hint">受信のたびに下のテキストを処理指示としてエージェントに渡す</span></span></label>' +
    '<label class="settings-row settings-row-text"><span>同梱する指示テキスト' +
    '<span class="settings-hint">既定は「修正はサブエージェントに委譲する」指示。自由に書き換えられる（空なら送らない）</span>' +
    '<textarea data-text-key="deliveryNoteText" rows="3" ' +
    'placeholder="例: 修正後は必ず npm test を実行すること"></textarea></span></label>' +
    '<div class="settings-env-save">' +
    '<button type="button" class="settings-env-btn">env にも保存</button>' +
    '<span class="settings-env-result" aria-live="polite"></span>' +
    '<span class="settings-hint">上の「指示（note）を同梱」と指示テキストを、全ブランチ共通の初期値として ' +
    '<code class="settings-env-path">~/.agent-review/.env</code> に書き込む（他の行はそのまま）</span>' +
    '</div>' +
    '<div class="settings-footnote">ここでの変更は現在のブランチにだけ保存されます。' +
    '自分の定番の初期値（指示テキスト等）は <code>~/.agent-review/.env</code> に ' +
    '<code>ARK_*</code> で定義でき、まだ設定を変えていないブランチに効きます（書式は README「設定のデフォルト（.env）」参照）。</div>';
  document.body.appendChild(panel);
  state.settingsPanel = panel;

  api('GET', '/api/settings').then(function (data) {
    panel.querySelectorAll('input[data-key]').forEach(function (input: any) {
      input.checked = !!(data.settings && data.settings[input.dataset.key]);
      input.addEventListener('change', function () {
        const body = {};
        body[input.dataset.key] = input.checked;
        api('PUT', '/api/settings', body).then(function (r) {
          applySettings(r.settings);
        }).catch(function (err) {
          input.checked = !input.checked;
          alert('設定の保存に失敗しました: ' + err);
        });
      });
    });
    panel.querySelectorAll('textarea[data-text-key]').forEach(function (area: any) {
      const saved = (data.settings && data.settings[area.dataset.textKey]) || '';
      area.value = saved;
      // Saved on change (= blur after an edit), not per keystroke.
      area.addEventListener('change', function () {
        const body = {};
        body[area.dataset.textKey] = area.value;
        api('PUT', '/api/settings', body).then(function (r) {
          applySettings(r.settings);
        }).catch(function (err) {
          alert('設定の保存に失敗しました: ' + err);
        });
      });
    });
    setupEnvSaveButton(panel, data.envFile);
  }).catch(function () {
    panel.innerHTML = '<div class="settings-title">設定を読み込めませんでした</div>';
  });
}

// api() rejects with "<status> <body>"; show the server's error field when
// the body is the usual {"error": ...} JSON.
function apiErrorText(err: Error): string {
  const m = /^\d+ ([\s\S]*)$/.exec(err.message);
  if (m) {
    try {
      const body = JSON.parse(m[1]);
      if (body && typeof body.error === 'string') return body.error;
    } catch {
      // Not JSON: fall through to the raw message.
    }
  }
  return err.message;
}

// 「env にも保存」: writes what the panel currently shows (not the saved
// settings.json, which lags the textarea until it blurs) into the per-user
// env file via PUT /api/settings/env.
function setupEnvSaveButton(panel: HTMLElement, envFile: unknown) {
  const pathEl = panel.querySelector('.settings-env-path');
  if (pathEl && typeof envFile === 'string') pathEl.textContent = envFile;
  const btn = panel.querySelector('.settings-env-btn') as HTMLButtonElement | null;
  const result = panel.querySelector('.settings-env-result') as HTMLElement | null;
  if (!btn || !result) return;
  btn.addEventListener('click', function () {
    const enabled = panel.querySelector('input[data-key="deliveryNoteEnabled"]') as HTMLInputElement | null;
    const area = panel.querySelector('textarea[data-text-key="deliveryNoteText"]') as HTMLTextAreaElement | null;
    if (!enabled || !area) return;
    btn.disabled = true;
    result.className = 'settings-env-result';
    result.textContent = '保存中…';
    api('PUT', '/api/settings/env', {
      deliveryNoteEnabled: enabled.checked,
      deliveryNoteText: area.value,
    }).then(function () {
      result.classList.add('ok');
      result.textContent = '保存しました';
    }).catch(function (err) {
      result.classList.add('error');
      result.textContent = '保存に失敗しました: ' + apiErrorText(err);
    }).finally(function () {
      btn.disabled = false;
    });
  });
}

export function setupTopbarControls() {
  const inner = document.querySelector('#topbar .topbar-inner');
  if (!inner) return;

  // conn-state carries margin-left:auto, so everything appended after it
  // (badge, gear) sits at the right edge of the topbar.
  state.projectDirLabel = document.createElement('span');
  state.projectDirLabel.id = 'project-dir-label';
  inner.appendChild(state.projectDirLabel);
  state.projectDirCopyBtn = createProjectDirCopyBtn();
  inner.appendChild(state.projectDirCopyBtn);

  state.branchLabel = document.createElement('span');
  state.branchLabel.id = 'branch-label';
  inner.appendChild(state.branchLabel);

  // PR/MR リンク。set-pr で登録されるまでは隠しておき、ステータスの
  // ポーリング（updatePrLink）で表示を切り替える。
  if (!DOC) {
    state.prLink = document.createElement('a');
    state.prLink.id = 'pr-link';
    state.prLink.target = '_blank';
    state.prLink.rel = 'noopener noreferrer';
    state.prLink.hidden = true;
    inner.appendChild(state.prLink);
  }

  state.modeBadge = document.createElement('span');
  state.modeBadge.id = 'mode-badge';
  state.modeBadge.textContent = '読み取り専用';
  state.modeBadge.title = '読み取り専用モード: エージェントはコードを修正せず回答のみ行います';
  state.modeBadge.hidden = true;
  inner.appendChild(state.modeBadge);

  if (!DOC && ignoreWhitespaceAvailable()) {
    const wsBtn = document.createElement('button');
    wsBtn.id = 'ignore-whitespace-btn';
    wsBtn.type = 'button';
    wsBtn.addEventListener('click', function () {
      setIgnoreWhitespace(!state.ignoreWhitespace);
    });
    inner.appendChild(wsBtn);
    state.ignoreWhitespaceBtn = wsBtn;
    updateIgnoreWhitespaceBtn();
  }

  state.commentsToggleBtn = document.createElement('button');
  state.commentsToggleBtn.id = 'comments-toggle-btn';
  state.commentsToggleBtn.type = 'button';
  state.commentsToggleBtn.addEventListener('click', function () {
    if (DOC) setDocPanelCollapsed(!state.docPanelCollapsed);
    else setCommentsHidden(!state.commentsHidden);
  });
  inner.appendChild(state.commentsToggleBtn);
  updateCommentsToggle();

  // push 依頼ボタン。レビュー終了の直前に行う操作なので終了ボタンの左隣に
  // 置く。専用 API は持たず、file: null の全体コメント（intent: fix）として
  // 投稿するだけ。wait-comments で通常のコメントと同じ経路で届き、全体
  // コメント欄に依頼の記録が残り、エージェントが push 後に resolve する。
  // 文書レビュー（publish-html）のページには対象ブランチの概念が無いので出さない。
  if (!DOC) {
    // PR/MR のコメントの取込依頼。push 依頼と同じく全体コメントとして投稿する。
    // 見解を返すだけでコードは変えない依頼なので intent: question で送り、
    // 読み取り専用モード中も押せるようにしておく。
    const importBtn = document.createElement('button');
    importBtn.id = 'pr-import-btn';
    importBtn.type = 'button';
    importBtn.textContent = 'PRコメント取込';
    importBtn.title = PR_IMPORT_TITLE;
    importBtn.hidden = true;
    importBtn.addEventListener('click', requestPrImport);
    inner.appendChild(importBtn);
    state.prImportBtn = importBtn;

    const pushBtn = document.createElement('button');
    pushBtn.id = 'push-request-btn';
    pushBtn.type = 'button';
    pushBtn.textContent = 'push を依頼';
    pushBtn.title = PUSH_REQUEST_TITLE;
    pushBtn.disabled = state.readOnlyMode;
    pushBtn.addEventListener('click', requestPush);
    inner.appendChild(pushBtn);
    state.pushRequestBtn = pushBtn;
  }

  const finishBtn = document.createElement('button');
  finishBtn.id = 'finish-btn';
  finishBtn.type = 'button';
  finishBtn.textContent = 'レビュー終了';
  finishBtn.title = 'レビューを終了する（コメント待機とサーバーを停止）';
  finishBtn.addEventListener('click', finishReview);
  inner.appendChild(finishBtn);

  const gear = document.createElement('button');
  gear.id = 'settings-btn';
  gear.type = 'button';
  gear.textContent = '⚙';
  gear.title = '設定';
  gear.addEventListener('click', function (e) {
    e.stopPropagation();
    if (state.settingsPanel) closeSettingsPanel();
    else openSettingsPanel();
  });
  inner.appendChild(gear);

  // Click anywhere outside closes the panel.
  document.addEventListener('click', function (e) {
    if (state.settingsPanel && !state.settingsPanel.contains(e.target)) closeSettingsPanel();
  });
}

// Ask the agent to push the current branch. Posted as an overall comment
// (file: null) so it travels through wait-comments like any other comment
// and stays visible in the overall-comments section until resolved.
const PUSH_REQUEST_PREFIX = '【push依頼】';
const PUSH_REQUEST_TITLE = '現在のブランチの push をエージェントに依頼する（全体コメントとして送信）';
function requestPush() {
  if (state.readOnlyMode) return;
  const msg =
    'エージェントに push を依頼しますか？\n' +
    '全体コメントとして送信され、エージェントが現在のブランチを push します。\n' +
    '未コミットの変更がある場合は、先にコミット案が返信されます（返信で指示するまでコミットしません）。';
  if (!confirm(msg)) return;
  const btn = state.pushRequestBtn;
  if (btn) btn.disabled = true;
  api('POST', '/api/comments', {
    body: PUSH_REQUEST_PREFIX + '現在のブランチを push してください。',
    intent: 'fix',
  }).then(function () {
    refresh();
  }).catch(function (err) {
    alert('push 依頼の送信に失敗しました: ' + err);
  }).then(function () {
    // 送信中に読み取り専用へ切り替わっていたら無効のままにする。
    if (btn) btn.disabled = state.readOnlyMode;
  });
}

// Ask the agent to import the PR/MR's review comments into this review and
// reply to each with its view. Posted as an overall question comment, so the
// agent answers without touching code; fixing a finding afterwards goes
// through the usual 「🔧 修正を依頼」 button on that thread.
const PR_IMPORT_PREFIX = '【PRコメント取込依頼】';
const PR_IMPORT_TITLE =
  'PR/MR のコメントを取り込み、各スレッドにエージェントの見解を返すよう依頼する（コードは変更しない）';
function requestPrImport() {
  if (!state.prUrl) return;
  const msg =
    'PR/MR のコメントの取込をエージェントに依頼しますか？\n' +
    '全体コメントとして送信され、エージェントがコメントを取り込んで各スレッドに見解を返します。';
  if (!confirm(msg)) return;
  const btn = state.prImportBtn;
  if (btn) btn.disabled = true;
  api('POST', '/api/comments', {
    body: PR_IMPORT_PREFIX + state.prUrl + ' のコメントを取り込み、各スレッドに見解を返してください。',
    intent: 'question',
  }).then(function () {
    refresh();
  }).catch(function (err) {
    alert('取込依頼の送信に失敗しました: ' + err);
  }).then(function () {
    if (btn) btn.disabled = false;
  });
}

// End the review from the browser. The server dismisses untouched AI
// findings, signals wait-comments to exit, and then shuts itself down —
// so stop polling and cover the page with a done overlay.
function finishReview() {
  const msg =
    'レビューを終了しますか？\n' +
    '未対応の AI 指摘は見送り（dismissed）になり、コメント待機とサーバーを停止します。';
  if (!confirm(msg)) return;
  api('POST', '/api/finish', {}).then(function () {
    if (state.refreshTimer) {
      clearInterval(state.refreshTimer);
      state.refreshTimer = null;
    }
    connState.textContent = 'レビューを終了しました';
    const overlay = document.createElement('div');
    overlay.id = 'finish-overlay';
    overlay.innerHTML =
      '<div class="finish-box">' +
      '<div class="finish-title">レビューを終了しました</div>' +
      '<div class="finish-note">サーバーは停止しました。このタブは閉じて構いません。<br>' +
      'レビューを再開するには agent-review-kit generate / serve を再実行してください。</div>' +
      '</div>';
    document.body.appendChild(overlay);
  }).catch(function (err) {
    alert('レビュー終了に失敗しました: ' + err);
  });
}

/* ---------- back to top ---------- */

function scrollWindowToTop() {
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

// トップバー左上の「agent-review-kit」を押すと、そのページの先頭に戻る。
// 戻り方（どの要素をスクロールするか）はページごとに呼び出し側が渡す。
export function setupBrandScrollTop(scrollToTop: () => void) {
  const brand = document.querySelector<HTMLElement>('#topbar .brand');
  if (!brand) return;
  brand.classList.add('brand-scroll-top');
  brand.title = 'ページの先頭へ';
  brand.setAttribute('role', 'button');
  brand.tabIndex = 0;
  brand.addEventListener('click', scrollToTop);
  brand.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    scrollToTop();
  });
}

// Fixed round button (bottom-right) that scrolls to the top. Shown only once
// the page is scrolled past a threshold so it stays out of the way otherwise.
// The topbar brand scrolls to the same place.
function setupScrollTop() {
  const btn = document.createElement('button');
  btn.id = 'scroll-top';
  btn.type = 'button';
  btn.title = 'TOPへ戻る';
  btn.setAttribute('aria-label', 'ページ上部へ戻る');
  btn.textContent = '↑';
  btn.addEventListener('click', scrollWindowToTop);
  document.body.appendChild(btn);
  setupBrandScrollTop(scrollWindowToTop);

  const THRESHOLD = 400;
  function update() {
    const y = window.pageYOffset || window.scrollY || 0;
    btn.classList.toggle('visible', y > THRESHOLD);
  }
  window.addEventListener('scroll', update, { passive: true });
  update();
}

// Standalone views: /commit/<sha> (window.__COMMIT__), /snapshot/<id>
// (window.__SNAPSHOT__), /file/<path> (window.__FILE__) and /files
// (window.__TREE__). All reuse the read-only renderers and skip the
// interactive review chrome — no topbar controls or reloads. Bail out before
// any of that is wired. The snapshot page alone polls comments: questions
// asked on it are answered under its lines, and the answer arrives later.
function main() {
  if (window.__COMMIT__ || window.__SNAPSHOT__ || window.__FILE__ || window.__TREE__) {
    restorePersistedWidths();
    if (window.__COMMIT__) renderCommitPage();
    else if (window.__SNAPSHOT__) renderSnapshotPage();
    else if (window.__FILE__) renderFilePage();
    else renderTreePage();
    setupScrollTop();
    if (window.__SNAPSHOT__) {
      refresh();
      state.refreshTimer = setInterval(refresh, 3000);
    }
    return;
  }

  // HTML document review (/doc/<id>): its own layout and refresh loop; none
  // of the diff chrome below applies.
  if (DOC) {
    initDocMode();
    return;
  }

  restorePersistedWidths();
  setupTopbarControls();
  restoreCommentsHidden();
  restoreIgnoreWhitespace();
  setupLineJumpLinks();
  setupDefinitionJump();
  // `/?file=...&line=...` で開かれたら、確認済みの折りたたみが反映された後に飛ぶ
  Promise.resolve(renderDiff()).then(function () { jumpToLocation(location.search); });
  refresh();
  state.refreshTimer = setInterval(refresh, 3000);
  setupScrollTop();
}

main();
