import { api } from '../api.js';
import { copyPathButton, esc, fileTabUrl } from '../dom.js';
import { attachPinResize } from '../resize.js';
import { DIFF, state } from '../state.js';
import { addPin, removePin } from './pins.js';
import { byName } from './sidebar.js';

/* ---------- repository file viewer (support feature) ---------- */

// Render a full repo file as a read-only two-column table (line number +
// highlighted line). Shared by the repo-file pin panel and the standalone
// /file/<path> page. f mirrors the /api/file payload.
export function buildFileTable(f) {
  if (f.binary || f.tooLarge) {
    const d = document.createElement('div');
    d.className = 'empty-diff';
    d.textContent = f.binary
      ? 'バイナリファイル（表示できません）'
      : 'ファイルが大きすぎるため表示できません';
    return d;
  }
  const table = document.createElement('table');
  table.className = 'diff file-view';
  const lines = f.lines || [];
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const body = f.html && typeof f.html[i] === 'string' ? f.html[i] : esc(lines[i]);
    rows.push(
      '<tr><td class="num static">' + (i + 1) + '</td><td class="code">' + body + '</td></tr>'
    );
  }
  table.innerHTML = rows.join('');
  return table;
}

function buildRepoPinPanel(key, f) {
  const panel = document.createElement('aside');
  panel.className = 'pin-panel repo-pin-panel';
  panel.innerHTML =
    '<div class="pin-panel-header">' +
    '<span class="pin-panel-file"></span>' +
    '<a class="pin-panel-open" target="_blank" rel="noopener" title="新しいタブで開く">↗</a>' +
    '<span class="pin-panel-note">表示専用</span>' +
    '<button class="pin-panel-close" type="button" title="閉じる">✕</button>' +
    '</div>' +
    '<div class="pin-panel-body"></div>';
  // 定義へジャンプがクリック位置のファイルを知るため（definition.ts）。
  panel.dataset.file = f.path;
  const nameEl: any = panel.querySelector('.pin-panel-file');
  nameEl.textContent = f.path;
  nameEl.title = f.path;
  (panel.querySelector('.pin-panel-open') as any).href = '/file/' + encodeURIComponent(f.path);
  panel.querySelector('.pin-panel-header').insertBefore(
    copyPathButton(f.path),
    panel.querySelector('.pin-panel-open')
  );
  panel.querySelector('.pin-panel-close').addEventListener('click', function () {
    removePin(key);
  });
  panel.querySelector('.pin-panel-body').appendChild(buildFileTable(f));

  const resizer = document.createElement('div');
  resizer.className = 'pin-resizer';
  resizer.setAttribute('role', 'separator');
  resizer.setAttribute('aria-orientation', 'vertical');
  resizer.title = 'ドラッグでパネル幅を調整';
  attachPinResize(resizer, panel);
  panel.appendChild(resizer);
  panel.addEventListener('mousedown', function (e) { e.stopPropagation(); });
  return panel;
}

// Open a repository file in the pin stack; clicking the same file again
// closes its panel. Content is fetched on open, so it always reflects the
// working tree at that moment.
export function openRepoFile(filePath) {
  const key = 'repo:' + filePath;
  if (state.pins.some(function (p) { return p.index === key; })) {
    removePin(key);
    return;
  }
  api('GET', '/api/file?path=' + encodeURIComponent(filePath)).then(function (data) {
    addPin(key, buildRepoPinPanel(key, data.file));
  }).catch(function (err) {
    alert('ファイルを開けませんでした: ' + err);
  });
}

// 定義へジャンプの行き先: ファイルをピンパネルで開き（開いていれば使い回す）、
// 指定の行をパネルの中央に出して一時的に色を付ける。openRepoFile と違い、
// 開いているパネルを閉じることはしない。
export function openRepoFileAt(filePath, line) {
  const key = 'repo:' + filePath;
  const open = state.pins.find(function (p) { return p.index === key; });
  const ready = open
    ? Promise.resolve(open.el)
    : api('GET', '/api/file?path=' + encodeURIComponent(filePath)).then(function (data) {
      const panel = buildRepoPinPanel(key, data.file);
      addPin(key, panel);
      return panel;
    });
  return ready.then(function (panel) {
    const table = panel.querySelector('table.file-view');
    const tr = table && table.rows[line - 1];
    if (!tr) return;
    // scrollIntoView は外側の要素まで動かしてパネルの見出しを押し上げるので、
    // スクロールするパネル本体だけを動かす。
    const body = panel.querySelector('.pin-panel-body');
    if (body) body.scrollTop = Math.max(0, tr.offsetTop - body.clientHeight / 2);
    tr.classList.add('grep-line-flash');
    setTimeout(function () { tr.classList.remove('grep-line-flash'); }, 2500);
  });
}

// The direct child of `scope` matching `selector` and `match` — direct only,
// so a name that repeats at a deeper level can never be picked up instead.
function directChild(scope, selector, match) {
  const kids = scope.children;
  for (let i = 0; i < kids.length; i++) {
    const el: any = kids[i];
    if (el.matches && el.matches(selector) && match(el)) return el;
  }
  return null;
}

// Expand the directories leading to `filePath` in a tree built by
// renderRepoTree and return that file's row (null when the path isn't in the
// tree). A directory's children render lazily on its first expand, so the row
// does not exist until every ancestor has been opened — hence a click per
// level rather than one querySelector.
export function revealTreeFile(container, filePath) {
  const parts = String(filePath).split('/');
  let scope = container;
  for (let i = 0; i < parts.length - 1; i++) {
    const name = parts[i];
    const dir = directChild(scope, '.tree-dir', function (el) {
      return el.dataset.name === name;
    });
    if (!dir) return null;
    const children = dir.nextElementSibling;
    if (!children) return null;
    if (children.hidden) dir.click();
    scope = children;
  }
  return directChild(scope, '.tree-file', function (el) {
    return el.dataset.path === filePath;
  });
}

// Nested tree of every repository file (tracked + untracked, ignored
// excluded), for the sidebar's「リポジトリのファイル」
// section and the standalone /files page. Directories start collapsed and
// their children render lazily on first expand (repos can hold thousands of
// files). Files already in the diff are dimmed — their content is on the main
// page. Clicking a file toggles its pin panel; the /files page swaps that
// behavior via onOpenFile (omitted = review-page behavior, unchanged).
export function renderRepoTree(files, container, onOpenFile?) {
  const inDiff = {};
  DIFF.files.forEach(function (f) { inDiff[f.path] = true; });
  const root = { dirs: {}, files: [] };
  files.forEach(function (p) {
    const parts = String(p).split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      node.dirs[parts[i]] = node.dirs[parts[i]] || { dirs: {}, files: [] };
      node = node.dirs[parts[i]];
    }
    node.files.push({ name: parts[parts.length - 1], path: p });
  });
  (function render(node, parent, depth) {
    Object.keys(node.dirs).sort().forEach(function (name) {
      const dEl = document.createElement('div');
      dEl.className = 'tree-dir repo-dir';
      dEl.style.paddingLeft = (4 + depth * 12) + 'px';
      // Exact name for revealTreeFile — the label carries a caret and a
      // slash, so the text is not a reliable key.
      dEl.dataset.name = name;
      dEl.textContent = '▸ ' + name + '/';
      parent.appendChild(dEl);
      const children = document.createElement('div');
      children.hidden = true;
      parent.appendChild(children);
      let built = false;
      dEl.addEventListener('click', function () {
        const open = children.hidden;
        children.hidden = !open;
        dEl.textContent = (open ? '▾ ' : '▸ ') + name + '/';
        if (open && !built) {
          built = true;
          render(node.dirs[name], children, depth + 1);
        }
      });
    });
    node.files.sort(byName).forEach(function (f) {
      const fEl = document.createElement('div');
      fEl.className = 'tree-file repo-file' + (inDiff[f.path] ? ' in-diff' : '');
      fEl.style.paddingLeft = (4 + depth * 12) + 'px';
      fEl.dataset.path = f.path;
      const label = document.createElement('span');
      label.className = 'tree-name';
      label.textContent = f.name;
      label.title = inDiff[f.path] ? f.path + '（差分に含まれるファイル）' : f.path;
      fEl.appendChild(label);
      // 「新しいタブで開く」 link: pin panels vanish on the page's auto reload,
      // so offer a stable /files tab with this file open instead.
      const open = document.createElement('a');
      open.className = 'repo-file-open';
      open.href = fileTabUrl(f.path);
      open.target = '_blank';
      open.rel = 'noopener';
      open.title = f.path + ' を新しいタブで開く';
      open.setAttribute('aria-label', 'このファイルを新しいタブで開く');
      open.textContent = '↗';
      open.addEventListener('click', function (e) { e.stopPropagation(); });
      fEl.appendChild(open);
      fEl.addEventListener('click', function () { (onOpenFile || openRepoFile)(f.path); });
      parent.appendChild(fEl);
    });
  })(root, container, 0);
}
