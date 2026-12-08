import * as path from 'path';
import type { DefinitionLang } from './gitDiff';

/* ---------- 定義へジャンプ: import / use 文からの当たり付け ---------- */

// 定義の候補は名前の一致だけで集めるので、同名の定義が複数あると区別できない。
// そこでクリックしたファイルの import / use 文と、クリック位置の直前の修飾
// （Rust の `a::b::`、TypeScript / Python の `ns.`）から「この名前はどの
// モジュールから来たか」を割り出し、そのモジュールのパスに近い候補を上に出す。
// 候補を絞り込むのではなく並べ替えに使うだけなので、外れても全候補は残る。
//
// モジュールのパスは「セグメントの列」として扱い、候補のファイルパスの中に
// 何単語続けて現れるかを点数にする（moduleHintScore）。設定ファイル（Cargo.toml・
// tsconfig の paths・Python のパッケージ構成）は読まない: クレート名の `_` と
// ディレクトリ名の `-`、TypeScript の `@/` などの別名、間に挟まる `src/` の
// ずれは、単語に分けて部分列で比べることで吸収する。

// 比較の単位。セグメントを `_` と `-` でさらに単語に分ける: クレート名の
// `my_crate` とディレクトリ名 `my-crate`、クレート名の `core_utils` と
// 2 段のディレクトリ `core/utils` を、どちらも同じ単語の並びとして比べられる。
function words(segs: string[]): string[] {
  return segs.flatMap((s) => s.split(/[-_]/)).filter(Boolean);
}

// 候補のファイルパスのセグメント（最後は拡張子を除いたファイル名）。
function candidateSegments(filePath: string): string[] {
  const parts = filePath.split('/');
  parts[parts.length - 1] = parts[parts.length - 1].replace(/\.[^.]+$/, '');
  return parts;
}

// hint の連続した部分列のうち、候補のパスにも連続して現れる最長のものの長さ
// （単語の数）。0 は「まったく当たらない」。
export function moduleHintScore(hint: string[], filePath: string): number {
  if (!hint.length) return 0;
  const h = words(hint);
  const c = words(candidateSegments(filePath));
  let best = 0;
  for (let i = 0; i < h.length; i++) {
    for (let j = 0; j < c.length; j++) {
      let k = 0;
      while (i + k < h.length && j + k < c.length && h[i + k] === c[j + k]) k++;
      if (k > best) best = k;
    }
  }
  return best;
}

// ファイルの置かれたディレクトリのセグメント。
function dirSegments(filePath: string): string[] {
  const d = path.posix.dirname(filePath);
  return d === '.' ? [] : d.split('/');
}

// 末尾の大文字始まりのセグメント（型・トレイト・クラス名）を落としてモジュール
// のパスだけにする。`User::new` の `User` や `models.User.create` の `User` は
// ファイルの名前ではないので、比べる前に外す。
function dropTypeSegments(segs: string[]): string[] {
  const out = segs.slice();
  while (out.length && /^[A-Z]/.test(out[out.length - 1])) out.pop();
  return out;
}

/* ---------- Rust ---------- */

type Bindings = Map<string, string[]>;

// `use` 文（ネストした `{}`・`self`・`as` の別名を含む）から、ローカルの名前 →
// フルパスの対応を作る。ワイルドカード（`*`）は名前と結び付かないので捨てる。
export function parseRustUses(source: string): Bindings {
  const out: Bindings = new Map();
  const noComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const re = /\buse\s+([^;]+);/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(noComments))) {
    const tokens = m[1].match(/[A-Za-z_][A-Za-z0-9_]*|::|[{},*]/g) || [];
    let pos = 0;
    const parseTree = (prefix: string[]): void => {
      const segs: string[] = [];
      while (pos < tokens.length) {
        const t = tokens[pos];
        if (t === '::') {
          pos++;
          continue;
        }
        if (t === '{') {
          pos++;
          while (pos < tokens.length && tokens[pos] !== '}') {
            if (tokens[pos] === ',') {
              pos++;
              continue;
            }
            parseTree(prefix.concat(segs));
          }
          pos++; // '}'
          return;
        }
        if (t === '*') {
          pos++;
          return;
        }
        if (/^[A-Za-z_]/.test(t) && t !== 'as') {
          segs.push(t);
          pos++;
          if (tokens[pos] === '::') continue;
          break;
        }
        break;
      }
      if (!segs.length) return;
      let alias: string | null = null;
      if (tokens[pos] === 'as' && tokens[pos + 1]) {
        alias = tokens[pos + 1];
        pos += 2;
      }
      const full = prefix.concat(segs);
      if (full[full.length - 1] === 'self') full.pop();
      const local = alias ?? full[full.length - 1];
      if (local && local !== '_' && full.length) out.set(local, full);
    };
    while (pos < tokens.length) {
      if (tokens[pos] === ',') {
        pos++;
        continue;
      }
      const before = pos;
      parseTree([]);
      if (pos === before) pos++;
    }
  }
  return out;
}

// Rust のファイルが属するモジュールのセグメント（`src/a/b.rs` → [..., src, a, b]、
// mod.rs・lib.rs・main.rs はディレクトリ自身）。
function rustModuleOf(fromPath: string): string[] {
  const stem = path.posix.basename(fromPath).replace(/\.rs$/, '');
  const dir = dirSegments(fromPath);
  return ['mod', 'lib', 'main'].includes(stem) ? dir : dir.concat(stem);
}

// クレートのルート（`src` まで）。`src` が無い配置では呼び出し元のディレクトリ。
function rustCrateRoot(fromPath: string): string[] {
  const dir = dirSegments(fromPath);
  const i = dir.lastIndexOf('src');
  return i >= 0 ? dir.slice(0, i + 1) : dir;
}

function rustHint(fromPath: string, source: string, name: string, qual: string[]): string[] | null {
  const uses = parseRustUses(source);
  let segs = qual.concat(name);
  const bound = uses.get(segs[0]);
  if (bound) segs = bound.concat(segs.slice(1));
  else if (!qual.length) return null; // 修飾も use も無い: 手がかりなし
  const mod = dropTypeSegments(segs.slice(0, -1));
  if (!mod.length) return null;
  const head = mod[0];
  if (head === 'std' || head === 'core' || head === 'alloc') return null;
  if (head === 'crate') return rustCrateRoot(fromPath).concat(mod.slice(1));
  if (head === 'self' || head === 'super') {
    let base = rustModuleOf(fromPath);
    let i = 0;
    for (; i < mod.length && (mod[i] === 'self' || mod[i] === 'super'); i++) {
      if (mod[i] === 'super') base = base.slice(0, -1);
    }
    return base.concat(mod.slice(i));
  }
  // 外部（ワークスペース内の別）クレート: `<クレート>/src/...` として比べる。
  return [head, 'src'].concat(mod.slice(1));
}

/* ---------- TypeScript / JavaScript ---------- */

// import 文から、ローカルの名前 → モジュール指定（'./foo'、'@/shared/x' など）の
// 対応を作る。default・`{ a, b as c, type d }`・`* as ns` を扱う。
export function parseTsImports(source: string): Map<string, string> {
  const out = new Map<string, string>();
  const re = /\bimport\s+(?:type\s+)?([^'";]*?)\s+from\s+['"]([^'"]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source))) {
    const clause = m[1];
    const spec = m[2];
    const braces = /\{([\s\S]*)\}/.exec(clause);
    if (braces) {
      for (const item of braces[1].split(',')) {
        const parts = item.trim().replace(/^type\s+/, '').split(/\s+as\s+/);
        const local = (parts[1] || parts[0] || '').trim();
        if (local) out.set(local, spec);
      }
    }
    for (const item of clause.replace(/\{[\s\S]*\}/, '').split(',')) {
      const t = item.trim();
      const ns = /^\*\s+as\s+([A-Za-z_$][\w$]*)$/.exec(t);
      if (ns) out.set(ns[1], spec);
      else if (/^[A-Za-z_$][\w$]*$/.test(t)) out.set(t, spec);
    }
  }
  return out;
}

function tsHint(fromPath: string, source: string, name: string, qual: string[]): string[] | null {
  const imports = parseTsImports(source);
  const spec = imports.get(qual.length ? qual[0] : name);
  if (!spec) return null;
  if (spec.startsWith('.')) {
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(fromPath), spec));
    return resolved.split('/').filter((s) => s && s !== '.' && s !== '..');
  }
  // パッケージ名・tsconfig の別名（`@/x`、`@utils/x`）は先頭の `@` を外して
  // セグメントで比べる。
  return spec.replace(/^@/, '').split('/').filter(Boolean);
}

/* ---------- Python ---------- */

// import 文から、ローカルの名前 → フルパス（モジュール + 名前）の対応を作る。
// 相対 import（`from .x import Y`）は呼び出し元のディレクトリから解決する。
export function parsePythonImports(fromPath: string, source: string): Bindings {
  const out: Bindings = new Map();
  const fromRe = /^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+(\([^)]*\)|[^\n]+)/gm;
  let m: RegExpExecArray | null;
  while ((m = fromRe.exec(source))) {
    let base: string[] = [];
    if (m[1]) {
      base = dirSegments(fromPath);
      for (let i = 1; i < m[1].length; i++) base = base.slice(0, -1);
    }
    const mod = base.concat(m[2] ? m[2].split('.') : []);
    const items = m[3].replace(/[()]/g, '').replace(/#[^\n]*/g, '');
    for (const item of items.split(',')) {
      const parts = item.trim().split(/\s+as\s+/);
      const imported = parts[0].trim();
      if (!imported || imported === '*') continue;
      out.set((parts[1] || imported).trim(), mod.concat(imported));
    }
  }
  const importRe = /^[ \t]*import[ \t]+([^\n]+)/gm;
  while ((m = importRe.exec(source))) {
    for (const item of m[1].replace(/#.*/, '').split(',')) {
      const parts = item.trim().split(/\s+as\s+/);
      const mod = parts[0].trim().split('.').filter(Boolean);
      if (!mod.length) continue;
      // `import a.b` は `a` だけが名前になる（`a.b.X` と書いて使う）。
      if (parts[1]) out.set(parts[1].trim(), mod);
      else out.set(mod[0], [mod[0]]);
    }
  }
  return out;
}

function pythonHint(fromPath: string, source: string, name: string, qual: string[]): string[] | null {
  const imports = parsePythonImports(fromPath, source);
  let segs = qual.concat(name);
  const bound = imports.get(segs[0]);
  if (!bound) return null;
  segs = bound.concat(segs.slice(1));
  const mod = dropTypeSegments(segs.slice(0, -1));
  return mod.length ? mod : null;
}

/* ---------- 入口 ---------- */

// クリック位置の名前が来たモジュールのパス（セグメントの列）。手がかりが無ければ
// null。qual はクリック位置の直前の修飾（`a::b` / `ns`）をセグメントに分けたもの。
export function definitionHint(
  lang: DefinitionLang,
  fromPath: string,
  source: string,
  name: string,
  qual: string[]
): string[] | null {
  if (lang === 'rust') return rustHint(fromPath, source, name, qual);
  if (lang === 'typescript') return tsHint(fromPath, source, name, qual);
  return pythonHint(fromPath, source, name, qual);
}
