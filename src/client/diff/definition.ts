import { api } from '../api.js';
import { showToast } from '../app.js';
import { DIFF } from '../state.js';
import { openRepoFileAt } from './repoView.js';

/* ---------- 定義へジャンプ（Rust / TypeScript・JavaScript / Python） ---------- */

// コード上の識別子を Ctrl+クリック（Mac は Cmd+クリック）するか、識別子に
// カーソルを置く・選択して F12 を押すと、その名前の定義行を GET
// /api/definition で探してピンパネルに開く。言語サーバーは使わず名前の
// パターン一致だけなので、同名の定義が複数あれば候補一覧から選ばせる。
// 対象はクリックしたファイルの拡張子が下の表にある言語のコードだけで、
// 探す先も同じ言語のファイル。
//
// 位置が文字列の中で、その文字列がファイルパスの形（`/` を含む）なら識別子
// ではなくパスとして GET /api/file-path でファイルを探し、同じ開き方・候補
// 一覧で開く。こちらはファイルの言語を問わない。

const LANG_BY_EXT = {
  rs: 'rust',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  js: 'typescript', jsx: 'typescript', mjs: 'typescript', cjs: 'typescript',
  py: 'python', pyi: 'python',
};

function langOf(filePath) {
  const m = /\.([A-Za-z0-9]+)$/.exec(filePath);
  return (m && LANG_BY_EXT[m[1].toLowerCase()]) || null;
}

const IDENT_CHAR = /[A-Za-z0-9_]/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

// コードセルが属するファイルのパス。差分のファイル箱とリポジトリのファイル
// パネルは data-file、差分のピンパネルは data-file-index を持つ。
function filePathOf(td) {
  const withPath = td.closest('[data-file]');
  if (withPath) return withPath.dataset.file;
  const withIndex = td.closest('[data-file-index]');
  const f = withIndex && DIFF.files[Number(withIndex.dataset.fileIndex)];
  return f ? f.path : null;
}

// td の中の (node, offset) 位置を td 全体の文字列上の位置に直す。shiki が
// トークンごとに span を分けるので、node の中の offset のままでは前後を見られない。
function textIndexOf(td, node, offset) {
  const range = document.createRange();
  range.setStart(td, 0);
  range.setEnd(node, offset);
  return range.toString().length;
}

// td の中の (node, offset) 位置にある識別子と、その直前の修飾（Rust の
// `a::b::`、TypeScript / Python の `ns.`）。
function identifierAt(td, node, offset) {
  const text = td.textContent || '';
  const pos = textIndexOf(td, node, offset);
  let start = pos;
  let end = pos;
  while (start > 0 && IDENT_CHAR.test(text[start - 1])) start--;
  while (end < text.length && IDENT_CHAR.test(text[end])) end++;
  const word = text.slice(start, end);
  if (!IDENT.test(word)) return null;
  const q = /((?:[A-Za-z_][A-Za-z0-9_]*::)+|(?:[A-Za-z_][A-Za-z0-9_]*\.)+)$/.exec(text.slice(0, start));
  return { name: word, qual: q ? q[1].replace(/(::|\.)$/, '') : '' };
}

// ファイルパスの形: `/` で区切った 2 つ以上の部分（英数字・`_` `.` `-` `@` と
// 非 ASCII の文字）で、先頭の `./` は許す。`.` と `..` だけの部分は認めない
// （サーバーは `..` を弾く）。`${dir}/x.sql` のような埋め込みや URL は外れる。
const PATH_SEGMENT = '[\\w.@\\-\\u00a0-\\uffff]+';
const FILE_PATH = new RegExp('^(\\./)?' + PATH_SEGMENT + '(/' + PATH_SEGMENT + ')+$');

function isFilePath(s) {
  return FILE_PATH.test(s) && !s.replace(/^\.\//, '').split('/').some(function (seg) {
    return seg === '.' || seg === '..';
  });
}

const QUOTES = '\'"`';
const STRING_STOP = /[\s'"`]/;

// td の中の (node, offset) 位置が文字列の中なら、その文字列がファイルパスの形の
// ときだけ中身を返す。shiki のトークンの分け方は言語や文法で違うので、位置から
// 空白とクォート以外の文字を前後に広げ、両端が同じクォートで閉じているかで
// 文字列の中と見なす（f"..." や r'...' のような前置きも両端のクォートで拾える）。
function stringPathAt(td, node, offset) {
  const text = td.textContent || '';
  const pos = textIndexOf(td, node, offset);
  let start = pos;
  let end = pos;
  while (start > 0 && !STRING_STOP.test(text[start - 1])) start--;
  while (end < text.length && !STRING_STOP.test(text[end])) end++;
  const open = text[start - 1];
  if (!open || open !== text[end] || QUOTES.indexOf(open) < 0) return null;
  const s = text.slice(start, end);
  return isFilePath(s) ? s : null;
}

function caretFromPoint(x, y) {
  const doc: any = document;
  if (doc.caretPositionFromPoint) {
    const p = doc.caretPositionFromPoint(x, y);
    return p ? { node: p.offsetNode, offset: p.offset } : null;
  }
  if (doc.caretRangeFromPoint) {
    const r = doc.caretRangeFromPoint(x, y);
    return r ? { node: r.startContainer, offset: r.startOffset } : null;
  }
  return null;
}

function codeCellOf(node) {
  const el = node && (node.nodeType === 1 ? node : node.parentElement);
  return el ? el.closest('td.code') : null;
}

// 近いものを先に: import / use 文から割り出したモジュールとの一致（score。
// サーバーが付ける）→ 同じファイル → パスの先頭が長く一致する順（同じクレート・
// モジュールの定義が上に来る）→ パスと行の順。
function rankResults(results, fromPath) {
  const fromParts = String(fromPath).split('/');
  function shared(p) {
    const parts = p.split('/');
    let n = 0;
    while (n < parts.length && n < fromParts.length && parts[n] === fromParts[n]) n++;
    return n;
  }
  return results.slice().sort(function (a, b) {
    return (b.score || 0) - (a.score || 0) ||
      (b.path === fromPath ? 1 : 0) - (a.path === fromPath ? 1 : 0) ||
      shared(b.path) - shared(a.path) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) ||
      a.line - b.line;
  });
}

let popup = null;

function closePopup() {
  if (popup) popup.remove();
  popup = null;
}

// 同名の定義（一致するファイル）が複数あるときの候補一覧。クリック位置の近くに出す。
function showCandidates(title, results, td, x, y) {
  closePopup();
  popup = document.createElement('div');
  popup.className = 'definition-popup';
  const head = document.createElement('div');
  head.className = 'definition-popup-title';
  head.textContent = title + ' (' + results.length + ')';
  popup.appendChild(head);
  // 確度が高い候補に ★: import / use 文から割り出したモジュールとの一致
  // （score）が最も高く、それより低い候補もあるとき、その最高点の候補に付ける。
  // 全候補が同点（手がかりなし、または区別できない）なら付けない。
  const scores = results.map(function (r) { return r.score || 0; });
  const top = Math.max.apply(null, scores);
  const starred = top > 0 && Math.min.apply(null, scores) < top;
  results.forEach(function (r) {
    const item = document.createElement('button');
    item.type = 'button';
    const likely = starred && (r.score || 0) === top;
    item.className = 'definition-popup-item' + (likely ? ' definition-popup-likely' : '');
    if (likely) item.title = 'import / use 文の取り込み元と一致する候補';
    const loc = document.createElement('span');
    loc.className = 'definition-popup-loc';
    if (likely) {
      const star = document.createElement('span');
      star.className = 'definition-popup-star';
      star.textContent = '★ ';
      loc.appendChild(star);
    }
    loc.appendChild(document.createTextNode(r.path + ':' + r.line));
    const text = document.createElement('span');
    text.className = 'definition-popup-text';
    text.textContent = r.text.trim();
    item.appendChild(loc);
    item.appendChild(text);
    item.addEventListener('click', function () {
      closePopup();
      openAt(r.path, r.line, td);
    });
    popup.appendChild(item);
  });
  document.body.appendChild(popup);
  // 画面の外にはみ出さないように寄せる。
  const rect = popup.getBoundingClientRect();
  popup.style.left = Math.max(8, Math.min(x, window.innerWidth - rect.width - 8)) + 'px';
  popup.style.top = Math.max(8, Math.min(y + 12, window.innerHeight - rect.height - 8)) + 'px';
}

// 行き先の開き方。レビュー画面はピンパネル（openRepoFileAt）、/files ページは
// 右ペインのビューア。from はジャンプ元のコードセルで、戻る先の記録に使う。
let openAt: (path: string, line: number, from: any) => unknown = openRepoFileAt;

// 探した結果を開く: 1 件ならそのまま、複数なら候補一覧、0 件なら知らせるだけ。
function openResults(data, fromPath, td, x, y, candidatesTitle, notFoundTitle, notFoundBody) {
  const results = rankResults(data.results || [], fromPath);
  if (!results.length) {
    showToast(notFoundTitle, notFoundBody);
    return;
  }
  if (results.length === 1) {
    openAt(results[0].path, results[0].line, td);
    return;
  }
  showCandidates(candidatesTitle, results, td, x, y);
}

function jumpToDefinition(name, qual, lang, fromPath, td, x, y) {
  api('GET', '/api/definition?name=' + encodeURIComponent(name) + '&lang=' + lang +
    '&from=' + encodeURIComponent(fromPath) + '&qual=' + encodeURIComponent(qual)).then(function (data) {
    openResults(data, fromPath, td, x, y,
      name + ' の定義候補', '定義が見つかりません', name + ' の定義行は見つかりませんでした');
  }).catch(function (err) {
    showToast('定義を探せませんでした', String(err));
  });
}

function jumpToFilePath(filePath, fromPath, td, x, y) {
  api('GET', '/api/file-path?path=' + encodeURIComponent(filePath)).then(function (data) {
    openResults(data, fromPath, td, x, y,
      filePath + ' に一致するファイル', 'ファイルが見つかりません', filePath + ' に一致するファイルは見つかりませんでした');
  }).catch(function (err) {
    showToast('ファイルを探せませんでした', String(err));
  });
}

// 識別子とファイルが揃っていて、そのファイルが対応言語ならジャンプする。
// ident は identifierAt の戻り値（{ name, qual }）。
function tryJump(td, ident, x, y) {
  if (!td || !ident) return false;
  const fromPath = filePathOf(td);
  const lang = fromPath && langOf(fromPath);
  if (!lang) return false;
  jumpToDefinition(ident.name, ident.qual, lang, fromPath, td, x, y);
  return true;
}

// 文字列のファイルパスへのジャンプ。言語を問わない。
function tryPathJump(td, filePath, x, y) {
  if (!td || !filePath) return false;
  jumpToFilePath(filePath, filePathOf(td) || '', td, x, y);
  return true;
}

/* ---------- 参照をたどる ---------- */

// 識別子を Shift+Ctrl+クリック（Mac は Shift+Cmd+クリック）するか、識別子に
// カーソルを置く・選択して Shift+F12 を押すと、その名前が使われている行を GET
// /api/references で探し、定義へジャンプと同じ候補一覧に「ファイル:行」と行の
// 本文を並べる。選ぶとピンパネルでその行を開く。定義へジャンプと同じく名前の
// 単語一致だけなので、同名の別の識別子も混ざる。並びはサーバーが決めた順
// （クリックしたファイルの行 → 名前の出どころを import / use しているファイルの
// 行 → その他）のままにする。文字列のファイルパスは見ない。

function findReferences(name, qual, lang, fromPath, td, x, y) {
  api('GET', '/api/references?name=' + encodeURIComponent(name) + '&lang=' + lang +
    '&from=' + encodeURIComponent(fromPath) + '&qual=' + encodeURIComponent(qual)).then(function (data) {
    const results = data.results || [];
    if (!results.length) {
      showToast('参照が見つかりません', name + ' を使っている行は見つかりませんでした');
      return;
    }
    // 1 件でも開かずに一覧を出す（参照の一覧であることが分かるように）。
    showCandidates(name + ' の参照' + (data.truncated ? '（多いので途中まで）' : ''), results, td, x, y);
  }).catch(function (err) {
    showToast('参照を探せませんでした', String(err));
  });
}

// 識別子とファイルが揃っていて、そのファイルが対応言語なら参照を探す（tryJump と同じ条件）。
function tryReferences(td, ident, x, y) {
  if (!td || !ident) return false;
  const fromPath = filePathOf(td);
  const lang = fromPath && langOf(fromPath);
  if (!lang) return false;
  findReferences(ident.name, ident.qual, lang, fromPath, td, x, y);
  return true;
}

export function setupDefinitionJump(open?: (path: string, line: number, from: any) => unknown) {
  if (open) openAt = open;
  document.addEventListener('click', function (e: any) {
    if (popup && !popup.contains(e.target)) closePopup();
    if (!(e.ctrlKey || e.metaKey) || e.button !== 0) return;
    const td = e.target.closest && e.target.closest('td.code');
    if (!td) return;
    const caret = caretFromPoint(e.clientX, e.clientY);
    if (!caret || !td.contains(caret.node)) return;
    // Shift を足すと参照をたどる（識別子だけ。文字列のファイルパスは見ない）。
    if (e.shiftKey) {
      if (tryReferences(td, identifierAt(td, caret.node, caret.offset), e.clientX, e.clientY)) e.preventDefault();
      return;
    }
    // 文字列のファイルパスを先に見て、パスでなければ識別子として扱う。
    if (tryPathJump(td, stringPathAt(td, caret.node, caret.offset), e.clientX, e.clientY) ||
        tryJump(td, identifierAt(td, caret.node, caret.offset), e.clientX, e.clientY)) {
      e.preventDefault();
    }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      closePopup();
      return;
    }
    if (e.key !== 'F12') return;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    const td = codeCellOf(sel.anchorNode);
    if (!td) return;
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    // Shift+F12 は参照をたどる。識別子の取り方は F12 と同じで、選択中なら選択
    // した文字列と一致するときだけ。文字列のファイルパスは見ない。
    if (e.shiftKey) {
      const refIdent = sel.isCollapsed
        ? identifierAt(td, sel.anchorNode, sel.anchorOffset)
        : identifierAt(td, sel.focusNode, sel.focusOffset) || identifierAt(td, sel.anchorNode, sel.anchorOffset);
      if (refIdent && (sel.isCollapsed || refIdent.name === sel.toString().trim()) &&
          tryReferences(td, refIdent, rect.left, rect.bottom)) {
        e.preventDefault();
      }
      return;
    }
    // カーソルだけなら、その位置の文字列のファイルパスか識別子。選択中なら、
    // その文字列がファイルパスの形か識別子のときだけ。
    if (sel.isCollapsed) {
      if (tryPathJump(td, stringPathAt(td, sel.anchorNode, sel.anchorOffset), rect.left, rect.bottom) ||
          tryJump(td, identifierAt(td, sel.anchorNode, sel.anchorOffset), rect.left, rect.bottom)) {
        e.preventDefault();
      }
      return;
    }
    const picked = sel.toString().trim();
    if (isFilePath(picked)) {
      if (tryPathJump(td, picked, rect.left, rect.bottom)) e.preventDefault();
      return;
    }
    // 識別子は選択範囲の端の位置で修飾ごと取り、選択した文字列と一致するときだけ使う。
    const ident = identifierAt(td, sel.focusNode, sel.focusOffset) ||
      identifierAt(td, sel.anchorNode, sel.anchorOffset);
    if (ident && ident.name === picked && tryJump(td, ident, rect.left, rect.bottom)) {
      e.preventDefault();
    }
  });
}
