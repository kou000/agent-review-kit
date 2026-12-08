import * as fs from 'fs';
import * as path from 'path';
import { DOCUMENT_ID_RE, documentAssetsDir, documentHtmlPath } from '../htmlDocument';
import { ensureDir, reviewPaths } from '../paths';
import { writeAssets } from '../render';
import { clearFinished, mutateDocumentIndex, nowIso } from '../store';
import { HtmlDocumentMeta } from '../types';

// Keep published documents (and thus the iframe payload) bounded.
const MAX_HTML_BYTES = 5 * 1024 * 1024;
// Assets (--assets) are served as separate files, not inlined, so they get
// their own, much larger cap: an E2E report's screenshots and recordings run
// to tens of MB. The total is checked before anything is copied.
export const MAX_ASSETS_BYTES = 500 * 1024 * 1024;

export interface PublishHtmlOptions {
  input?: string;
  documentId?: string;
  title?: string;
  // Directory whose contents are copied to documents/<id>/assets/ and served
  // from /doc/<id>/assets/<path> (a relative `assets/x.png` in the body points
  // there). Replaces the previous assets on re-publish; omitted = the assets
  // already stored for this document are kept as they are.
  assets?: string;
  // Routine re-publishes inside an active review must not erase a finish
  // signal that may have arrived concurrently from the browser (same contract
  // as `generate --preserve-finished`).
  preserveFinished?: boolean;
  cwd?: string;
}

// Best-effort <title> extraction for a first publish without --title.
function htmlTitle(html: string): string | null {
  const m = /<title[^>]*>([^<]*)<\/title>/i.exec(html);
  const t = m ? m[1].trim() : '';
  return t || null;
}

// Reuse the running server's port (when it serves this project) so the output
// can carry a ready-to-open URL.
function serverUrl(serverJson: string, cwd: string, id: string): string | null {
  try {
    const raw = JSON.parse(fs.readFileSync(serverJson, 'utf8')) as {
      port?: number;
      projectDir?: string;
    };
    if (typeof raw.port !== 'number' || raw.projectDir !== cwd) return null;
    return `http://localhost:${raw.port}/doc/${encodeURIComponent(id)}`;
  } catch {
    return null;
  }
}

interface AssetFile {
  rel: string[];
  src: string;
  size: number;
}

// Every file under dir (recursively), as path segments relative to dir.
// Symlinks to files are followed (their content is copied); symlinked
// directories and special files are refused so the walk cannot loop or pick
// up something that is not a plain file.
function listAssetFiles(dir: string, rel: string[] = []): AssetFile[] {
  const out: AssetFile[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const ent of entries) {
    const src = path.join(dir, ent.name);
    const segs = rel.concat(ent.name);
    if (ent.isDirectory()) {
      out.push(...listAssetFiles(src, segs));
      continue;
    }
    const st = ent.isSymbolicLink() ? fs.statSync(src) : fs.lstatSync(src);
    if (!st.isFile()) {
      throw new Error(`--assets に取り込めないもの（通常のファイル・ディレクトリ以外）があります: ${src}`);
    }
    out.push({ rel: segs, src, size: st.size });
  }
  return out;
}

interface AssetPlan {
  files: AssetFile[];
  bytes: number;
}

// Validate --assets and list what will be copied, before anything is written:
// a too-large or unreadable assets dir must fail the publish up front.
function planAssets(srcDir: string): AssetPlan {
  const stat = fs.statSync(srcDir);
  if (!stat.isDirectory()) throw new Error(`--assets はディレクトリを指定してください: ${srcDir}`);
  const files = listAssetFiles(srcDir);
  const bytes = files.reduce((sum, f) => sum + f.size, 0);
  if (bytes > MAX_ASSETS_BYTES) {
    throw new Error(
      `--assets の合計サイズが大きすぎます（${(bytes / 1024 / 1024).toFixed(1)}MB、最大 ${
        MAX_ASSETS_BYTES / 1024 / 1024
      }MB）: ${srcDir}`
    );
  }
  return { files, bytes };
}

// Replace documents/<id>/assets/ with the planned files. The copy is built in
// a staging dir next to it and swapped in by rename, so a failed copy leaves
// the previous assets untouched and the served dir is never half-written.
function importAssets(plan: AssetPlan, destDir: string): void {
  const parent = path.dirname(destDir);
  ensureDir(parent);
  const suffix = `${process.pid}-${Date.now()}`;
  const staging = path.join(parent, `.assets-staging-${suffix}`);
  const old = path.join(parent, `.assets-old-${suffix}`);
  try {
    ensureDir(staging); // an empty --assets dir still replaces the old assets
    for (const f of plan.files) {
      const dest = path.join(staging, ...f.rel);
      ensureDir(path.dirname(dest));
      fs.copyFileSync(f.src, dest);
    }
    if (fs.existsSync(destDir)) fs.renameSync(destDir, old);
    fs.renameSync(staging, destDir);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    fs.rmSync(old, { recursive: true, force: true });
  }
}

export function publishHtml(opts: PublishHtmlOptions = {}): void {
  const cwd = opts.cwd ?? process.cwd();
  if (!opts.input) {
    throw new Error('--input <path> を指定してください');
  }
  const id = opts.documentId;
  if (!id || !DOCUMENT_ID_RE.test(id)) {
    throw new Error(
      '--document-id には英数字で始まる 64 文字以内のスラッグ（[A-Za-z0-9._-]）を指定してください'
    );
  }

  const inputPath = path.resolve(cwd, opts.input);
  const stat = fs.statSync(inputPath);
  if (!stat.isFile()) throw new Error(`ファイルではありません: ${inputPath}`);
  if (stat.size > MAX_HTML_BYTES) {
    throw new Error(`HTML が大きすぎます（最大 ${MAX_HTML_BYTES / 1024 / 1024}MB）: ${inputPath}`);
  }
  // Stored verbatim: the browser renders it in an iframe whose response
  // carries a no-script CSP (see server.ts), which is what keeps scripts from
  // running and blocks external requests. The document is generated by the
  // user's own agent, so there is no untrusted-source threat to strip for.
  const html = fs.readFileSync(inputPath, 'utf8');
  const assetsSrc = opts.assets !== undefined ? path.resolve(cwd, opts.assets) : null;
  // documents/<id>/ would collide with the documents index file itself.
  if (assetsSrc && id === 'index.json') {
    throw new Error('--assets を使うときは --document-id に index.json 以外を指定してください');
  }
  const assetPlan = assetsSrc ? planAssets(assetsSrc) : null;

  const paths = reviewPaths(cwd);
  ensureDir(paths.dir);
  ensureDir(paths.branchDir);
  ensureDir(paths.documentsDir);
  // Same bootstrap as `generate`: publish-html may be the first command of an
  // HTML-only review, so the self-ignore and client assets must exist, and a
  // leftover finished marker must not stop wait-comments. Re-publishes during
  // an active review opt out so a concurrent browser finish is not erased.
  fs.writeFileSync(path.join(paths.dir, '.gitignore'), '*\n');
  writeAssets(paths);
  if (!opts.preserveFinished) clearFinished(paths.finished);

  // Assets first, body second, index last: a bumped revision (what the
  // browser reloads on) must always point at the new content and the files it
  // references, never at a stale file.
  if (assetPlan) importAssets(assetPlan, documentAssetsDir(paths, id));
  fs.writeFileSync(documentHtmlPath(paths, id), html);

  const meta = mutateDocumentIndex(paths.documentsIndex, (index): HtmlDocumentMeta => {
    const now = nowIso();
    const existing = index.documents.find((d) => d.id === id);
    if (existing) {
      existing.revision += 1;
      existing.updatedAt = now;
      if (opts.title) existing.title = opts.title;
      return existing;
    }
    const created: HtmlDocumentMeta = {
      id,
      title: opts.title ?? htmlTitle(html) ?? id,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    index.documents.push(created);
    return created;
  });

  console.log(
    JSON.stringify(
      {
        status: 'published',
        documentId: meta.id,
        title: meta.title,
        revision: meta.revision,
        htmlFile: documentHtmlPath(paths, id),
        ...(assetPlan
          ? {
              assetsDir: documentAssetsDir(paths, id),
              assetFiles: assetPlan.files.length,
              assetBytes: assetPlan.bytes,
            }
          : {}),
        url: serverUrl(paths.serverJson, cwd, id),
      },
      null,
      2
    )
  );
}
