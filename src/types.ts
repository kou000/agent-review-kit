export type CommentStatus =
  | 'open'
  | 'seen'
  // The agent has the comment and work is still running in the background
  // (e.g. delegated to a subagent); it promises to reply when done. Set only
  // by the agent (`resolve-comment --status working`). Counts as agent work
  // exactly like seen (unresolved badge, 未解決 thread state), but it is
  // never delivered by wait-comments — not even with --resume — since the
  // agent already holds it. review-hub nudges a thread left working too long
  // (see hub/lib/agentWatch.js).
  | 'working'
  | 'fixed'
  | 'answered'
  | 'wontfix'
  | 'resolved'
  // An AI review finding the user never acted on. Set in bulk when the review
  // is finished (POST /api/finish). Not a resolution — the UI keeps it in
  // 要確認 — but it isn't work left for the agent either, so it stays out of
  // the unresolved count and wait-comments never delivers it.
  | 'dismissed';

export const COMMENT_STATUSES: CommentStatus[] = [
  'open',
  'seen',
  'working',
  'fixed',
  'answered',
  'wontfix',
  'resolved',
  'dismissed',
];

// Who wrote a comment. 'agent' marks AI review findings posted via
// `add-comment`; they are skipped by wait-comments (only replies from the
// user flow to the agent) and auto-dismissed on finish. Comments without an
// author field (older comments.json files) are treated as 'user'.
export type CommentAuthor = 'user' | 'agent';

export function commentAuthor(c: ReviewComment): CommentAuthor {
  return c.author ?? 'user';
}

// What the user wants done with a comment, chosen in the comment form.
// 'fix' = the normal path (triage the body, fix what needs fixing);
// 'question' = answer only — investigate and reply with `--status answered`,
// never touch code. This is the per-comment analog of
// ReviewSettings.readOnlyMode and is enforced the same way (by the skill).
// Omitted (older comments.json, `add-comment`) = unspecified: triage by body,
// exactly as before this field existed.
export type CommentIntent = 'fix' | 'question';

// One Shiki token of a highlighted comment code fence: `t` is the token text,
// `s` the inline style exactly as styleAttr() (highlight.ts) emits it, e.g.
// "color:#79c0ff" or "color:#ff7b72;font-style:italic". Omitted = unstyled.
export interface FenceToken {
  t: string;
  s?: string;
}

// Server-side highlighting of the ``` code fences in a comment body or agent
// reply, stored next to the text so the browser never needs Shiki. One entry
// per fence in source order; null = that fence could not be highlighted
// (unknown language or Shiki failure) and renders as plain escaped text. Each
// fence is lines of tokens, mirroring codeToTokensBase's output shape. The
// client treats the whole structure as untrusted — comments.json can be
// edited by hand — so token text is escaped and styles are validated before
// anything reaches the DOM (see client/markdown.ts).
export type CommentFences = Array<{ lines: FenceToken[][] } | null>;

export interface AgentResponse {
  message: string;
  updatedAt: string;
  // Full 40-hex sha of the commit that carries this fix, when the agent
  // resolved with --commit. The UI renders it as a link to /commit/<sha>,
  // which opens that commit's diff in a new tab. Omitted = no linked commit.
  commit?: string;
  // Inline images attached to the reply, each a self-contained base64 data URI
  // (e.g. "data:image/png;base64,..."). The agent supplies them via --image;
  // the UI renders each as an <img> below the message. Only data: image URIs
  // are accepted (validated at write time and again in the client). Omitted =
  // no images. Kept optional for backward compatibility with older
  // comments.json files.
  images?: string[];
  // Id of the snapshot (see SnapshotMeta) that carries this fix, when the
  // agent resolved with --snapshot. The UI renders it as a link to
  // /snapshot/<id>. Lets a fix be reviewed as its own diff page without
  // creating a commit on the branch. Omitted = no linked snapshot.
  snapshot?: string;
  // Highlighting for the ``` fences in `message`, computed at resolve time
  // after the same "\n"-literal normalization the client applies before
  // rendering (unescapeNl in client/dom.ts), so fence positions line up.
  // Omitted = no highlightable fences. See CommentFences.
  fences?: CommentFences;
}

// Where an HTML-review comment points inside the rendered document. Captured
// by the browser at comment time; re-resolved (selector first, then text
// search with context) on every render, so a re-published document keeps its
// comments as long as the target still exists. Unresolvable targets render in
// the "位置を特定できないコメント" section — never dropped.
export interface HtmlTarget {
  // 'element' = a whole element was picked; 'text' = a drag-selected range.
  kind: 'element' | 'text';
  // CSS selector path of the target element (element comments) or of the
  // element containing the selection (text comments).
  selector: string;
  // Lowercase tag name of that element (fallback matching + display).
  tag: string;
  // Human-readable label shown in comment cards, e.g. 'h2 「認証フロー」'.
  label: string;
  // Element comments: leading text of the element, used to re-find it when
  // the selector no longer matches after a re-publish.
  elementText?: string;
  // Text comments: the exact selected text and its surrounding context in
  // document order, used to re-locate (and disambiguate) the range.
  selectedText?: string;
  contextBefore?: string;
  contextAfter?: string;
}

// A snapshot of the code a diff comment was written against, captured by the
// browser from the rendered diff at comment time and never recomputed. Line
// anchors drift: as fixes land the review is regenerated and the comment's
// startLine/endLine no longer point at the same code, so the text itself is
// the only durable record of what was being pointed at. `lines` are the
// commented lines; `before`/`after` are the contiguous lines that surrounded
// them on screen, so the reader sees the neighborhood and not just the
// selection. Numbering follows from the comment's own anchor: `before` ends at
// startLine - 1, `after` starts at endLine + 1. Omitted when the range was not
// fully part of the rendered diff (nothing to snapshot), for overall/document
// comments (no anchor), and for older comments.json files.
export interface CommentCodeSnapshot {
  before: string[];
  lines: string[];
  after: string[];
  // Shiki tokens for the whole block (before + lines + after, concatenated),
  // one entry per line, computed server-side when the comment is created —
  // the same trick CommentFences uses, so the browser never needs Shiki. The
  // text above stays the source of truth: the client renders a token line only
  // when its token texts reassemble that line exactly, and falls back to
  // escaped plain text otherwise. `wait-comments` strips this field before
  // delivery (colour tokens are of no use to an agent and would only cost it
  // context). Omitted when the file's language is unknown or Shiki failed.
  tokens?: FenceToken[][];
}

// Where on a /snapshot/<id> page a reply was written: the lines of that fix's
// diff the user selected. A reply's own anchor is copied from its parent, so
// without this the position would survive only as text in the body. The
// snapshot page uses it to show the reply (and the agent's answer) under the
// same lines. Line numbers are those of the snapshot's patch, so they keep
// pointing at the right rows of that page even after later fixes move the
// working tree on.
export interface SnapshotAnchor {
  // Id of the snapshot (see SnapshotMeta) whose page the reply was written on.
  snapshotId: string;
  file: string;
  side: 'old' | 'new';
  startLine: number;
  endLine: number;
}

export interface ReviewComment {
  id: string;
  // An "overall" comment is not tied to any file or line: file/side and all
  // line numbers are null. A line/range comment has all of them set. A
  // "file-level" comment sits between the two: `file` names a file but side
  // and every line number are null, because the anchor is the whole file (the
  // UI renders it under the file header, not inside the diff table).
  file: string | null;
  side: 'old' | 'new' | null;
  startLine: number | null;
  endLine: number | null;
  startDiffLine: number | null;
  endDiffLine: number | null;
  body: string;
  status: CommentStatus;
  createdAt: string;
  updatedAt: string;
  // See CommentIntent. Omitted = unspecified (triage by body).
  intent?: CommentIntent;
  agentResponse?: AgentResponse;
  // HTML-review comment: the id of the published document (see
  // HtmlDocumentMeta) this comment belongs to. Diff-review comments omit it.
  // file/side/line fields are all null for document comments.
  documentId?: string | null;
  // Anchor inside the rendered document. null/omitted = a comment on the
  // whole document (the HTML-review analog of an overall comment).
  htmlTarget?: HtmlTarget | null;
  // Images the user pasted into the comment form, as ids of files stored
  // under the branch's images/ directory (served at /api/images/<id>).
  // Deliberately NOT data URIs: comments.json stays small, and wait-comments
  // delivers these as file paths so the agent's context only ever carries a
  // path (it Reads the file when it actually needs the pixels). Omitted = no
  // images (backward compatible).
  images?: string[];
  // Highlighting for the ``` fences in `body`, computed server-side when the
  // comment is created (and recomputed when the body is edited). Omitted =
  // no highlightable fences (backward compatible). See CommentFences.
  fences?: CommentFences;
  // The code this comment was written against, as it looked at comment time.
  // See CommentCodeSnapshot. Replies inherit it from their thread's top-level
  // comment, alongside the anchor, so a reply delivered on its own still says
  // which code it is about. Omitted = no snapshot (backward compatible).
  code?: CommentCodeSnapshot;
  // A reply to another comment. When set, this comment's anchor (file/side/all
  // line numbers) is copied from its parent, and parentId always points at a
  // top-level comment (threads are one level deep). Omitted/null = top-level.
  parentId?: string | null;
  // See SnapshotAnchor. Only replies carry it. Omitted = not written on a
  // snapshot page (backward compatible).
  snapshotAnchor?: SnapshotAnchor;
  // See CommentAuthor. Omitted = 'user' (backward compatible).
  author?: CommentAuthor;
  // A review comment imported from the PR/MR (see ExternalSource). Imported
  // comments are posted with author 'agent', so they follow the AI-finding
  // flow; this field only changes how they are labeled and deduplicates
  // re-imports. Omitted = not imported.
  external?: ExternalSource;
  // Soft delete. Deleted comments stay in comments.json (recoverable by
  // hand-editing) but are hidden from the UI, excluded from status counts and
  // never delivered by wait-comments. Omitted/false = live.
  deleted?: boolean;
  // Auto-recorded notification of a manual edit (POST /api/edit): the user
  // hand-changed the file from the browser. Hidden from the UI and excluded
  // from status counts (it is a notification, not review feedback), but still
  // delivered by wait-comments so the agent learns the file changed on disk.
  manualEdit?: boolean;
}

export interface CommentsFile {
  comments: ReviewComment[];
}

export type PrProvider = 'github' | 'gitlab';

// Where an imported comment came from on the PR/MR. `id` is the provider's
// id of the thread (GitHub: the first review comment's id; GitLab: the
// discussion id) and is unique per branch, so importing the same thread twice
// returns the existing comment instead of adding a duplicate.
export interface ExternalSource {
  provider: PrProvider;
  author: string;
  url: string;
  id: string;
}

// The PR/MR opened for the review branch (branches/<slug>/pr.json), set by
// the agent with `set-pr` after it creates one. Shown as a link in the diff
// page header, and the "PRコメント取込" button only appears while it is set.
export interface PrLink {
  url: string;
  provider: PrProvider;
  number: number;
  setAt: string;
}

// Persisted "確認済み" (GitHub "Viewed") state, one file per review branch
// (branches/<slug>/viewed.json). Maps a file path to the content hash it had
// when the user marked it viewed; a file counts as viewed only while its
// current diff hash still matches (see reconcileViewed), so a file whose diff
// changed automatically reverts to unviewed. Moved off browser localStorage so
// marks survive a server restart on a different port.
export interface ViewedFile {
  viewed: Record<string, string>;
}

// Personal memo on the diff page, one per review branch
// (branches/<slug>/memo.json). For the reviewer only: it lives outside
// comments.json and settings.json, the files wait-comments delivers from, so
// it never reaches the agent.
export interface MemoFile {
  text: string;
  updatedAt?: string;
}

export interface ReviewState {
  base: string | null;
  generatedAt: string;
}

// Persisted to .agent-review/settings.json, edited from the browser via
// GET/PUT /api/settings. Missing file or missing keys fall back to defaults
// (DEFAULT_SETTINGS, per-user overridable via .agent-review/.env — see
// envDefaults.ts), so the file only ever needs to hold what the user changed.
export interface ReviewSettings {
  // When false, `snapshot create` becomes a no-op (exits with
  // {"status":"skipped"}), so no per-fix diff pages are produced.
  snapshotsEnabled: boolean;
  // Review-only mode for someone else's MR: the agent answers comments but
  // must not modify code. Enforced by the skill; surfaced as a badge in the UI.
  readOnlyMode: boolean;
  // When false, the viewed-state reconcile keeps marks even after a file's
  // diff changes; only manual toggles clear them.
  viewedAutoReset: boolean;
  // When true, every wait-comments "received" delivery carries a `note` field
  // holding deliveryNoteText. Skill-file instructions decay with context
  // distance; a note riding along with the comments sits right next to the
  // data it applies to.
  deliveryNoteEnabled: boolean;
  // The `note` text itself, freely editable. Defaults to the delegate-to-
  // subagents instruction below; empty means no note even while enabled.
  deliveryNoteText: string;
  // URI template for the 「VS Code で開く」 buttons (review sidebar / /files
  // page): `{path}` is replaced with the project directory. Machine-local path
  // translation, so it is env-file only — deliberately NOT in the PUT
  // /api/settings allow-list (the browser must not be able to rewrite a URI it
  // then puts in an href). The client only renders the button for an
  // editor-scheme URI (see client/diff/editorLink.ts).
  editorUriTemplate: string;
  // Shows the 「PR に下書き投稿」 buttons (comment cards and the line comment
  // form) while a PR/MR is registered with `set-pr`. They post a comment whose
  // body starts with 【PR Pending コメント依頼】, asking the agent to add it to
  // the PR/MR as a pending (unpublished) review comment. Only meant for
  // reviewing someone else's PR/MR (the my-interactive-review-peer skill
  // turns it on via PUT /api/settings or `serve --pr-pending-comment`), so it
  // is deliberately NOT in the browser's settings panel.
  prPendingCommentEnabled: boolean;
}

export const DEFAULT_SETTINGS: ReviewSettings = {
  snapshotsEnabled: true,
  readOnlyMode: false,
  viewedAutoReset: true,
  deliveryNoteEnabled: false,
  deliveryNoteText:
    '修正を伴うコメントは、メインセッションで直接コードを編集せず、Agent ツールでサブエージェントに委譲すること（1件だけでも委譲する）。' +
    '複数件ある場合は1つのメッセージで並行起動し、完了を待たずに次のコメントの委譲へ進む。' +
    'メインセッションは委譲・回答・対応記録（resolve-comment）のオーケストレーションに徹する。',
  // WSL のリポジトリを Windows 側の VS Code で開くなら
  // 'vscode://vscode-remote/wsl+Ubuntu{path}'、Cursor なら 'cursor://file{path}'
  // のように ~/.agent-review/.env の ARK_EDITOR_URI_TEMPLATE で差し替える。
  editorUriTemplate: 'vscode://file{path}',
  prPendingCommentEnabled: false,
};

// One captured fix: a git-format patch stored under the current branch's
// .agent-review/branches/<slug>/snapshots/ directory.
// seq is a 1-based counter that fixes the chronological replay order (the
// patch files are also prefixed with it, e.g. 0001_snap_xxx.patch).
export interface SnapshotMeta {
  id: string;
  seq: number;
  // The review comment this fix responds to.
  commentId: string;
  title?: string;
  createdAt: string;
  // File name relative to the snapshots directory.
  patchFile: string;
  // Git tree object of the post-fix state (the patch's new side), when known.
  // Lets the /snapshot page embed full-file content for context expansion.
  // Absent for patches imported via --patch-file and for older snapshots.
  tree?: string;
}

export interface SnapshotIndex {
  // Working-tree state at the FIRST `snapshot begin` of the review, as a git
  // tree sha. A per-comment commit replay restores this state first, then
  // applies the patches in seq order — required for a clean replay when the
  // review started with uncommitted changes (patch #1's context lines exist
  // in this tree, not in HEAD).
  baselineTree?: string;
  snapshots: SnapshotMeta[];
}

// One published HTML document under review (an agent-generated plan, design
// doc, report, ...). The HTML body is stored verbatim next to the index as
// documents/<id>.html and only ever served under a no-script CSP (see
// server.ts); re-publishing the same id bumps `revision`, which the browser
// polls to reload the rendered view.
export interface HtmlDocumentMeta {
  id: string;
  title: string;
  // 1-based, incremented on every publish of the same id.
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface HtmlDocumentIndex {
  documents: HtmlDocumentMeta[];
}

// Presence of the current branch's finished.json means the review was ended
// from the browser (POST /api/finish): wait-comments exits with status
// "finished" and the server shuts down. `generate` deletes the file, starting
// a new review.
export interface FinishState {
  finishedAt: string;
}

export interface DiffCell {
  line: number;
  text: string;
  diffLine: number;
  kind: 'context' | 'add' | 'del';
  // Pre-highlighted inner HTML for this line, baked at generate time by Shiki
  // (github-dark, inline styles). The client renders it verbatim after the
  // +/-/space prefix span. Omitted when the file's language is unsupported or
  // highlighting failed, in which case the client falls back to escaped text.
  // A modified del/add line also carries word-del / word-add spans around its
  // changed ranges (bakeWordDiff), set even for unhighlighted languages.
  html?: string;
}

export interface DiffRow {
  left: DiffCell | null;
  right: DiffCell | null;
}

export interface DiffHunk {
  header: string;
  rows: DiffRow[];
}

export type FileStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'binary';

export interface FileDiff {
  path: string;
  oldPath: string;
  status: FileStatus;
  hunks: DiffHunk[];
  // Full new-side (working tree) content at generate time, one entry per line.
  // Enables GitHub-style context expansion in the review UI. Omitted for
  // deleted/binary files and files over the embed size cap.
  newLines?: string[];
  // Pre-highlighted inner HTML for each newLines entry (parallel array, baked by
  // Shiki at generate time). Lets expanded context rows match the highlighted
  // diff rows. Omitted when the language is unsupported or highlighting failed.
  newLinesHtml?: string[];
}

export interface DiffData {
  base: string | null;
  // 画面に出す base の名前と解決済みのコミット（generate のレビューページだけ。
  // resolveBaseInfo 参照）。ハッシュで渡された base はブランチ名が分かったとき
  // だけ baseName を持つ。古い review.html と /commit・/snapshot のページには無い。
  baseName?: string;
  baseSha?: string;
  generatedAt: string;
  files: FileDiff[];
  // 同じ範囲を `git diff -w`（空白の変更を無視）で取った差分。レビュー画面の
  // 「空白の変更を無視」トグルで files と描画を入れ替える。newLines /
  // newLinesHtml は files の同じパスと同一なので埋め込まず、ブラウザが files
  // から引き継ぐ（HTML の肥大化を避ける）。空白だけを変えたファイルはここに
  // 現れない。generate のレビューページだけが持ち、/commit・/snapshot の
  // ページでは省略。
  ignoreWhitespaceFiles?: FileDiff[];
}
