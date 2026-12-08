import * as path from 'path';
import { ReviewPaths } from './paths';
import { loadDocumentIndex } from './store';
import { HtmlDocumentMeta } from './types';

// Document ids become file names (documents/<id>.html) and URL segments
// (/doc/<id>), so keep them to a safe slug shape. Same policy as snapshot ids:
// validate before any path or href use.
export const DOCUMENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function documentHtmlPath(paths: ReviewPaths, id: string): string {
  return path.join(paths.documentsDir, `${id}.html`);
}

export function findDocument(paths: ReviewPaths, id: string): HtmlDocumentMeta | null {
  if (!DOCUMENT_ID_RE.test(id)) return null;
  return (
    loadDocumentIndex(paths.documentsIndex).documents.find((d) => d.id === id) ?? null
  );
}

// Files published alongside a document with `publish-html --assets <dir>`
// (screenshots, videos, CSS...). They live under documents/<id>/assets/ and
// are served from /doc/<id>/assets/<path>, which is exactly where a relative
// `assets/x.png` in the body resolves to (the body is served from
// /doc/<id>/content).
export function documentAssetsDir(paths: ReviewPaths, id: string): string {
  return path.join(paths.documentsDir, id, 'assets');
}

// Extension -> Content-Type for document assets. The type comes from the
// extension only (served with nosniff); anything not listed is served as
// application/octet-stream so the browser never renders it as a page.
const ASSET_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.css': 'text/css; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.vtt': 'text/vtt; charset=utf-8',
};

export function mimeForAsset(file: string): string {
  return ASSET_MIME_BY_EXT[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}
