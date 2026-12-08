import { execFileSync } from 'child_process';
import { DiffCell, DiffRow, FileDiff } from './types';

function git(args: string[], cwd: string): string {
  // core.quotePath=false: 非ASCIIパス（日本語ファイル名等）をオクタルエスケープ
  // せず素の UTF-8 で出力させる。エスケープされたままだとパス表示が壊れ、
  // working tree からの newLines 埋め込み（コンテキスト展開）も失敗する。
  return execFileSync('git', ['-c', 'core.quotePath=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
}

// Run git and return stdout regardless of exit status. `git diff --no-index`
// exits 1 whenever the two inputs differ (its documented "differences found"
// signal, not an error), so the throwing `git()` helper can't be used for it.
function gitAllowDiffExit(args: string[], cwd: string): string {
  try {
    return git(args, cwd);
  } catch (err) {
    // execFileSync surfaces the child's stdout on the thrown error; a genuine
    // failure (invalid path, not a repo) yields empty stdout, so returning it
    // is a safe no-op in that case.
    const stdout = (err as { stdout?: Buffer | string }).stdout;
    if (stdout == null) throw err;
    return typeof stdout === 'string' ? stdout : stdout.toString('utf8');
  }
}

// Repository files for the repo-file viewer: tracked (--cached) plus
// untracked-but-not-ignored (--others --exclude-standard), the same boundary
// as runUntrackedDiff — a brand-new file that shows up in the diff must also
// show up in the tree. -z avoids git's path quoting so non-ASCII names come
// through verbatim. The list doubles as the serving allowlist: no traversal,
// no .agent-review internals (self-ignored by generate/publishHtml, so
// --exclude-standard drops them), no ignored secrets like .env.
export function runGitLsFiles(cwd: string): string[] {
  return git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'], cwd)
    .split('\0')
    .filter((p) => p.length > 0);
}

// Whether cwd sits inside a git work tree. Used to tell a genuine `git grep`
// failure (invalid regex → 400) apart from「そもそも git リポジトリでない」,
// which every repo-file endpoint answers with an empty result instead.
export function isGitRepo(cwd: string): boolean {
  try {
    git(['rev-parse', '--is-inside-work-tree'], cwd);
    return true;
  } catch {
    return false;
  }
}

/* ---------- repo-file grep (search box on the /files page) ---------- */

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

export interface GrepOutcome {
  results: GrepMatch[];
  truncated: boolean; // 上限に達して打ち切ったか
}

export interface GrepOptions {
  regex?: boolean; // 既定はリテラル検索 (-F)
  caseSensitive?: boolean; // 既定は大文字小文字を区別しない (-i)
}

// 検索語の長さ上限（リクエストの検証は呼び出し側）。
export const MAX_GREP_QUERY_CHARS = 200;
// 返す結果の総行数上限。git grep の -m はファイル毎なので、全体で切るのは
// こちらの責任。
export const MAX_GREP_RESULTS = 500;
// 1 マッチ行の表示文字数上限（minify 済みの長大な行で応答が膨らむのを防ぐ）。
export const MAX_GREP_LINE_CHARS = 400;

// `git grep` across the repository. Tracked files ONLY (git grep's default),
// deliberately narrower than the repo-file tree/viewer (runGitLsFiles), which
// also lists untracked files: the accepted asymmetry is that search skips
// untracked files. Ignored secrets and .agent-review internals stay out
// either way, and -I keeps binaries out. The query always goes
// in behind `-e`, never as a bare argument, so a value starting with '-' can
// never be taken for an option.
export function runGitGrep(query: string, opts: GrepOptions, cwd: string): GrepOutcome {
  // -z makes each match a `path\0line\0text` record, so a path containing ':'
  // still parses unambiguously (same reason runGitLsFiles uses it).
  const args = ['grep', '-n', '--no-color', '-I', '-z'];
  // -E: git grep の既定は POSIX 基本正規表現(BRE)で ( | + ? がリテラル扱いに
  // なるため、ripgrep や GitHub と同じ拡張正規表現(ERE)を明示する。
  if (opts.regex) args.push('-E');
  else args.push('-F');
  if (!opts.caseSensitive) args.push('-i');
  args.push('-e', query);
  let out: string;
  try {
    out = git(args, cwd);
  } catch (err) {
    // exit 1 は「マッチなし」で、git grep の正常な結果。それ以外（不正な正規
    // 表現なら 128）は stderr を載せて投げ直し、呼び出し側が 400 にする。
    const e = err as { status?: number; stderr?: Buffer | string };
    if (e.status === 1) return { results: [], truncated: false };
    const stderr = e.stderr == null ? '' : e.stderr.toString().trim();
    throw new Error(stderr || String(err));
  }
  return parseGrepRecords(out);
}

// `git grep -n -z` の出力（`path\0line\0text` の行）を結果の配列にする。
function parseGrepRecords(out: string): GrepOutcome {
  const results: GrepMatch[] = [];
  let truncated = false;
  for (const record of out.split('\n')) {
    if (!record) continue;
    if (results.length >= MAX_GREP_RESULTS) {
      truncated = true;
      break;
    }
    const pathEnd = record.indexOf('\0');
    const lineEnd = record.indexOf('\0', pathEnd + 1);
    if (pathEnd < 0 || lineEnd < 0) continue;
    const line = parseInt(record.slice(pathEnd + 1, lineEnd), 10);
    if (!Number.isFinite(line)) continue;
    results.push({
      path: record.slice(0, pathEnd),
      line,
      text: record.slice(lineEnd + 1).slice(0, MAX_GREP_LINE_CHARS),
    });
  }
  return { results, truncated };
}

/* ---------- 定義へジャンプ（Rust / TypeScript・JavaScript / Python） ---------- */

// 定義を探す識別子として受け付ける形。正規表現にそのまま埋め込むので、
// 呼び出し側（サーバーの入口）でこの形に限って通す。
export const DEFINITION_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;

const SP = '[[:space:]]';
// 名前の後ろは識別子でない文字か行末に限り、前方一致を避ける。
const END = '([^A-Za-z0-9_$]|$)';

// 言語ごとの定義行のパターン（拡張正規表現 ERE。git grep の複数 -e は OR）と
// 探すファイルの pathspec。
const DEFINITION_LANGS = {
  // `pub(crate)` などの可視性と `const` / `async` / `unsafe` / `extern "C"` の
  // 修飾を前置きに許し、fn・struct・enum・trait・type・mod・union・static・
  // const の直後に名前が来る行。macro_rules! は別に足す。
  rust: {
    patterns(name: string): string[] {
      const vis = `(pub(\\([^)]*\\))?${SP}+)?`;
      const quals = `((default|const|async|unsafe|extern(${SP}+"[^"]*")?)${SP}+)*`;
      const kinds = `(fn|struct|enum|trait|type|mod|union|static(${SP}+mut)?|const)`;
      return [
        `^${SP}*${vis}${quals}${kinds}${SP}+${name}${END}`,
        `^${SP}*macro_rules!${SP}*${name}${END}`,
      ];
    },
    pathspecs: ['*.rs'],
  },
  // `export` / `export default` / `declare` を前置きに許す。function（async・
  // ジェネレーターを含む）・class（abstract を含む）・interface・type・enum
  // （const enum を含む）・namespace・module と、const / let / var の宣言
  // （`const f = () => ...` のアロー関数もここで拾う）。クラスやオブジェクトの
  // メソッドは `name(args) {` が呼び出しと見分けにくいので拾わない。
  typescript: {
    patterns(name: string): string[] {
      const pre = `^${SP}*(export${SP}+(default${SP}+)?)?(declare${SP}+)?`;
      return [
        `${pre}(async${SP}+)?function(${SP}*\\*${SP}*|${SP}+)${name}${END}`,
        `${pre}(abstract${SP}+)?class${SP}+${name}${END}`,
        `${pre}(const${SP}+)?enum${SP}+${name}${END}`,
        `${pre}(interface|type|namespace|module|const|let|var)${SP}+${name}${END}`,
      ];
    },
    pathspecs: ['*.ts', '*.tsx', '*.mts', '*.cts', '*.js', '*.jsx', '*.mjs', '*.cjs'],
  },
  // def（async def を含む。インデントされたメソッドも拾う）・class と、行頭の
  // 代入（モジュールの定数など。`X: int = 1` の型注釈付きも含み、`==` は除く）。
  python: {
    patterns(name: string): string[] {
      return [
        `^${SP}*(async${SP}+)?def${SP}+${name}${END}`,
        `^${SP}*class${SP}+${name}${END}`,
        `^${name}${SP}*(:[^=]*)?=([^=]|$)`,
      ];
    },
    pathspecs: ['*.py', '*.pyi'],
  },
};

export type DefinitionLang = keyof typeof DEFINITION_LANGS;

export function isDefinitionLang(v: string): v is DefinitionLang {
  return Object.prototype.hasOwnProperty.call(DEFINITION_LANGS, v);
}

// 名前から定義行を探す。言語サーバーは使わず `git grep` のパターン一致だけで
// 探すので、同名の定義はすべて候補として返す。
// /api/grep と違い未追跡のファイルも探す（--untracked。.gitignore の対象は
// 除かれる）: 作業中に足したばかりのファイルの定義にも飛べるようにする。
export function runGitDefinitionGrep(name: string, lang: DefinitionLang, cwd: string): GrepOutcome {
  const def = DEFINITION_LANGS[lang];
  const args = ['grep', '-n', '--no-color', '-I', '-z', '-E', '--untracked'];
  for (const pattern of def.patterns(name)) args.push('-e', pattern);
  args.push('--', ...def.pathspecs);
  let out: string;
  try {
    out = git(args, cwd);
  } catch (err) {
    const e = err as { status?: number };
    if (e.status === 1) return { results: [], truncated: false };
    throw err;
  }
  return parseGrepRecords(out);
}

/* ---------- 参照をたどる（Rust / TypeScript・JavaScript / Python） ---------- */

// 名前が使われている行を探す。定義へジャンプと同じ言語のファイルを、名前の
// 単語一致（-w。`Widget` は `Widgets` や `my_Widget` に一致しない）で探し、
// 定義の行（runGitDefinitionGrep が拾う行）は除く。言語サーバーは使わないので、
// 同名の別の識別子やコメント・文字列の中の一致も含む。探す範囲は定義へ
// ジャンプと同じく未追跡のファイルも含む（--untracked）。定義の行は上限で
// 切る前に除くので、件数の上限と truncated は参照の行だけで数える。
export function runGitReferenceGrep(name: string, lang: DefinitionLang, cwd: string): GrepOutcome {
  const def = DEFINITION_LANGS[lang];
  const args = ['grep', '-n', '--no-color', '-I', '-z', '-w', '-F', '--untracked', '-e', name];
  args.push('--', ...def.pathspecs);
  let out: string;
  try {
    out = git(args, cwd);
  } catch (err) {
    const e = err as { status?: number };
    if (e.status === 1) return { results: [], truncated: false };
    throw err;
  }
  // 各行は `path\0line\0text`。`path\0line\0` までを定義の行と突き合わせる。
  const definitions = new Set(
    runGitDefinitionGrep(name, lang, cwd).results.map((r) => `${r.path}\0${r.line}\0`)
  );
  const kept = out.split('\n').filter((record) => {
    const lineEnd = record.indexOf('\0', record.indexOf('\0') + 1);
    return lineEnd < 0 || !definitions.has(record.slice(0, lineEnd + 1));
  });
  return parseGrepRecords(kept.join('\n'));
}

/* ---------- 文字列に書かれたファイルパスへジャンプ ---------- */

// 受け付けるパスの長さ上限（リクエストの検証は呼び出し側）。
export const MAX_FILE_PATH_CHARS = 1000;

// 文字列に書かれたパスを探す形に揃える。先頭の `./` は取り除き、リポジトリの
// 外を指しうる形（空・長すぎる・絶対パス・`..` を含む・NUL やバックスラッシュを
// 含む）は null。呼び出し側（サーバーの入口）で null のものを弾く。
export function normalizeFilePathQuery(raw: string): string | null {
  const rel = raw.replace(/^(\.\/)+/, '');
  if (!rel || rel.length > MAX_FILE_PATH_CHARS) return null;
  if (rel.startsWith('/') || rel.includes('\0') || rel.includes('\\')) return null;
  if (rel.split('/').includes('..')) return null;
  return rel;
}

// パスからファイルを探す。リポジトリ直下からの相対パスで完全に一致するファイルが
// あればそれだけを返し、無ければ末尾がパス区切りの境界で一致するファイルを返す
// （`foo/bar.sql` は `x/foo/bar.sql` に一致し、`xfoo/bar.sql` には一致しない）。
// 探す範囲は runGitLsFiles（追跡中と未追跡。.gitignore の対象は除く）で、定義へ
// ジャンプの git grep --untracked と同じ。応答は定義へジャンプと同じ形にして
// クライアントの候補一覧・開く処理をそのまま使うため、line は 1、text は空。
export function findRepoFilesByPath(rel: string, cwd: string): GrepOutcome {
  const files = runGitLsFiles(cwd);
  const hits = files.includes(rel) ? [rel] : files.filter((f) => f.endsWith('/' + rel));
  return {
    results: hits.slice(0, MAX_GREP_RESULTS).map((f) => ({ path: f, line: 1, text: '' })),
    truncated: hits.length > MAX_GREP_RESULTS,
  };
}

// Synthesize an "added file" diff for every untracked (but not ignored) file, so
// brand-new files/directories that haven't been `git add`-ed yet still show up in
// the review. Ignored files are excluded via --exclude-standard (honors
// .gitignore). Each file is diffed against /dev/null, producing exactly the
// `diff --git … / new file mode …` shape parseUnifiedDiff already handles for
// added files — binary untracked files come through as "Binary files … differ",
// matching how tracked binaries are rendered.
function runUntrackedDiff(cwd: string, extraArgs: string[]): string {
  let listed: string;
  try {
    listed = git(['ls-files', '--others', '--exclude-standard', '-z'], cwd);
  } catch {
    return '';
  }
  const files = listed.split('\0').filter((p) => p.length > 0);
  let out = '';
  for (const file of files) {
    out += gitAllowDiffExit(
      ['diff', '--no-color', '--no-ext-diff', ...extraArgs, '--no-index', '--', '/dev/null', file],
      cwd
    );
  }
  return out;
}

export interface GitDiffOptions {
  // `git diff -w`: 行内の空白の違いを無視する（レビュー画面の「空白の変更を
  // 無視」用）。空白だけを変えたファイルは差分から消える。
  ignoreWhitespace?: boolean;
}

export function runGitDiff(
  base: string | undefined,
  cwd: string,
  opts: GitDiffOptions = {}
): string {
  const diffArgs = ['diff', '--no-color', '--no-ext-diff', ...(opts.ignoreWhitespace ? ['-w'] : [])];
  let tracked: string;
  if (base) {
    tracked = git([...diffArgs, base], cwd);
  } else {
    try {
      // Working tree vs HEAD: covers both staged and unstaged changes.
      tracked = git([...diffArgs, 'HEAD'], cwd);
    } catch {
      // Repo without any commit yet: fall back to index diff.
      tracked = git(diffArgs, cwd);
    }
  }
  // Untracked files are absent from every `git diff` variant above regardless of
  // --base (the base only moves the old side; untracked files have no old side
  // in either the index or any commit), so append them unconditionally.
  const untracked = runUntrackedDiff(cwd, opts.ignoreWhitespace ? ['-w'] : []);
  if (!untracked) return tracked;
  return tracked && !tracked.endsWith('\n') ? `${tracked}\n${untracked}` : tracked + untracked;
}

// A raw hex sha is the only shape we ever pass to git for a commit lookup. The
// value comes from comments.json (agent-written) and the /commit/<sha> URL, so
// it is validated against this before ever reaching execFile — belt to the
// suspenders of execFile already not going through a shell.
const SHA_RE = /^[0-9a-f]{4,40}$/;

export interface CommitMeta {
  sha: string; // canonical full sha
  shortSha: string;
  subject: string;
  author: string;
  date: string; // ISO
}

// Resolve a (possibly abbreviated) sha to its commit metadata. Throws if the
// value isn't a plausible sha or doesn't name a commit in this repo.
export function getCommitMeta(sha: string, cwd: string): CommitMeta {
  if (!SHA_RE.test(sha)) throw new Error(`invalid commit sha: ${sha}`);
  // %x00 = NUL field separator: subjects can contain anything but NUL.
  const out = git(
    ['show', '-s', '--no-color', '--date=iso', '--format=%H%x00%h%x00%s%x00%an%x00%ad', `${sha}^{commit}`],
    cwd
  );
  const [full, short, subject, author, date] = out.replace(/\n$/, '').split('\0');
  return { sha: full, shortSha: short, subject, author, date };
}

function tryGit(args: string[], cwd: string): string | null {
  try {
    return git(args, cwd).trim();
  } catch {
    return null;
  }
}

export interface BaseInfo {
  // 画面に出す比較元の名前。ref 名で渡された base はそのまま、コミットハッシュ
  // で渡された base は対応するブランチ名（見つからなければ省略）。
  name?: string;
  sha?: string;
}

// ブランチ全体のレビューは `--base $(git merge-base origin/main HEAD)` のように
// ハッシュで渡されるので、ハッシュのままだと何と比べているかが画面から読めない。
// まず既定ブランチの候補のうち、先端か HEAD との merge-base がそのハッシュに一致
// するものを名前として返す。見つからなければ、そのハッシュを先端に持つブランチ
// （リモート、無ければローカル）の名前を返す。スタックした PR は親 PR のブランチ
// （origin/feature/... など）の先端を base にするので、既定ブランチの候補では
// 名前が付かない。
export function resolveBaseInfo(base: string, cwd: string): BaseInfo {
  const sha = tryGit(['rev-parse', '--verify', '-q', `${base}^{commit}`], cwd) || undefined;
  const isHash = /^[0-9a-f]{4,40}$/i.test(base) && !tryGit(['rev-parse', '--symbolic-full-name', base], cwd);
  if (!isHash) return { name: base, sha };
  if (!sha) return {};

  const originHead = tryGit(['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'], cwd);
  const candidates = [originHead, 'origin/main', 'origin/master', 'main', 'master'].filter(
    (c, i, all): c is string => !!c && all.indexOf(c) === i
  );
  for (const cand of candidates) {
    const tip = tryGit(['rev-parse', '--verify', '-q', `${cand}^{commit}`], cwd);
    if (!tip) continue;
    if (tip === sha || tryGit(['merge-base', cand, 'HEAD'], cwd) === sha) return { name: cand, sha };
  }
  const name = branchAtTip(sha, 'refs/remotes/', cwd) ?? branchAtTip(sha, 'refs/heads/', cwd);
  return name ? { name, sha } : { sha };
}

// sha を先端に持つ prefix 配下のブランチの短い名前。`<remote>/HEAD` は既定
// ブランチを指す別名なので除く。複数あれば origin のものを優先し、その中では
// ref 名の辞書順で最初のものを選ぶ（for-each-ref は ref 名順に返す）。生成の
// たびに同じ名前が出るよう、並びは checkout 状態などに左右されないものにする。
function branchAtTip(sha: string, prefix: string, cwd: string): string | null {
  const out = tryGit(['for-each-ref', `--points-at=${sha}`, '--format=%(refname)', prefix], cwd);
  if (!out) return null;
  const names = out
    .split('\n')
    .filter((ref) => ref.startsWith(prefix) && !ref.endsWith('/HEAD'))
    .map((ref) => ref.slice(prefix.length));
  return names.find((n) => n.startsWith('origin/')) ?? names[0] ?? null;
}

// Commits between base and HEAD (newest first), for the review's commit list
// (GitHub PR "Commits" tab equivalent). An unresolvable base yields [] rather
// than an error: the list is auxiliary and must never break the review page.
export function runGitCommitLog(base: string, cwd: string): CommitMeta[] {
  let out: string;
  try {
    out = git(
      ['log', '--no-color', '--date=iso', '--format=%H%x00%h%x00%s%x00%an%x00%ad', `${base}..HEAD`],
      cwd
    );
  } catch {
    return [];
  }
  return out
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const [full, short, subject, author, date] = line.split('\0');
      return { sha: full, shortSha: short, subject, author, date };
    });
}

export type UncommittedStatus = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';

export interface UncommittedFile {
  path: string;
  status: UncommittedStatus;
  // Whether part of the change is staged / still only in the working tree.
  // Untracked files are neither.
  staged: boolean;
  unstaged: boolean;
}

// Porcelain's renamed (R) / copied (C) code, in either column.
function isRenameCode(c: string): boolean {
  return c === 'R' || c === 'C';
}

// Collapse porcelain's two status columns (X = index, Y = working tree) into
// the one kind the sidebar shows. Rename/add win over a later edit on top
// (RM / AM), and a deletion in either column wins over a modification.
function uncommittedStatus(x: string, y: string): UncommittedStatus {
  if (x === '?') return 'untracked';
  if (x === 'U' || y === 'U' || (x === 'D' && y === 'D') || (x === 'A' && y === 'A')) return 'conflicted';
  if (isRenameCode(x) || isRenameCode(y)) return 'renamed';
  if (x === 'A') return 'added';
  if (x === 'D' || y === 'D') return 'deleted';
  return 'modified';
}

// Files with uncommitted changes (staged, unstaged, untracked), for the
// sidebar's 未コミット section: the review diff is `git diff <base>` against
// the working tree, so it mixes committed and uncommitted work, and this list
// tells the two apart. -z keeps paths verbatim (spaces, non-ASCII) and
// --untracked-files=all lists each untracked file instead of its directory,
// so every entry can be matched to a diff file path. .agent-review internals
// never appear: generate/publishHtml self-ignore the directory. Not a git
// repo (or any git failure) yields [] — the list is auxiliary.
export function runGitUncommitted(cwd: string): UncommittedFile[] {
  let out: string;
  try {
    out = git(['status', '--porcelain', '-z', '--untracked-files=all'], cwd);
  } catch {
    return [];
  }
  const records = out.split('\0');
  const files: UncommittedFile[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec.length < 4) continue;
    const x = rec[0];
    const y = rec[1];
    // A rename/copy record (`XY new\0orig\0`) carries the original path as
    // the next NUL field; skip it so it isn't read as a record of its own.
    if (isRenameCode(x) || isRenameCode(y)) i++;
    const untracked = x === '?';
    files.push({
      path: rec.slice(3),
      status: uncommittedStatus(x, y),
      staged: !untracked && x !== ' ',
      unstaged: !untracked && y !== ' ',
    });
  }
  return files;
}

export type UnpushedStatus = 'modified' | 'added' | 'deleted';

export interface UnpushedFile {
  path: string;
  status: UnpushedStatus;
}

export interface UnpushedInfo {
  // `@{u}` の名前（例: origin/feature）。追跡ブランチが無ければ null で、その
  // ときはリモートのどのブランチにも無いコミットを数える。
  upstream: string | null;
  commits: CommitMeta[]; // 新しい順
  files: UnpushedFile[]; // パス順
}

// Commits on HEAD that the remote doesn't have yet, and the files they touch,
// for the sidebar's 未 push section (the review page is where the user checks
// that nothing is left only on this machine). With an upstream the range is
// `@{u}..HEAD`; without one (no tracking set, detached HEAD) it is every
// commit no remote-tracking branch contains. A directory that is not a git
// repo, a repo with no remote at all, or one with no commit yet yields null:
// "nothing to push to" is not the same as "everything is pushed".
export function runGitUnpushed(cwd: string): UnpushedInfo | null {
  if (!tryGit(['rev-parse', '--verify', '-q', 'HEAD^{commit}'], cwd)) return null;
  if (!tryGit(['remote'], cwd)) return null;
  const upstream = tryGit(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd);
  const range = upstream ? ['@{u}..HEAD'] : ['HEAD', '--not', '--remotes'];
  let logOut: string;
  let filesOut: string;
  try {
    logOut = git(['log', '--no-color', '--date=iso', '--format=%H%x00%h%x00%s%x00%an%x00%ad', ...range], cwd);
    // --no-renames: a rename reads as delete + add, so every record is a plain
    // `status\0path\0` pair. Oldest first, so the net status can be folded.
    filesOut = git(['log', '--reverse', '--no-renames', '--name-status', '-z', '--format=', ...range], cwd);
  } catch {
    return null;
  }
  const commits = logOut
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => {
      const [full, short, subject, author, date] = line.split('\0');
      return { sha: full, shortSha: short, subject, author, date };
    });

  // Fold each path's changes across the commits into one net status against
  // the remote: added then deleted again leaves nothing to push for it.
  const seen = new Map<string, { first: string; last: string }>();
  const fields = filesOut.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const code = fields[i].replace(/^\n+/, '')[0];
    const p = fields[i + 1];
    if (!code || !p) continue;
    const entry = seen.get(p);
    if (entry) entry.last = code;
    else seen.set(p, { first: code, last: code });
  }
  const files: UnpushedFile[] = [];
  for (const [p, { first, last }] of seen) {
    if (first === 'A' && last === 'D') continue;
    const status: UnpushedStatus = last === 'D' ? 'deleted' : first === 'A' ? 'added' : 'modified';
    files.push({ path: p, status });
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { upstream, commits, files };
}

// Unified diff introduced by a single commit (vs its first parent; a root
// commit shows as all-additions). `--format=` suppresses the commit header so
// only the diff body remains for parseUnifiedDiff.
export function runGitCommitDiff(sha: string, cwd: string): string {
  if (!SHA_RE.test(sha)) throw new Error(`invalid commit sha: ${sha}`);
  return git(
    ['show', '--no-color', '--no-ext-diff', '--first-parent', '--format=', `${sha}^{commit}`],
    cwd
  );
}

// Files larger than this get no expansion content, keeping the page bounded
// (same cap as generate's working-tree embedding).
const MAX_EMBED_BYTES = 1024 * 1024;

// Embed each file's full new-side content from a git tree-ish (commit sha or
// tree object sha) so the standalone diff pages (/commit, /snapshot) can expand
// context around hunks like the main review page does from the working tree.
export function embedNewSideFromTree(files: FileDiff[], treeish: string, cwd: string): void {
  if (!SHA_RE.test(treeish)) return;
  for (const f of files) {
    if (f.status === 'deleted' || f.status === 'binary') continue;
    try {
      const size = parseInt(git(['cat-file', '-s', `${treeish}:${f.path}`], cwd).trim(), 10);
      if (!Number.isFinite(size) || size > MAX_EMBED_BYTES) continue;
      const lines = git(['show', `${treeish}:${f.path}`], cwd).split('\n');
      if (lines.length && lines[lines.length - 1] === '') lines.pop();
      f.newLines = lines;
    } catch {
      // Path missing from the tree (e.g. hand-edited patch): skip expansion.
    }
  }
}

// Old-side (pre-image) content of a file, one entry per line, or null when it
// can't be read (added file, binary, or the ref/path doesn't resolve). Used to
// give Shiki full-file language context when highlighting deleted/context lines.
// The old side is `base:path` when a base ref is given, else `HEAD:path`
// (working-tree-vs-HEAD diff), matching what runGitDiff compared against.
export function readOldSideContent(
  oldPath: string,
  base: string | undefined,
  cwd: string
): string[] | null {
  const ref = base ?? 'HEAD';
  try {
    const out = git(['show', `${ref}:${oldPath}`], cwd);
    const lines = out.split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    return lines;
  } catch {
    return null;
  }
}

interface RawHunkLine {
  kind: 'context' | 'add' | 'del';
  oldLine: number | null;
  newLine: number | null;
  text: string;
  diffLine: number;
}

export function parseUnifiedDiff(diffText: string): FileDiff[] {
  const lines = diffText.split('\n');
  const files: FileDiff[] = [];
  let current: FileDiff | null = null;
  let i = 0;

  const gitHeader = /^diff --git (?:"?a\/(.*?)"?) (?:"?b\/(.*?)"?)$/;
  const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

  while (i < lines.length) {
    const line = lines[i];
    const m = gitHeader.exec(line);
    if (m) {
      current = {
        oldPath: m[1],
        path: m[2],
        status: 'modified',
        hunks: [],
      };
      files.push(current);
      i++;
      continue;
    }
    if (current) {
      if (line.startsWith('new file mode')) current.status = 'added';
      else if (line.startsWith('deleted file mode')) current.status = 'deleted';
      else if (line.startsWith('rename from')) current.status = 'renamed';
      else if (line.startsWith('Binary files') || line === 'GIT binary patch')
        current.status = 'binary';
    }
    const h = hunkHeader.exec(line);
    if (h && current) {
      const hunkStartDiffLine = i + 1;
      let oldLine = parseInt(h[1], 10);
      let newLine = parseInt(h[3], 10);
      const rawLines: RawHunkLine[] = [];
      i++;
      while (i < lines.length) {
        const l = lines[i];
        if (
          l.startsWith('diff --git ') ||
          hunkHeader.test(l) ||
          (l === '' && i === lines.length - 1)
        ) {
          break;
        }
        const c = l[0];
        const diffLine = i + 1;
        if (c === ' ' || l === '') {
          rawLines.push({
            kind: 'context',
            oldLine,
            newLine,
            text: l.slice(1),
            diffLine,
          });
          oldLine++;
          newLine++;
        } else if (c === '-') {
          rawLines.push({
            kind: 'del',
            oldLine,
            newLine: null,
            text: l.slice(1),
            diffLine,
          });
          oldLine++;
        } else if (c === '+') {
          rawLines.push({
            kind: 'add',
            oldLine: null,
            newLine,
            text: l.slice(1),
            diffLine,
          });
          newLine++;
        } else if (c === '\\') {
          // "\ No newline at end of file" — skip.
        } else {
          break;
        }
        i++;
      }
      current.hunks.push({
        header: lines[hunkStartDiffLine - 1],
        rows: buildRows(rawLines),
      });
      continue;
    }
    i++;
  }
  return files;
}

function cell(l: RawHunkLine, side: 'old' | 'new'): DiffCell {
  return {
    line: (side === 'old' ? l.oldLine : l.newLine) as number,
    text: l.text,
    diffLine: l.diffLine,
    kind: l.kind,
  };
}

function buildRows(rawLines: RawHunkLine[]): DiffRow[] {
  const rows: DiffRow[] = [];
  let dels: RawHunkLine[] = [];
  let adds: RawHunkLine[] = [];

  const flush = (): void => {
    const n = Math.max(dels.length, adds.length);
    for (let k = 0; k < n; k++) {
      rows.push({
        left: k < dels.length ? cell(dels[k], 'old') : null,
        right: k < adds.length ? cell(adds[k], 'new') : null,
      });
    }
    dels = [];
    adds = [];
  };

  for (const l of rawLines) {
    if (l.kind === 'del') {
      dels.push(l);
    } else if (l.kind === 'add') {
      adds.push(l);
    } else {
      flush();
      rows.push({ left: cell(l, 'old'), right: cell(l, 'new') });
    }
  }
  flush();
  return rows;
}
