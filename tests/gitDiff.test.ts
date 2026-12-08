import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import {
  findRepoFilesByPath,
  normalizeFilePathQuery,
  parseUnifiedDiff,
  resolveBaseInfo,
  runGitDefinitionGrep,
  runGitDiff,
  runGitLsFiles,
  runGitReferenceGrep,
  runGitUncommitted,
  runGitUnpushed,
  UncommittedFile,
} from '../src/gitDiff';
import { FileDiff } from '../src/types';

let tmp: string;
let base: string;

function git(args: string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' });
}

function byPath(files: FileDiff[]): Map<string, FileDiff> {
  return new Map(files.map((f) => [f.path, f]));
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-gitdiff-'));
  git(['init'], tmp);
  git(['config', 'user.email', 'test@example.com'], tmp);
  git(['config', 'user.name', 'Test User'], tmp);
  fs.writeFileSync(path.join(tmp, 'tracked.txt'), 'line1\nline2\n');
  fs.writeFileSync(path.join(tmp, '.gitignore'), '*.log\nignored_dir/\n');
  git(['add', 'tracked.txt', '.gitignore'], tmp);
  git(['commit', '-m', 'initial commit'], tmp);
  base = git(['rev-parse', 'HEAD'], tmp).trim();

  // tracked modification
  fs.writeFileSync(path.join(tmp, 'tracked.txt'), 'line1\nCHANGED\nline2\n');
  // untracked file inside a brand-new directory
  fs.mkdirSync(path.join(tmp, 'newdir', 'sub'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'newdir', 'sub', 'newfile.rs'), 'fn main() {}\n');
  // untracked file at repo root
  fs.writeFileSync(path.join(tmp, 'root_untracked.txt'), 'hello\nworld\n');
  // ignored files (must NOT appear)
  fs.writeFileSync(path.join(tmp, 'debug.log'), 'secret\n');
  fs.mkdirSync(path.join(tmp, 'ignored_dir'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'ignored_dir', 'f.txt'), 'x\n');
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('working-tree diff (no base) includes untracked files as added, tracked as modified, ignored excluded', () => {
  const files = parseUnifiedDiff(runGitDiff(undefined, tmp));
  const m = byPath(files);

  assert.equal(m.get('tracked.txt')?.status, 'modified');
  assert.equal(m.get('newdir/sub/newfile.rs')?.status, 'added');
  assert.equal(m.get('root_untracked.txt')?.status, 'added');

  // .gitignore is honored: ignored files never enter the diff.
  assert.equal(m.has('debug.log'), false);
  assert.equal(m.has('ignored_dir/f.txt'), false);

  // The added file's body is present so the review shows the real content.
  const added = m.get('newdir/sub/newfile.rs')!;
  const body = added.hunks.flatMap((h) => h.rows.map((r) => r.right?.text ?? '')).join('\n');
  assert.match(body, /fn main\(\) \{\}/);
});

test('--base diff also includes untracked files as added and excludes ignored', () => {
  const files = parseUnifiedDiff(runGitDiff(base, tmp));
  const m = byPath(files);

  assert.equal(m.get('tracked.txt')?.status, 'modified');
  assert.equal(m.get('newdir/sub/newfile.rs')?.status, 'added');
  assert.equal(m.get('root_untracked.txt')?.status, 'added');
  assert.equal(m.has('debug.log'), false);
  assert.equal(m.has('ignored_dir/f.txt'), false);
});

test('runGitLsFiles lists tracked + untracked files, ignored excluded (diff と同じ境界)', () => {
  const files = runGitLsFiles(tmp);

  // tracked
  assert.ok(files.includes('tracked.txt'));
  assert.ok(files.includes('.gitignore'));
  // untracked (not ignored): 差分に出る新規ファイルはツリーにも出る
  assert.ok(files.includes('root_untracked.txt'));
  assert.ok(files.includes('newdir/sub/newfile.rs'));
  // ignored: .env 等の秘密ファイルは従来どおり出ない
  assert.equal(files.includes('debug.log'), false);
  assert.equal(files.includes('ignored_dir/f.txt'), false);
});

test('untracked binary files are marked binary, matching tracked binary handling', () => {
  fs.writeFileSync(path.join(tmp, 'blob.bin'), Buffer.from([0, 1, 2, 255, 254, 0]));
  const files = parseUnifiedDiff(runGitDiff(undefined, tmp));
  const m = byPath(files);
  assert.equal(m.get('blob.bin')?.status, 'binary');
  fs.rmSync(path.join(tmp, 'blob.bin'));
});

// 空白の変更だけのファイル・本物の変更を含むファイル・未追跡ファイルを持つ
// 使い捨てリポジトリ（「空白の変更を無視」の差分用）。
function makeWhitespaceRepo(): { dir: string; base: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-gitdiff-ws-'));
  git(['init'], dir);
  git(['config', 'user.email', 'test@example.com'], dir);
  git(['config', 'user.name', 'Test User'], dir);
  fs.writeFileSync(path.join(dir, 'ws_only.py'), 'def f():\n  return 1\n');
  fs.writeFileSync(path.join(dir, 'mixed.py'), 'a = 1\n  b = 2\nc = 3\n');
  git(['add', '.'], dir);
  git(['commit', '-m', 'initial commit'], dir);
  const base = git(['rev-parse', 'HEAD'], dir).trim();
  // インデントだけを変更
  fs.writeFileSync(path.join(dir, 'ws_only.py'), 'def f():\n    return 1\n');
  // インデント変更（2 行目）と本物の変更（3 行目）
  fs.writeFileSync(path.join(dir, 'mixed.py'), 'a = 1\n    b = 2\nc = 30\n');
  fs.writeFileSync(path.join(dir, 'untracked.py'), 'x = 1\n');
  return { dir, base };
}

test('ignoreWhitespace: 空白だけの変更は出ず、本物の変更と未追跡ファイルは出る', () => {
  const { dir, base: wsBase } = makeWhitespaceRepo();
  try {
    for (const b of [undefined, wsBase]) {
      // 通常の差分には空白だけの変更も出る。
      const full = byPath(parseUnifiedDiff(runGitDiff(b, dir)));
      assert.equal(full.get('ws_only.py')?.hunks.length, 1);

      const ws = byPath(parseUnifiedDiff(runGitDiff(b, dir, { ignoreWhitespace: true })));
      // 空白だけを変えたファイルは差分から消える。
      assert.equal(ws.has('ws_only.py'), false);
      // 本物の変更は残り、空白だけを変えた 2 行目は変更行ではなく文脈行になる。
      const mixed = ws.get('mixed.py')!;
      const rows = mixed.hunks.flatMap((h) => h.rows);
      const changed = rows.filter((r) => r.left?.kind === 'del' || r.right?.kind === 'add');
      assert.deepEqual(
        changed.map((r) => [r.left?.text, r.right?.text]),
        [['c = 3', 'c = 30']]
      );
      const line2 = rows.find((r) => r.right?.line === 2);
      assert.equal(line2?.right?.kind, 'context');
      assert.equal(line2?.left?.line, 2);
      // 未追跡ファイルは通常の差分と同じく追加ファイルとして含まれる。
      assert.equal(ws.get('untracked.py')?.status, 'added');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runGitUncommitted lists staged, unstaged and untracked files with verbatim paths, ignored and .agent-review excluded', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-uncommitted-'));
  try {
    git(['init'], repo);
    git(['config', 'user.email', 'test@example.com'], repo);
    git(['config', 'user.name', 'Test User'], repo);
    fs.writeFileSync(path.join(repo, '.gitignore'), '*.log\n');
    fs.writeFileSync(path.join(repo, 'staged.txt'), 'a\n');
    fs.writeFileSync(path.join(repo, 'unstaged.txt'), 'a\n');
    fs.writeFileSync(path.join(repo, 'both.txt'), 'a\n');
    fs.writeFileSync(path.join(repo, 'gone.txt'), 'a\n');
    fs.writeFileSync(path.join(repo, 'old name.txt'), 'rename me\n');
    fs.writeFileSync(path.join(repo, 'clean.txt'), 'a\n');
    git(['add', '.'], repo);
    git(['commit', '-m', 'initial commit'], repo);
    // 何も変えていなければ空
    assert.deepEqual(runGitUncommitted(repo), []);

    fs.writeFileSync(path.join(repo, 'staged.txt'), 'b\n');
    git(['add', 'staged.txt'], repo);
    fs.writeFileSync(path.join(repo, 'unstaged.txt'), 'b\n');
    fs.writeFileSync(path.join(repo, 'both.txt'), 'b\n');
    git(['add', 'both.txt'], repo);
    fs.writeFileSync(path.join(repo, 'both.txt'), 'c\n');
    fs.rmSync(path.join(repo, 'gone.txt'));
    git(['mv', 'old name.txt', '新しい 名前.txt'], repo);
    fs.writeFileSync(path.join(repo, 'staged new.txt'), 'x\n');
    git(['add', 'staged new.txt'], repo);
    // 未追跡はディレクトリではなくファイル単位で出る
    fs.mkdirSync(path.join(repo, 'new dir', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'new dir', 'sub', '日本語 ファイル.ts'), 'x\n');
    // ignore 対象と、generate が self-ignore する .agent-review/ は出ない
    fs.writeFileSync(path.join(repo, 'debug.log'), 'x\n');
    fs.mkdirSync(path.join(repo, '.agent-review'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.agent-review', '.gitignore'), '*\n');
    fs.writeFileSync(path.join(repo, '.agent-review', 'comments.json'), '[]\n');

    const m = new Map<string, UncommittedFile>(runGitUncommitted(repo).map((f) => [f.path, f]));
    assert.deepEqual(m.get('staged.txt'), { path: 'staged.txt', status: 'modified', staged: true, unstaged: false });
    assert.deepEqual(m.get('unstaged.txt'), { path: 'unstaged.txt', status: 'modified', staged: false, unstaged: true });
    assert.deepEqual(m.get('both.txt'), { path: 'both.txt', status: 'modified', staged: true, unstaged: true });
    assert.deepEqual(m.get('gone.txt'), { path: 'gone.txt', status: 'deleted', staged: false, unstaged: true });
    assert.deepEqual(m.get('新しい 名前.txt'), { path: '新しい 名前.txt', status: 'renamed', staged: true, unstaged: false });
    assert.deepEqual(m.get('staged new.txt'), { path: 'staged new.txt', status: 'added', staged: true, unstaged: false });
    assert.deepEqual(m.get('new dir/sub/日本語 ファイル.ts'), {
      path: 'new dir/sub/日本語 ファイル.ts',
      status: 'untracked',
      staged: false,
      unstaged: false,
    });
    // リネーム元のパスは別の行として読まれない
    assert.equal(m.has('old name.txt'), false);
    assert.equal(m.has('clean.txt'), false);
    assert.equal(m.has('debug.log'), false);
    assert.equal([...m.keys()].some((p) => p.startsWith('.agent-review')), false);
    assert.equal(m.size, 7);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runGitUncommitted returns [] outside a git repository', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-uncommitted-nogit-'));
  try {
    assert.deepEqual(runGitUncommitted(dir), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// bare リポジトリを origin にした clone を作る（push 先のあるリポジトリ）。
function cloneWithOrigin(root: string): string {
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  git(['init', '--bare', '-b', 'main', origin], root);
  git(['clone', '-q', origin, work], root);
  git(['config', 'user.email', 'test@example.com'], work);
  git(['config', 'user.name', 'Test User'], work);
  git(['checkout', '-q', '-b', 'main'], work);
  return work;
}

test('runGitUnpushed は @{u}..HEAD のコミット数と、変わったファイルを差し引きの状態で返す', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-unpushed-'));
  try {
    const work = cloneWithOrigin(root);
    fs.writeFileSync(path.join(work, 'keep.txt'), 'a\n');
    fs.writeFileSync(path.join(work, 'edit.txt'), 'a\n');
    fs.writeFileSync(path.join(work, 'gone.txt'), 'a\n');
    fs.writeFileSync(path.join(work, 'old name.txt'), 'rename me\n');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'initial commit'], work);
    git(['push', '-q', '-u', 'origin', 'main'], work);
    // push 済みなら 0 件（節は静かに出す）
    assert.deepEqual(runGitUnpushed(work), { upstream: 'origin/main', commits: [], files: [] });

    fs.writeFileSync(path.join(work, 'edit.txt'), 'b\n');
    fs.writeFileSync(path.join(work, '日本語 ファイル.ts'), 'x\n');
    fs.writeFileSync(path.join(work, 'temp.txt'), 'x\n');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'second'], work);
    git(['rm', '-q', 'gone.txt', 'temp.txt'], work);
    git(['mv', 'old name.txt', 'new name.txt'], work);
    git(['commit', '-q', '-m', 'third'], work);
    // 未コミットの変更は未 push に数えない
    fs.writeFileSync(path.join(work, 'keep.txt'), 'dirty\n');

    const info = runGitUnpushed(work);
    assert.ok(info);
    assert.equal(info.upstream, 'origin/main');
    assert.deepEqual(info.commits.map((c) => c.subject), ['third', 'second']);
    assert.deepEqual(info.files, [
      { path: 'edit.txt', status: 'modified' },
      { path: 'gone.txt', status: 'deleted' },
      { path: 'new name.txt', status: 'added' },
      { path: 'old name.txt', status: 'deleted' },
      // 追加して消したファイル（temp.txt）はリモートとの差が無いので出ない
      { path: '日本語 ファイル.ts', status: 'added' },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runGitUnpushed は追跡ブランチが無ければリモートのどのブランチにも無いコミットを数える', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-unpushed-noupstream-'));
  try {
    const work = cloneWithOrigin(root);
    fs.writeFileSync(path.join(work, 'a.txt'), 'a\n');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'initial commit'], work);
    git(['push', '-q', 'origin', 'main'], work);
    git(['checkout', '-q', '-b', 'feature'], work);
    // origin/main にあるコミットは数えない
    assert.deepEqual(runGitUnpushed(work), { upstream: null, commits: [], files: [] });

    fs.writeFileSync(path.join(work, 'b.txt'), 'b\n');
    git(['add', '.'], work);
    git(['commit', '-q', '-m', 'feature work'], work);
    const info = runGitUnpushed(work);
    assert.ok(info);
    assert.equal(info.upstream, null);
    assert.deepEqual(info.commits.map((c) => c.subject), ['feature work']);
    assert.deepEqual(info.files, [{ path: 'b.txt', status: 'added' }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runGitUnpushed は git でないディレクトリ・リモートの無いリポジトリ・コミットの無いリポジトリで null を返す', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-unpushed-none-'));
  try {
    const nogit = path.join(root, 'nogit');
    fs.mkdirSync(nogit);
    assert.equal(runGitUnpushed(nogit), null);

    const local = path.join(root, 'local');
    fs.mkdirSync(local);
    git(['init', '-q'], local);
    git(['config', 'user.email', 'test@example.com'], local);
    git(['config', 'user.name', 'Test User'], local);
    fs.writeFileSync(path.join(local, 'a.txt'), 'a\n');
    git(['add', '.'], local);
    git(['commit', '-q', '-m', 'initial commit'], local);
    assert.equal(runGitUnpushed(local), null);

    const unborn = path.join(root, 'unborn');
    fs.mkdirSync(unborn);
    git(['init', '-q'], unborn);
    git(['remote', 'add', 'origin', path.join(root, 'nowhere.git')], unborn);
    assert.equal(runGitUnpushed(unborn), null);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('resolveBaseInfo はスタックした PR の base（親 PR のブランチの先端）をそのリモートブランチ名で返す', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-base-stacked-'));
  try {
    const work = cloneWithOrigin(root);
    const commit = (file: string, msg: string): string => {
      fs.writeFileSync(path.join(work, file), `${msg}\n`);
      git(['add', '.'], work);
      git(['commit', '-q', '-m', msg], work);
      return git(['rev-parse', 'HEAD'], work).trim();
    };
    commit('a.txt', 'initial commit');
    git(['push', '-q', 'origin', 'main'], work);
    git(['remote', 'set-head', 'origin', 'main'], work);
    // 親 PR のブランチ（push 済み）に積んだ子 PR のブランチ
    git(['checkout', '-q', '-b', 'feature/QAX-907'], work);
    const parentMid = commit('b.txt', 'parent work 1');
    const parentTip = commit('b.txt', 'parent work 2');
    git(['push', '-q', 'origin', 'feature/QAX-907'], work);
    git(['checkout', '-q', '-b', 'feature/QAX-908'], work);
    commit('c.txt', 'child work');
    // 同じコミットを指す別リモートのブランチより origin を優先する
    git(['update-ref', 'refs/remotes/aaa/feature/QAX-907', parentTip], work);

    assert.deepEqual(resolveBaseInfo(parentTip, work), { name: 'origin/feature/QAX-907', sha: parentTip });
    // どのブランチの先端でもないハッシュはこれまでどおり名前なし
    assert.deepEqual(resolveBaseInfo(parentMid, work), { sha: parentMid });

    // 既定ブランチの候補が一致するときはそちらを使う（merge-base = origin/main の先端）
    const forkSha = git(['rev-parse', 'origin/main'], work).trim();
    assert.deepEqual(resolveBaseInfo(forkSha, work), { name: 'origin/main', sha: forkSha });

    // リモートに無ければローカルのブランチ名。<remote>/HEAD は名前に使わない
    git(['checkout', '-q', '-b', 'local-parent', 'main'], work);
    const localTip = commit('d.txt', 'local only');
    git(['checkout', '-q', '-b', 'local-child'], work);
    commit('e.txt', 'local child');
    assert.deepEqual(resolveBaseInfo(localTip, work), { name: 'local-parent', sha: localTip });
    git(['update-ref', 'refs/remotes/upstream/stack', localTip], work);
    git(['symbolic-ref', 'refs/remotes/upstream/HEAD', 'refs/remotes/upstream/stack'], work);
    assert.deepEqual(resolveBaseInfo(localTip, work), { name: 'upstream/stack', sha: localTip });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('runGitDefinitionGrep は Rust の定義行だけを拾い、呼び出しや前方一致は拾わない', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-defgrep-'));
  try {
    git(['init', '-q'], repo);
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(
      path.join(repo, 'src', 'lib.rs'),
      [
        'pub struct User {',
        '    id: UserId,',
        '}',
        'pub(crate) async fn load_user(id: UserId) -> User {',
        '    let u = load_user_cached(id);',
        '    load_user(id)',
        '}',
        'fn load_user_cached(id: UserId) -> User { todo!() }',
        'pub type UserId = i64;',
        'impl User {',
        '    pub const fn new() -> Self { todo!() }',
        '}',
        'macro_rules! user_macro { () => {} }',
        'static mut COUNTER: u32 = 0;',
        '',
      ].join('\n')
    );
    git(['add', 'src/lib.rs'], repo);
    // 未追跡の .rs も探す。.rs 以外は同じ行があっても拾わない。
    fs.writeFileSync(path.join(repo, 'src', 'extra.rs'), 'pub enum UserId { A }\n');
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'pub struct User {}\n');

    const lines = (name: string) =>
      runGitDefinitionGrep(name, 'rust', repo).results.map((r) => `${r.path}:${r.line}`).sort();
    assert.deepEqual(lines('User'), ['src/lib.rs:1']);
    assert.deepEqual(lines('load_user'), ['src/lib.rs:4']);
    assert.deepEqual(lines('UserId'), ['src/extra.rs:1', 'src/lib.rs:9']);
    assert.deepEqual(lines('new'), ['src/lib.rs:11']);
    assert.deepEqual(lines('user_macro'), ['src/lib.rs:13']);
    assert.deepEqual(lines('COUNTER'), ['src/lib.rs:14']);
    assert.deepEqual(lines('NotDefined'), []);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runGitDefinitionGrep は TypeScript / JavaScript の定義行を拾い、呼び出しやメソッドは拾わない', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-defgrep-ts-'));
  try {
    git(['init', '-q'], repo);
    fs.writeFileSync(
      path.join(repo, 'a.ts'),
      [
        'export interface Props { id: string }',
        'export type Id = string;',
        'export default async function loadUser(id: Id) {',
        '  return loadUser(id);',
        '}',
        'export const formatUser = (p: Props) => p.id;',
        'export abstract class Repo {',
        '  find(id: Id) { return formatUser({ id }); }',
        '}',
        'declare const enum Kind { A }',
        'function* gen() {}',
        'let counter = 0;',
        '',
      ].join('\n')
    );
    fs.writeFileSync(path.join(repo, 'b.jsx'), 'export function Button() { return null; }\n');
    // 他の言語のファイルは同じ名前でも探さない。
    fs.writeFileSync(path.join(repo, 'c.py'), 'def loadUser():\n    pass\n');

    const lines = (name: string) =>
      runGitDefinitionGrep(name, 'typescript', repo).results.map((r) => `${r.path}:${r.line}`).sort();
    assert.deepEqual(lines('Props'), ['a.ts:1']);
    assert.deepEqual(lines('Id'), ['a.ts:2']);
    assert.deepEqual(lines('loadUser'), ['a.ts:3']);
    assert.deepEqual(lines('formatUser'), ['a.ts:6']);
    assert.deepEqual(lines('Repo'), ['a.ts:7']);
    assert.deepEqual(lines('find'), []);
    assert.deepEqual(lines('Kind'), ['a.ts:10']);
    assert.deepEqual(lines('gen'), ['a.ts:11']);
    assert.deepEqual(lines('counter'), ['a.ts:12']);
    assert.deepEqual(lines('Button'), ['b.jsx:1']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runGitDefinitionGrep は Python の def・class・行頭の代入を拾い、比較や呼び出しは拾わない', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-defgrep-py-'));
  try {
    git(['init', '-q'], repo);
    fs.writeFileSync(
      path.join(repo, 'app.py'),
      [
        'MAX_RETRY = 3',
        'TIMEOUT: int = 10',
        'class User(Base):',
        '    async def load(self):',
        '        return helper(MAX_RETRY)',
        'def helper(n):',
        '    if MAX_RETRY == n:',
        '        return TIMEOUT',
        '',
      ].join('\n')
    );
    const lines = (name: string) =>
      runGitDefinitionGrep(name, 'python', repo).results.map((r) => `${r.path}:${r.line}`).sort();
    assert.deepEqual(lines('MAX_RETRY'), ['app.py:1']);
    assert.deepEqual(lines('TIMEOUT'), ['app.py:2']);
    assert.deepEqual(lines('User'), ['app.py:3']);
    assert.deepEqual(lines('load'), ['app.py:4']);
    assert.deepEqual(lines('helper'), ['app.py:6']);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('runGitReferenceGrep は同じ言語のファイルから名前の単語一致の行を拾い、定義の行は除く', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-refgrep-'));
  try {
    git(['init', '-q'], repo);
    fs.mkdirSync(path.join(repo, 'src'));
    fs.writeFileSync(
      path.join(repo, 'src', 'lib.rs'),
      [
        'pub struct User {',
        '    id: UserId,',
        '}',
        'impl User {',
        '    pub fn load() -> User { todo!() }',
        '}',
        'fn my_User() -> Users { todo!() }',
        '',
      ].join('\n')
    );
    git(['add', 'src/lib.rs'], repo);
    // 未追跡の .rs も探す。.rs 以外は同じ名前があっても拾わない。
    fs.writeFileSync(path.join(repo, 'src', 'extra.rs'), 'use crate::User;\n');
    fs.writeFileSync(path.join(repo, 'notes.txt'), 'User\n');

    const lines = (name: string) =>
      runGitReferenceGrep(name, 'rust', repo).results.map((r) => `${r.path}:${r.line}`).sort();
    // 1 行目（定義）と、UserId・my_User・Users のような単語の一部の一致は拾わない。
    assert.deepEqual(lines('User'), ['src/extra.rs:1', 'src/lib.rs:4', 'src/lib.rs:5']);
    assert.deepEqual(lines('UserId'), ['src/lib.rs:2']);
    assert.deepEqual(lines('NotUsed'), []);
    assert.deepEqual(runGitReferenceGrep('UserId', 'rust', repo).results, [
      { path: 'src/lib.rs', line: 2, text: '    id: UserId,' },
    ]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('findRepoFilesByPath は完全一致を優先し、無ければパス区切りの境界で末尾が一致するファイルを返す', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-filepath-'));
  try {
    git(['init', '-q'], repo);
    const write = (rel: string) => {
      fs.mkdirSync(path.join(repo, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(repo, rel), 'select 1;\n');
    };
    write('apps/core/reports/sqls/report.sql');
    write('apps/other/sqls/report.sql');
    write('apps/xsqls/report.sql');
    write('sqls/report.sql');
    fs.writeFileSync(path.join(repo, '.gitignore'), 'secret/\n');
    git(['add', '.'], repo);
    // 未追跡のファイルも探す。.gitignore の対象は探さない。
    write('apps/new/sqls/untracked.sql');
    write('secret/sqls/untracked.sql');

    const paths = (rel: string) => findRepoFilesByPath(rel, repo).results.map((r) => r.path).sort();
    // リポジトリ直下からの完全一致があればそれだけ。
    assert.deepEqual(paths('sqls/report.sql'), ['sqls/report.sql']);
    // 末尾一致。`xsqls/report.sql` は境界でないので拾わない。
    assert.deepEqual(paths('core/reports/sqls/report.sql'), ['apps/core/reports/sqls/report.sql']);
    assert.deepEqual(paths('report.sql'), [
      'apps/core/reports/sqls/report.sql',
      'apps/other/sqls/report.sql',
      'apps/xsqls/report.sql',
      'sqls/report.sql',
    ]);
    assert.deepEqual(paths('other/sqls/report.sql'), ['apps/other/sqls/report.sql']);
    assert.deepEqual(paths('ps/other/sqls/report.sql'), []);
    assert.deepEqual(paths('sqls/untracked.sql'), ['apps/new/sqls/untracked.sql']);
    assert.deepEqual(paths('secret/sqls/untracked.sql'), []);
    assert.deepEqual(paths('sqls/missing.sql'), []);

    // 応答は定義へジャンプと同じ形（line は 1、text は空）。
    assert.deepEqual(findRepoFilesByPath('core/reports/sqls/report.sql', repo), {
      results: [{ path: 'apps/core/reports/sqls/report.sql', line: 1, text: '' }],
      truncated: false,
    });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('normalizeFilePathQuery は先頭の ./ を取り除き、リポジトリの外を指しうるパスを null にする', () => {
  assert.equal(normalizeFilePathQuery('core/sqls/a.sql'), 'core/sqls/a.sql');
  assert.equal(normalizeFilePathQuery('./core/sqls/a.sql'), 'core/sqls/a.sql');
  for (const bad of ['', './', '/etc/passwd', '../a/b.sql', 'a/../../b.sql', 'a/..', 'a/b\0.sql', 'a\\b.sql', 'a/' + 'x'.repeat(1000)]) {
    assert.equal(normalizeFilePathQuery(bad), null, JSON.stringify(bad));
  }
});
