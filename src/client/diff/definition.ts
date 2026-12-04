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

// td の中の (node, offset) 位置にある識別子。shiki がトークンごとに span を
// 分けるので、td 全体の文字列上の位置に直してから前後に広げる。
function identifierAt(td, node, offset) {
  const range = document.createRange();
  range.setStart(td, 0);
  range.setEnd(node, offset);
  const text = td.textContent || '';
  const pos = range.toString().length;
  let start = pos;
  let end = pos;
  while (start > 0 && IDENT_CHAR.test(text[start - 1])) start--;
  while (end < text.length && IDENT_CHAR.test(text[end])) end++;
  const word = text.slice(start, end);
  return IDENT.test(word) ? word : null;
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

// 近いものを先に: 同じファイル → パスの先頭が長く一致する順（同じクレート・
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
    return (b.path === fromPath ? 1 : 0) - (a.path === fromPath ? 1 : 0) ||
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

// 同名の定義が複数あるときの候補一覧。クリック位置の近くに出す。
function showCandidates(name, results, td, x, y) {
  closePopup();
  popup = document.createElement('div');
  popup.className = 'definition-popup';
  const head = document.createElement('div');
  head.className = 'definition-popup-title';
  head.textContent = name + ' の定義候補 (' + results.length + ')';
  popup.appendChild(head);
  results.forEach(function (r) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'definition-popup-item';
    const loc = document.createElement('span');
    loc.className = 'definition-popup-loc';
    loc.textContent = r.path + ':' + r.line;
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

function jumpToDefinition(name, lang, fromPath, td, x, y) {
  api('GET', '/api/definition?name=' + encodeURIComponent(name) + '&lang=' + lang).then(function (data) {
    const results = rankResults(data.results || [], fromPath);
    if (!results.length) {
      showToast('定義が見つかりません', name + ' の定義行は見つかりませんでした');
      return;
    }
    if (results.length === 1) {
      openAt(results[0].path, results[0].line, td);
      return;
    }
    showCandidates(name, results, td, x, y);
  }).catch(function (err) {
    showToast('定義を探せませんでした', String(err));
  });
}

// 識別子とファイルが揃っていて、そのファイルが対応言語ならジャンプする。
function tryJump(td, name, x, y) {
  if (!td || !name) return false;
  const fromPath = filePathOf(td);
  const lang = fromPath && langOf(fromPath);
  if (!lang) return false;
  jumpToDefinition(name, lang, fromPath, td, x, y);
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
    if (tryJump(td, identifierAt(td, caret.node, caret.offset), e.clientX, e.clientY)) {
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
    // 選択中ならその文字列、カーソルだけならその位置の識別子。
    const picked = sel.isCollapsed
      ? identifierAt(td, sel.anchorNode, sel.anchorOffset)
      : sel.toString().trim();
    if (!picked || !IDENT.test(picked)) return;
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    if (tryJump(td, picked, rect.left, rect.bottom)) e.preventDefault();
  });
}
