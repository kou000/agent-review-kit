/* Page context and shared mutable state.
 *
 * The server-rendered pages inject exactly one window.__*__ payload (see
 * src/render.ts); DIFF/DOC are read once here and shared by every module.
 * ES module import bindings cannot be reassigned from another module, so
 * every top-level `let` that used to be reassigned across sections of the
 * old single-file app.js lives here as a property of `state` instead. */

export const DIFF = window.__DIFF__ || { files: [], base: null, generatedAt: '' };
// 空白の変更も含む通常の差分。DIFF.files は「空白の変更を無視」の切り替えで
// 表示中の側に差し替わる（app.ts の setIgnoreWhitespace）ので、表示に依らない
// 処理（確認済みのハッシュ）はこちらを使う。
export const FULL_FILES = DIFF.files;
// HTML document review mode (/doc/<id>): set by renderDocumentHtml. The
// document body renders in an iframe; all review chrome stays out here.
export const DOC = window.__DOC__ || null;
export const app = document.getElementById('app');
export const badge = document.getElementById('unresolved-badge');
export const diffMeta = document.getElementById('diff-meta');
export const connState = document.getElementById('conn-state');

export const state: any = {
  comments: [],
  refreshTimer: null, // 3s polling handle; cleared when the review finishes
  selection: null, // {file, side, anchor:{line,diffLine}, head:{line,diffLine}}
  openForm: null, // form row element currently shown
  dragging: false,
  // Multiple files can be pinned at once; each becomes a panel in a right-side
  // horizontal stack. `pins` holds them in visual left→right order (oldest
  // first, newest appended at the right edge). `width` is a viewport percentage.
  pins: [], // [{ index, width, el }]
  pinStack: null, // right-side flex-row container (created lazily)
  viewed: {}, // { [filePath]: contentHash } for currently-viewed files
  fileHashes: {}, // { [filePath]: contentHash } for the current diff
  intentSeq: 0,
  // Mirrors settings.readOnlyMode, refreshed by applySettings on every poll.
  readOnlyMode: false,
  // Per-file gap controllers for the main (interactive) diff table, rebuilt on
  // every renderDiff. renderComments uses them (via tryExpandTo) to reveal a
  // commented line that is hidden inside a still-collapsed gap.
  expanders: {},
  sidebarBuilt: false,
  // Settled threads live in a collapsed section at the bottom of the list, the
  // same idea as the 確認済み file section. In-memory only: the list re-renders
  // on every refresh, and defaulting back to collapsed is the useful default.
  resolvedListOpen: false,
  // Directories folded in the sidebar file tree ({ [scope + ':' + dirPath]:
  // true }; see renderTreeNode). In-memory only, like resolvedListOpen: the
  // tree re-renders on every viewed toggle and must keep the folds.
  treeDirCollapsed: {},
  // Persisted thread-collapse toggles; loaded from localStorage in threads.ts.
  threadCollapse: {},
  // Long threads whose folded replies the reader revealed, as the id of the
  // oldest revealed reply ({ [topId]: replyId }; see threadFold.ts).
  // In-memory only, like resolvedListOpen: survives the polling re-render, and
  // a page reload folds them again.
  threadFoldOpen: {},
  // Long comment bodies the reader expanded ({ [commentId + ':body' |
  // ':response']: true }; see commentFold.ts). In-memory only, like
  // threadFoldOpen.
  commentFoldOpen: {},
  toastStack: null,
  lastCommentsJson: '',
  // 全コメント非表示トグル（diff ページ）。localStorage 復元は app.ts の
  // restoreCommentsHidden。doc ページは docPanelCollapsed が同じ役割を担う。
  commentsHidden: false,
  commentsToggleBtn: null, // topbar の「コメントを隠す/表示」ボタン
  // 「空白の変更を無視」トグル（diff ページ）。localStorage 復元は app.ts の
  // restoreIgnoreWhitespace。wsFiles は DIFF.ignoreWhitespaceFiles を
  // DIFF.files と同じ並びに揃えたもの（初回の ON で作る。whitespace.ts）。
  ignoreWhitespace: false,
  ignoreWhitespaceBtn: null,
  wsFiles: null,
  modeBadge: null,
  pushRequestBtn: null, // topbar の「push を依頼」ボタン（読み取り専用中は無効化）
  prLink: null, // topbar の PR/MR リンク（set-pr で登録されたときだけ表示）
  prImportBtn: null, // topbar の「PRコメント取込」ボタン（PR/MR 登録中だけ表示）
  prUrl: null, // 登録中の PR/MR の URL（取り込み依頼の本文に入れる）
  // settings.prPendingCommentEnabled の写し。PR/MR 登録中と合わせて
  // 「PR に下書き投稿」ボタンの表示条件になる（app.ts の syncPrPendingButtons）。
  prPendingCommentEnabled: false,
  projectDirLabel: null, // topbar のレビュー対象ディレクトリ（worktree の見分け用）
  projectDirCopyBtn: null, // その右のパスコピーボタン（パス取得前は非表示）
  projectDir: '',
  branchLabel: null,
  settingsPanel: null,
  // ---- HTML document review (/doc/<id>) ----
  docFrame: null, // iframe element
  docFrameWired: false, // load fired and listeners attached
  docThreadsEl: null, // right-panel threads container
  docFormSlot: null, // right-panel slot for the comment form
  docCountEl: null, // right-panel comment count heading
  docPickMode: false,
  docPickBtn: null,
  docFloatBtn: null, // floating「コメント」button over a text selection
  docHoverEl: null, // element currently outlined in pick mode
  docLayoutEl: null, // .doc-layout root; carries the panel-collapsed class
  docReopenBtn: null, // right-edge tab shown while the panel is collapsed
  docPanelCollapsed: false, // mirrored into the iframe as ark-marks-hidden
};
