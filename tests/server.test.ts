import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { publishHtml } from '../src/commands/publishHtml';
import { applyServeSettings } from '../src/commands/serve';
import { resolveComment } from '../src/commands/resolveComment';
import { reviewPaths } from '../src/paths';
import { createServer } from '../src/server';
import { createSnapshot } from '../src/snapshot';
import { clearPr, reconcileViewed, savePr } from '../src/store';

let tmp: string;
let server: http.Server;
let baseUrl: string;
let documentId: string;

// The developer's real ~/.agent-review/.env must not leak into the tests
// (reviewPaths resolves envFile from the home directory); point HOME at an
// empty temp dir so every test starts from the built-in defaults.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-home-'));

function git(args: string[], cwd: string): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function silence<T>(fn: () => T): T {
  const original = console.log;
  console.log = () => {};
  try {
    return fn();
  } finally {
    console.log = original;
  }
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ark-server-'));
  git(['init'], tmp);
  git(['config', 'user.email', 'test@example.com'], tmp);
  git(['config', 'user.name', 'Test User'], tmp);
  fs.writeFileSync(path.join(tmp, 'README.md'), '# tmp repo\n');
  git(['add', 'README.md'], tmp);
  git(['commit', '-m', 'initial commit'], tmp);

  const inputFile = path.join(tmp, 'doc.html');
  fs.writeFileSync(
    inputFile,
    '<html><head><title>Server Test Doc</title></head><body><h1>Heading</h1><script>alert(1)</script></body></html>'
  );
  documentId = 'server-doc';
  silence(() => publishHtml({ input: inputFile, documentId, cwd: tmp }));

  server = createServer(reviewPaths(tmp));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('unexpected server address');
  baseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('GET /doc/<id> は 200 で HTML を返す', async () => {
  const res = await fetch(`${baseUrl}/doc/${documentId}`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes('Server Test Doc'));
  assert.ok(res.headers.get('content-type')?.includes('text/html'));
});

test('GET /doc/<id>/content は 200 で no-script CSP ヘッダ付きで本文をそのまま返す', async () => {
  const res = await fetch(`${baseUrl}/doc/${documentId}/content`);
  assert.equal(res.status, 200);
  const csp = res.headers.get('content-security-policy');
  assert.ok(csp);
  // The CSP is the no-script guarantee: script execution and external
  // requests are blocked at display time, so the body is served verbatim.
  assert.ok(csp!.includes("default-src 'none'"));
  assert.ok(!/script-src/.test(csp!));
  const body = await res.text();
  assert.ok(body.includes('<h1>Heading</h1>'));
  assert.ok(body.includes('<script>alert(1)</script>'));
});

test('GET /api/documents に登録した文書がある', async () => {
  const res = await fetch(`${baseUrl}/api/documents`);
  assert.equal(res.status, 200);
  const data = (await res.json()) as { documents: { id: string }[] };
  assert.ok(data.documents.some((d) => d.id === documentId));
});

// Raw GET that sends the path exactly as given (fetch() would normalize
// dot segments before the request leaves the client).
function rawGet(
  rawPath: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path: rawPath, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) })
      );
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

const ASSET_DOC = 'asset-doc';
const WEBM_BYTES = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));

function publishAssetDoc(): void {
  const input = path.join(tmp, 'asset-doc.html');
  fs.writeFileSync(input, '<p><img src="assets/shot.png"><video src="assets/rec.webm"></video></p>');
  const assets = path.join(tmp, 'asset-src');
  fs.mkdirSync(path.join(assets, 'sub dir'), { recursive: true });
  fs.writeFileSync(path.join(assets, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(assets, 'rec.webm'), WEBM_BYTES);
  fs.writeFileSync(path.join(assets, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  fs.writeFileSync(path.join(assets, 'style.css'), 'p{color:red}');
  fs.writeFileSync(path.join(assets, 'sub dir', '結果.jpg'), 'jpg');
  fs.writeFileSync(path.join(assets, 'data.bin'), 'bin');
  silence(() => publishHtml({ input, documentId: ASSET_DOC, assets, cwd: tmp }));
  // A file next to the assets dir, which no asset URL may reach.
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'TOP-SECRET-CONTENT');
}

test('GET /doc/<id>/content の CSP は画像・動画だけ同じオリジンを許し、スクリプト等は禁止のまま', async () => {
  const res = await fetch(`${baseUrl}/doc/${documentId}/content`);
  const csp = res.headers.get('content-security-policy') ?? '';
  assert.ok(csp.includes("img-src data: 'self'"));
  assert.ok(csp.includes("media-src data: 'self'"));
  assert.ok(csp.includes("default-src 'none'"));
  assert.ok(csp.includes("form-action 'none'"));
  assert.ok(csp.includes("base-uri 'none'"));
  assert.ok(!/script-src|connect-src|\*|https?:/.test(csp));
});

test('GET /doc/<id>/assets/<path> は取り込んだ素材を拡張子に応じた Content-Type で返す', async () => {
  publishAssetDoc();
  const cases: [string, string, string | Buffer][] = [
    ['shot.png', 'image/png', Buffer.from([0x89, 0x50, 0x4e, 0x47])],
    ['rec.webm', 'video/webm', WEBM_BYTES],
    ['icon.svg', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg"></svg>'],
    ['style.css', 'text/css; charset=utf-8', 'p{color:red}'],
    [`${encodeURIComponent('sub dir')}/${encodeURIComponent('結果.jpg')}`, 'image/jpeg', 'jpg'],
    ['data.bin', 'application/octet-stream', 'bin'],
  ];
  for (const [rel, type, body] of cases) {
    const res = await fetch(`${baseUrl}/doc/${ASSET_DOC}/assets/${rel}`);
    assert.equal(res.status, 200, rel);
    assert.equal(res.headers.get('content-type'), type, rel);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('accept-ranges'), 'bytes');
    // Opened directly in a tab, an asset (e.g. an SVG) must not run script.
    const csp = res.headers.get('content-security-policy') ?? '';
    assert.ok(csp.includes("default-src 'none'") && csp.includes('sandbox'), rel);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), Buffer.from(body), rel);
  }
});

test('GET /doc/<id>/assets/<path> は Range 指定に 206 で部分を返し、範囲外は 416', async () => {
  const url = `${baseUrl}/doc/${ASSET_DOC}/assets/rec.webm`;
  const mid = await fetch(url, { headers: { Range: 'bytes=100-199' } });
  assert.equal(mid.status, 206);
  assert.equal(mid.headers.get('content-range'), 'bytes 100-199/1000');
  assert.equal(mid.headers.get('content-length'), '100');
  assert.deepEqual(Buffer.from(await mid.arrayBuffer()), WEBM_BYTES.subarray(100, 200));

  const open = await fetch(url, { headers: { Range: 'bytes=900-' } });
  assert.equal(open.status, 206);
  assert.equal(open.headers.get('content-range'), 'bytes 900-999/1000');
  assert.deepEqual(Buffer.from(await open.arrayBuffer()), WEBM_BYTES.subarray(900));

  const suffix = await fetch(url, { headers: { Range: 'bytes=-10' } });
  assert.equal(suffix.status, 206);
  assert.equal(suffix.headers.get('content-range'), 'bytes 990-999/1000');

  const beyond = await fetch(url, { headers: { Range: 'bytes=5000-' } });
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers.get('content-range'), 'bytes */1000');
  await beyond.arrayBuffer();
});

test('GET /doc/<id>/assets/ はパストラバーサル・symlink・未知の文書・存在しない素材を 404 にする', async () => {
  const storedAssets = path.join(
    reviewPaths(tmp).documentsDir,
    ASSET_DOC,
    'assets'
  );
  fs.symlinkSync(path.join(tmp, 'secret.txt'), path.join(storedAssets, 'link.txt'));
  const bad = [
    `/doc/${ASSET_DOC}/assets/../../../../secret.txt`,
    `/doc/${ASSET_DOC}/assets/%2e%2e/%2e%2e/%2e%2e/%2e%2e/secret.txt`,
    `/doc/${ASSET_DOC}/assets/..%2f..%2f..%2f..%2fsecret.txt`,
    `/doc/${ASSET_DOC}/assets/..%5c..%5csecret.txt`,
    `/doc/${ASSET_DOC}/assets/%2Fetc%2Fpasswd`,
    `/doc/${ASSET_DOC}/assets/shot.png%00`,
    `/doc/${ASSET_DOC}/assets/sub%20dir`,
    `/doc/${ASSET_DOC}/assets/link.txt`,
    `/doc/${ASSET_DOC}/assets/missing.png`,
    `/doc/no-such-doc/assets/shot.png`,
    `/doc/${documentId}/assets/shot.png`,
  ];
  for (const p of bad) {
    const res = await rawGet(p);
    assert.equal(res.status, 404, p);
    assert.ok(!res.body.toString().includes('TOP-SECRET-CONTENT'), p);
  }
});

test('POST /api/comments（kind: element）は 201 で documentId/htmlTarget を返す', async () => {
  const res = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      documentId,
      htmlTarget: { kind: 'element', selector: 'h1', tag: 'h1', label: 'h1' },
      body: 'この見出しについて',
    }),
  });
  assert.equal(res.status, 201);
  const data = (await res.json()) as {
    comment: { id: string; documentId: string; htmlTarget: { kind: string; selector: string } };
  };
  assert.equal(data.comment.documentId, documentId);
  assert.equal(data.comment.htmlTarget.kind, 'element');
  assert.equal(data.comment.htmlTarget.selector, 'h1');
});

test('POST /api/comments（kind: text, selectedText 無し）は 400 になる', async () => {
  const res = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      documentId,
      htmlTarget: { kind: 'text', selector: 'p', tag: 'p', label: 'p' },
      body: 'x',
    }),
  });
  assert.equal(res.status, 400);
});

test('未知の documentId は 400 になる', async () => {
  const res = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      documentId: 'no-such-doc',
      htmlTarget: { kind: 'element', selector: 'h1', tag: 'h1', label: 'h1' },
      body: 'x',
    }),
  });
  assert.equal(res.status, 400);
});

test('documentId コメントへの返信は documentId/htmlTarget を継承する', async () => {
  const created = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      documentId,
      htmlTarget: { kind: 'element', selector: 'h1', tag: 'h1', label: 'h1' },
      body: '親コメント',
    }),
  });
  const parent = ((await created.json()) as { comment: { id: string } }).comment;

  const replyRes = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentId: parent.id, body: '返信です' }),
  });
  assert.equal(replyRes.status, 201);
  const reply = ((await replyRes.json()) as {
    comment: { documentId: string; htmlTarget: { selector: string } | null; parentId: string };
  }).comment;
  assert.equal(reply.documentId, documentId);
  assert.equal(reply.htmlTarget?.selector, 'h1');
  assert.equal(reply.parentId, parent.id);
});

test('file だけのコメント（ファイル全体）は 201 で side/行がすべて null になる', async () => {
  const res = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: 'README.md', body: 'このファイル全体への指摘' }),
  });
  assert.equal(res.status, 201);
  const c = ((await res.json()) as {
    comment: {
      file: string;
      side: null;
      startLine: null;
      endLine: null;
      startDiffLine: null;
      endDiffLine: null;
    };
  }).comment;
  assert.equal(c.file, 'README.md');
  assert.equal(c.side, null);
  assert.equal(c.startLine, null);
  assert.equal(c.endLine, null);
  assert.equal(c.startDiffLine, null);
  assert.equal(c.endDiffLine, null);
});

test('side を送るなら行アンカーは必須のまま（file + side だけは 400）', async () => {
  const res = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: 'README.md', side: 'new', body: 'x' }),
  });
  assert.equal(res.status, 400);
});

test('ファイル全体コメントへの返信は file を継承し、行アンカーは null のまま', async () => {
  const created = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ file: 'README.md', body: '親（ファイル全体）' }),
  });
  const parent = ((await created.json()) as { comment: { id: string } }).comment;

  const replyRes = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentId: parent.id, body: '返信です' }),
  });
  assert.equal(replyRes.status, 201);
  const reply = ((await replyRes.json()) as {
    comment: { file: string; side: null; startLine: null; parentId: string };
  }).comment;
  assert.equal(reply.file, 'README.md');
  assert.equal(reply.side, null);
  assert.equal(reply.startLine, null);
  assert.equal(reply.parentId, parent.id);
});

test('POST /api/comments/<id>/resolve は大元のコメントの未解決の返信もまとめて resolve する', async () => {
  const post = async (payload: Record<string, unknown>): Promise<{ id: string }> => {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { comment: { id: string } }).comment;
  };
  const parent = await post({ body: 'カスケード親' });
  const reply1 = await post({ parentId: parent.id, body: '返信1' });
  const reply2 = await post({ parentId: parent.id, body: '返信2' });

  const res = await fetch(
    `${baseUrl}/api/comments/${parent.id}/resolve`,
    { method: 'POST' }
  );
  assert.equal(res.status, 200);

  const all = ((await (await fetch(`${baseUrl}/api/comments`)).json()) as {
    comments: { id: string; status: string }[];
  }).comments;
  const byId = new Map(all.map((c) => [c.id, c.status]));
  assert.equal(byId.get(parent.id), 'resolved');
  assert.equal(byId.get(reply1.id), 'resolved');
  assert.equal(byId.get(reply2.id), 'resolved');
});

// 解決済みスレッドに後から返信が生えたときの救済経路。resolved な親へもう一度
// resolve を投げると、あとから生えた open な返信だけがまとめて resolved になる。
test('resolved な大元に resolve を再度呼ぶと、後から追加された返信も resolve される', async () => {
  const post = async (payload: Record<string, unknown>): Promise<{ id: string }> => {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { comment: { id: string } }).comment;
  };
  const resolve = async (id: string): Promise<void> => {
    const res = await fetch(`${baseUrl}/api/comments/${id}/resolve`, { method: 'POST' });
    assert.equal(res.status, 200);
  };
  const parent = await post({ body: '再カスケード親' });
  await resolve(parent.id);

  // 親が解決済みになったあとに生えた返信。
  const late1 = await post({ parentId: parent.id, body: '後から返信1' });
  const late2 = await post({ parentId: parent.id, body: '後から返信2' });

  await resolve(parent.id);

  const all = ((await (await fetch(`${baseUrl}/api/comments`)).json()) as {
    comments: { id: string; status: string }[];
  }).comments;
  const byId = new Map(all.map((c) => [c.id, c.status]));
  assert.equal(byId.get(parent.id), 'resolved');
  assert.equal(byId.get(late1.id), 'resolved');
  assert.equal(byId.get(late2.id), 'resolved');
});

// 画面の「エージェントに再送」の土台（resolved から直接 open に戻す API 経路）。
// resolve は親から返信へカスケードするが、その取り消し（PATCH status=open）は
// カスケードしない非対称な挙動であることを固定する。
test('resolved なコメントは PATCH status=open で未解決に戻せる（返信はカスケードしない）', async () => {
  const post = async (payload: Record<string, unknown>): Promise<{ id: string }> => {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { comment: { id: string } }).comment;
  };
  const parent = await post({ body: '解決取り消しの親' });
  const reply = await post({ parentId: parent.id, body: '解決取り消しの返信' });

  const resolved = await fetch(`${baseUrl}/api/comments/${parent.id}/resolve`, { method: 'POST' });
  assert.equal(resolved.status, 200);

  const patched = await fetch(`${baseUrl}/api/comments/${encodeURIComponent(parent.id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'open' }),
  });
  assert.equal(patched.status, 200);
  assert.equal(((await patched.json()) as { comment: { status: string } }).comment.status, 'open');

  const all = ((await (await fetch(`${baseUrl}/api/comments`)).json()) as {
    comments: { id: string; status: string }[];
  }).comments;
  const byId = new Map(all.map((c) => [c.id, c.status]));
  assert.equal(byId.get(parent.id), 'open');
  // カスケードで resolved になった返信はそのまま（解除は単一コメントのみ）。
  assert.equal(byId.get(reply.id), 'resolved');
});

// 画面の「Unresolve」ボタンの土台。open ではなく answered に戻すことで、画面上は
// 要確認として残るが wait-comments の配達対象（open）には入らない。ここでは
// answered への PATCH が通ること・返信へカスケードしないことを固定する
// （tooltip の「まとめて解決された返信は元に戻らない」の根拠）。
test('resolved なコメントは PATCH status=answered で要確認に戻せる（返信はカスケードしない）', async () => {
  const post = async (payload: Record<string, unknown>): Promise<{ id: string }> => {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { comment: { id: string } }).comment;
  };
  const parent = await post({ body: 'Unresolve の親' });
  const reply = await post({ parentId: parent.id, body: 'Unresolve の返信' });

  const resolved = await fetch(`${baseUrl}/api/comments/${parent.id}/resolve`, { method: 'POST' });
  assert.equal(resolved.status, 200);

  const patched = await fetch(`${baseUrl}/api/comments/${encodeURIComponent(parent.id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'answered' }),
  });
  assert.equal(patched.status, 200);
  assert.equal(
    ((await patched.json()) as { comment: { status: string } }).comment.status,
    'answered',
  );

  const all = ((await (await fetch(`${baseUrl}/api/comments`)).json()) as {
    comments: { id: string; status: string }[];
  }).comments;
  const byId = new Map(all.map((c) => [c.id, c.status]));
  assert.equal(byId.get(parent.id), 'answered');
  // カスケードで resolved になった返信はそのまま（解除は単一コメントのみ）。
  assert.equal(byId.get(reply.id), 'resolved');
});

test('resolve-comment CLI でも大元を --status resolved にすると未解決の返信が resolve される', async () => {
  const post = async (payload: Record<string, unknown>): Promise<{ id: string }> => {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { comment: { id: string } }).comment;
  };
  const parent = await post({ body: 'CLI カスケード親' });
  const reply = await post({ parentId: parent.id, body: 'CLI 返信' });

  silence(() => resolveComment({ id: parent.id, status: 'resolved', message: '閉じます', cwd: tmp }));

  const all = ((await (await fetch(`${baseUrl}/api/comments`)).json()) as {
    comments: { id: string; status: string }[];
  }).comments;
  const byId = new Map(all.map((c) => [c.id, c.status]));
  assert.equal(byId.get(parent.id), 'resolved');
  assert.equal(byId.get(reply.id), 'resolved');
});

test('resolve-comment CLI で --status seen のときは返信へカスケードしない', async () => {
  const post = async (payload: Record<string, unknown>): Promise<{ id: string }> => {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { comment: { id: string } }).comment;
  };
  const parent = await post({ body: 'seen 親' });
  const reply = await post({ parentId: parent.id, body: 'seen 返信' });

  silence(() => resolveComment({ id: parent.id, status: 'seen', cwd: tmp }));

  const all = ((await (await fetch(`${baseUrl}/api/comments`)).json()) as {
    comments: { id: string; status: string }[];
  }).comments;
  const byId = new Map(all.map((c) => [c.id, c.status]));
  assert.equal(byId.get(parent.id), 'seen');
  assert.equal(byId.get(reply.id), 'open');
});

test('既存 diff コメント投稿は回帰なく動作する', async () => {
  const res = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'a.ts',
      side: 'new',
      startLine: 1,
      endLine: 1,
      startDiffLine: 1,
      endDiffLine: 1,
      body: 'x',
    }),
  });
  assert.equal(res.status, 201);
  const data = (await res.json()) as { comment: { file: string } };
  assert.equal(data.comment.file, 'a.ts');
});

test('diff コメントは code スナップショット（当時のコードと前後行）を保存する', async () => {
  const res = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'snap.ts',
      side: 'new',
      startLine: 10,
      endLine: 11,
      startDiffLine: 20,
      endDiffLine: 21,
      body: 'ここ',
      code: { before: ['b1', 'b2'], lines: ['hit1', 'hit2'], after: ['a1'] },
    }),
  });
  assert.equal(res.status, 201);
  const { comment } = (await res.json()) as {
    comment: { id: string; code?: { before: string[]; lines: string[]; after: string[] } };
  };
  assert.deepEqual(comment.code?.before, ['b1', 'b2']);
  assert.deepEqual(comment.code?.lines, ['hit1', 'hit2']);
  assert.deepEqual(comment.code?.after, ['a1']);

  // 返信はアンカーと一緒に code も引き継ぐ（返信だけ配達されても対象が分かる）
  const replyRes = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentId: comment.id, body: 'やっぱりこう' }),
  });
  assert.equal(replyRes.status, 201);
  const reply = (await replyRes.json()) as { comment: { code?: { lines: string[] } } };
  assert.deepEqual(reply.comment.code?.lines, ['hit1', 'hit2']);
});

test('code スナップショットは拡張子から言語を引いて Shiki トークンを焼き込む', async () => {
  const post = async (file: string): Promise<Record<string, unknown> | undefined> => {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        file,
        side: 'new',
        startLine: 2,
        endLine: 2,
        startDiffLine: 2,
        endDiffLine: 2,
        body: 'x',
        code: { before: ['const a = 1;'], lines: ['const b = 2;'], after: [] },
      }),
    });
    assert.equal(res.status, 201);
    const data = (await res.json()) as { comment: { code?: Record<string, unknown> } };
    return data.comment.code;
  };

  const code = await post('hl.ts');
  const tokens = code?.tokens as { t: string; s?: string }[][];
  // before + lines + after と平行な 1 行 1 エントリ。
  assert.equal(tokens.length, 2);
  // トークンを連結すると元の行に戻る（クライアント側の一致チェックの前提）。
  assert.equal(tokens[0].map((t) => t.t).join(''), 'const a = 1;');
  assert.equal(tokens[1].map((t) => t.t).join(''), 'const b = 2;');
  assert.ok(tokens[0].some((t) => typeof t.s === 'string' && t.s.startsWith('color:#')));

  // 言語が引けない拡張子ではトークンなし（素のテキスト表示にフォールバック）。
  const plain = await post('hl.unknownext');
  assert.ok(plain && !('tokens' in plain));
});

test('不正・過大な code はコメントを落とさずフィールドだけ省かれる', async () => {
  const post = async (code: unknown): Promise<Record<string, unknown>> => {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        file: 'snap.ts',
        side: 'new',
        startLine: 1,
        endLine: 1,
        startDiffLine: 1,
        endDiffLine: 1,
        body: 'x',
        code,
      }),
    });
    assert.equal(res.status, 201);
    const data = (await res.json()) as { comment: Record<string, unknown> };
    return data.comment;
  };

  assert.ok(!('code' in (await post({ before: [], lines: 'not-an-array', after: [] }))));
  assert.ok(!('code' in (await post({ before: [], lines: [], after: [] }))));
  assert.ok(!('code' in (await post('nope'))));
  const huge = new Array(401).fill('x');
  assert.ok(!('code' in (await post({ before: [], lines: huge, after: [] }))));
  const longLine = 'x'.repeat(2001);
  assert.ok(!('code' in (await post({ before: [], lines: [longLine], after: [] }))));
});

test('全体コメントには code を送っても保存されない', async () => {
  const res = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: '全体', code: { before: [], lines: ['x'], after: [] } }),
  });
  assert.equal(res.status, 201);
  const data = (await res.json()) as { comment: Record<string, unknown> };
  assert.ok(!('code' in data.comment));
});

test('intent は diff コメント・全体コメント・返信・ドキュメントコメントに保存される', async () => {
  const post = async (payload: Record<string, unknown>): Promise<{ id: string; intent?: string }> => {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { comment: { id: string; intent?: string } }).comment;
  };

  const diff = await post({
    file: 'a.ts',
    side: 'new',
    startLine: 1,
    endLine: 1,
    startDiffLine: 1,
    endDiffLine: 1,
    body: 'これは何のため？',
    intent: 'question',
  });
  assert.equal(diff.intent, 'question');

  const overall = await post({ body: '全体への質問', intent: 'question' });
  assert.equal(overall.intent, 'question');

  const reply = await post({ parentId: overall.id, body: '追撃質問', intent: 'question' });
  assert.equal(reply.intent, 'question');

  const doc = await post({
    documentId,
    htmlTarget: { kind: 'element', selector: 'h1', tag: 'h1', label: 'h1' },
    body: 'ここは？',
    intent: 'question',
  });
  assert.equal(doc.intent, 'question');
});

test('intent 省略時はフィールドごと省かれ、不正な値は 400 になる', async () => {
  const created = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'intent なし' }),
  });
  assert.equal(created.status, 201);
  const comment = ((await created.json()) as { comment: Record<string, unknown> }).comment;
  assert.ok(!('intent' in comment));

  const bad = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'x', intent: 'refactor' }),
  });
  assert.equal(bad.status, 400);
});

test('返信の snapshotAnchor は保存され、アンカーは親からのコピーのまま', async () => {
  const post = (payload: Record<string, unknown>): Promise<Response> =>
    fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  const parentRes = await post({
    file: 'parent.ts',
    side: 'new',
    startLine: 3,
    endLine: 4,
    startDiffLine: 5,
    endDiffLine: 6,
    body: '修正対象のコメント',
  });
  assert.equal(parentRes.status, 201);
  const parent = ((await parentRes.json()) as { comment: { id: string } }).comment;

  const snapshotAnchor = {
    snapshotId: 'snap_abc123',
    file: 'src/fixed.ts',
    side: 'old',
    startLine: 10,
    endLine: 12,
  };
  const replyRes = await post({
    parentId: parent.id,
    body: '修正差分のこの行は？',
    // The page's selection is sent too; the reply's anchor still comes from
    // the parent.
    file: 'src/fixed.ts',
    side: 'old',
    startLine: 10,
    endLine: 12,
    startDiffLine: 1,
    endDiffLine: 3,
    snapshotAnchor,
  });
  assert.equal(replyRes.status, 201);
  const reply = ((await replyRes.json()) as {
    comment: {
      id: string;
      file: string;
      side: string;
      startLine: number;
      endLine: number;
      parentId: string;
      snapshotAnchor?: Record<string, unknown>;
    };
  }).comment;
  assert.equal(reply.parentId, parent.id);
  assert.equal(reply.file, 'parent.ts');
  assert.equal(reply.side, 'new');
  assert.equal(reply.startLine, 3);
  assert.equal(reply.endLine, 4);
  assert.deepEqual(reply.snapshotAnchor, snapshotAnchor);

  const all = ((await (await fetch(`${baseUrl}/api/comments`)).json()) as {
    comments: { id: string; snapshotAnchor?: Record<string, unknown> }[];
  }).comments;
  assert.deepEqual(all.find((c) => c.id === reply.id)?.snapshotAnchor, snapshotAnchor);

  // A reply to that reply is normalized to the top-level parent, and the
  // anchor is per message: it is not inherited.
  const followRes = await post({ parentId: reply.id, body: '追撃' });
  assert.equal(followRes.status, 201);
  const follow = ((await followRes.json()) as { comment: Record<string, unknown> }).comment;
  assert.equal(follow.parentId, parent.id);
  assert.ok(!('snapshotAnchor' in follow));
});

test('snapshotAnchor の不正な値と返信以外での指定は 400 になり、保存されない', async () => {
  const parentRes = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'snapshotAnchor 検証の親' }),
  });
  const parent = ((await parentRes.json()) as { comment: { id: string } }).comment;
  const valid = { snapshotId: 'snap_abc123', file: 'a.ts', side: 'new', startLine: 1, endLine: 2 };
  const cases: Array<[string, unknown]> = [
    ['オブジェクトでない', 'snap_abc123'],
    ['配列', [valid]],
    ['snapshotId の形が違う', { ...valid, snapshotId: '../snap_abc123' }],
    ['snapshotId が無い', { ...valid, snapshotId: undefined }],
    ['file が空', { ...valid, file: '' }],
    ['file が文字列でない', { ...valid, file: 1 }],
    ['side が old/new 以外', { ...valid, side: 'both' }],
    ['startLine が 0', { ...valid, startLine: 0 }],
    ['startLine が負', { ...valid, startLine: -1 }],
    ['endLine が小数', { ...valid, endLine: 1.5 }],
    ['endLine が文字列', { ...valid, endLine: '2' }],
    ['startLine > endLine', { ...valid, startLine: 3, endLine: 2 }],
  ];
  const before = ((await (await fetch(`${baseUrl}/api/comments`)).json()) as {
    comments: unknown[];
  }).comments.length;
  for (const [label, snapshotAnchor] of cases) {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentId: parent.id, body: 'x', snapshotAnchor }),
    });
    assert.equal(res.status, 400, label);
  }

  // A top-level comment's own anchor already says where it was written.
  const top = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'トップレベル', snapshotAnchor: valid }),
  });
  assert.equal(top.status, 400);

  const after = ((await (await fetch(`${baseUrl}/api/comments`)).json()) as {
    comments: unknown[];
  }).comments.length;
  assert.equal(after, before);

  // Omitted (and null) leave the field off the stored reply.
  const plain = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentId: parent.id, body: '普通の返信', snapshotAnchor: null }),
  });
  assert.equal(plain.status, 201);
  const comment = ((await plain.json()) as { comment: Record<string, unknown> }).comment;
  assert.ok(!('snapshotAnchor' in comment));
});

test('readOnlyMode の間は intent が question に強制される', async () => {
  const setReadOnly = async (on: boolean): Promise<void> => {
    const res = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ readOnlyMode: on }),
    });
    assert.equal(res.status, 200);
  };
  const post = async (payload: Record<string, unknown>): Promise<{ intent?: string }> => {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { comment: { intent?: string } }).comment;
  };

  await setReadOnly(true);
  try {
    // Explicit 修正依頼 and an omitted intent both land on question: a form
    // rendered before the toggle must not slip a fix request through.
    assert.equal((await post({ body: '直して', intent: 'fix' })).intent, 'question');
    assert.equal((await post({ body: 'intent なし' })).intent, 'question');
    // Validation still runs first.
    const bad = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'x', intent: 'refactor' }),
    });
    assert.equal(bad.status, 400);
  } finally {
    await setReadOnly(false);
  }
  assert.equal((await post({ body: '解除後は修正依頼', intent: 'fix' })).intent, 'fix');
});

// Regression: the standalone /snapshot/<id> diff page must carry the same
// baked Shiki highlighting as the main review page. Before the fix the snapshot
// route built DiffData straight from the patch without calling bakeHighlight,
// so every cell rendered as uncolored plain text.
test('GET /snapshot/<id> は Shiki のハイライト（inline color span）を含む', async () => {
  const gitOut = (args: string[]): string =>
    execFileSync('git', args, { cwd: tmp, encoding: 'utf8' });

  // A TypeScript change to highlight, captured as a snapshot off a commit.
  fs.writeFileSync(path.join(tmp, 'snap.ts'), 'export const answer: number = 42;\n');
  git(['add', 'snap.ts'], tmp);
  git(['commit', '-m', 'add snap.ts'], tmp);
  const sha = gitOut(['rev-parse', 'HEAD']).trim();

  const created = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'スナップショット対象コメント' }),
  });
  const commentId = ((await created.json()) as { comment: { id: string } }).comment.id;

  const paths = reviewPaths(tmp);
  const snap = silence(() => createSnapshot(paths, tmp, { commentId, commit: sha }));

  const res = await fetch(`${baseUrl}/snapshot/${snap.id}`);
  assert.equal(res.status, 200);
  const body = await res.text();
  // Shiki bakes token colors as inline <span style="color:…"> into the diff
  // payload; that inline color is the highlighting the main page also emits
  // (the stylesheet itself only uses CSS vars, never a literal color:#hex).
  assert.match(body, /color:#[0-9a-fA-F]{6}/);
  // The colors live on the diff cell's per-line `html` field, proving it is the
  // diff content that is highlighted (not incidental chrome).
  assert.ok(body.includes('"html":'));
});

/* ---------- personal memo (自分用メモ) ---------- */

test('GET /api/memo はファイルが無いとき空テキストを返す', async () => {
  const res = await fetch(`${baseUrl}/api/memo`);
  assert.equal(res.status, 200);
  const data = (await res.json()) as { text: string; updatedAt?: string };
  assert.equal(data.text, '');
  assert.equal(data.updatedAt, undefined);
});

test('PUT /api/memo で保存したテキストを GET で取得できる', async () => {
  const text = '自分用メモ\n2 行目';
  const put = await fetch(`${baseUrl}/api/memo`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  assert.equal(put.status, 200);
  const putData = (await put.json()) as { text: string; updatedAt?: string };
  assert.equal(putData.text, text);
  assert.ok(putData.updatedAt);

  const get = await fetch(`${baseUrl}/api/memo`);
  const getData = (await get.json()) as { text: string; updatedAt?: string };
  assert.equal(getData.text, text);
  assert.equal(getData.updatedAt, putData.updatedAt);
  // settings.json（エージェントに渡る）ではなく memo.json に保存される。
  assert.ok(fs.existsSync(reviewPaths(tmp).memo));
});

test('PUT /api/memo は text が文字列でなければ 400 で、保存内容は変わらない', async () => {
  await fetch(`${baseUrl}/api/memo`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'keep' }),
  });
  for (const body of [{}, { text: 123 }, { text: null }, { text: ['a'] }]) {
    const res = await fetch(`${baseUrl}/api/memo`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 400);
  }
  const get = await fetch(`${baseUrl}/api/memo`);
  const getData = (await get.json()) as { text: string };
  assert.equal(getData.text, 'keep');
});

/* ---------- viewed ("確認済み") state ---------- */

test('reconcileViewed は現在ハッシュと一致するエントリだけ残す', () => {
  const saved = { 'a.ts': 'h1', 'b.ts': 'h2', 'gone.ts': 'h3' };
  const current = { 'a.ts': 'h1', 'b.ts': 'CHANGED' };
  // a.ts matches (kept); b.ts hash changed (dropped); gone.ts absent from the
  // current diff (dropped). Nothing not in `current` is ever kept.
  assert.deepEqual(reconcileViewed(saved, current), { 'a.ts': 'h1' });
});

test('GET /api/viewed は初期状態で空マップを返す', async () => {
  const res = await fetch(`${baseUrl}/api/viewed`);
  assert.equal(res.status, 200);
  const data = (await res.json()) as { viewed: Record<string, string> };
  assert.deepEqual(data.viewed, {});
});

test('PUT /api/viewed は全置換で保存し GET で取得できる', async () => {
  const put = await fetch(`${baseUrl}/api/viewed`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ viewed: { 'a.ts': 'h1', 'b.ts': 'h2' } }),
  });
  assert.equal(put.status, 200);
  const putData = (await put.json()) as { viewed: Record<string, string> };
  assert.deepEqual(putData.viewed, { 'a.ts': 'h1', 'b.ts': 'h2' });

  const get = await fetch(`${baseUrl}/api/viewed`);
  const getData = (await get.json()) as { viewed: Record<string, string> };
  assert.deepEqual(getData.viewed, { 'a.ts': 'h1', 'b.ts': 'h2' });
});

test('POST /api/viewed/reconcile はハッシュ不一致・消えたファイルを無効化して永続化する', async () => {
  await fetch(`${baseUrl}/api/viewed`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ viewed: { 'a.ts': 'h1', 'b.ts': 'h2', 'gone.ts': 'h3' } }),
  });

  const rec = await fetch(`${baseUrl}/api/viewed/reconcile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    // b.ts changed, gone.ts no longer in the diff, c.ts is new & unviewed.
    body: JSON.stringify({ hashes: { 'a.ts': 'h1', 'b.ts': 'CHANGED', 'c.ts': 'h4' } }),
  });
  assert.equal(rec.status, 200);
  const recData = (await rec.json()) as { viewed: Record<string, string> };
  assert.deepEqual(recData.viewed, { 'a.ts': 'h1' });

  // The pruned map is persisted, not just returned.
  const get = await fetch(`${baseUrl}/api/viewed`);
  const getData = (await get.json()) as { viewed: Record<string, string> };
  assert.deepEqual(getData.viewed, { 'a.ts': 'h1' });
});

test('viewedAutoReset: false のとき POST /api/viewed/reconcile は間引きをスキップしてエントリを維持する', async () => {
  // Disable auto-reset via the settings API.
  await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ viewedAutoReset: false }),
  });

  // Seed the viewed map with entries that would normally be pruned.
  await fetch(`${baseUrl}/api/viewed`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ viewed: { 'a.ts': 'h1', 'b.ts': 'h2', 'gone.ts': 'h3' } }),
  });

  // Reconcile: b.ts changed, gone.ts absent — both should be kept when
  // viewedAutoReset is false.
  const rec = await fetch(`${baseUrl}/api/viewed/reconcile`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: { 'a.ts': 'h1', 'b.ts': 'CHANGED', 'c.ts': 'h4' } }),
  });
  assert.equal(rec.status, 200);
  const recData = (await rec.json()) as { viewed: Record<string, string> };
  // All three original entries must survive (no pruning).
  assert.deepEqual(recData.viewed, { 'a.ts': 'h1', 'b.ts': 'h2', 'gone.ts': 'h3' });

  // The unpruned map is also persisted.
  const get = await fetch(`${baseUrl}/api/viewed`);
  const getData = (await get.json()) as { viewed: Record<string, string> };
  assert.deepEqual(getData.viewed, { 'a.ts': 'h1', 'b.ts': 'h2', 'gone.ts': 'h3' });

  // Restore default so subsequent tests are unaffected.
  await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ viewedAutoReset: true }),
  });
});

test('PUT /api/viewed に不正な形（配列や非文字列値）を渡すと 400 になる', async () => {
  const arr = await fetch(`${baseUrl}/api/viewed`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ viewed: ['a.ts'] }),
  });
  assert.equal(arr.status, 400);

  const nonString = await fetch(`${baseUrl}/api/viewed`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ viewed: { 'a.ts': 123 } }),
  });
  assert.equal(nonString.status, 400);
});

/* ---------- 手動修正 (POST /api/edit) ---------- */

function postEdit(payload: Record<string, unknown>): Promise<Response> {
  return fetch(`${baseUrl}/api/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      startLine: 1,
      endLine: 1,
      startDiffLine: 1,
      endDiffLine: 1,
      ...payload,
    }),
  });
}

test('POST /api/edit は行範囲を書き換え、記録コメントを作り、review.html を再生成する', async () => {
  const target = path.join(tmp, 'edit-target.txt');
  fs.writeFileSync(target, 'line1\nline2\nline3\n');
  git(['add', 'edit-target.txt'], tmp);
  git(['commit', '-m', 'add edit-target'], tmp);
  fs.writeFileSync(target, 'line1\nline2 modified\nline3\n');

  const statusBefore = (await (await fetch(`${baseUrl}/api/status`)).json()) as {
    total: number;
    unresolved: number;
  };

  const res = await postEdit({
    file: 'edit-target.txt',
    startLine: 2,
    endLine: 2,
    expectedText: 'line2 modified',
    newText: 'line2 hand-fixed\nline2b added',
  });
  assert.equal(res.status, 200);
  const data = (await res.json()) as {
    status: string;
    comment: { file: string; side: string; startLine: number; endLine: number; status: string; body: string; author?: string; manualEdit?: boolean };
  };
  assert.equal(data.status, 'applied');
  assert.equal(
    fs.readFileSync(target, 'utf8'),
    'line1\nline2 hand-fixed\nline2b added\nline3\n'
  );
  // 記録コメント: 修正後の範囲にアンカーされ、user 作として open（wait-comments で配達可能）。
  assert.equal(data.comment.status, 'open');
  assert.equal(data.comment.side, 'new');
  assert.equal(data.comment.startLine, 2);
  assert.equal(data.comment.endLine, 3);
  assert.ok(data.comment.body.includes('手動修正'));
  assert.ok(data.comment.body.includes('返信は不要'));
  assert.ok(data.comment.body.includes('line2 hand-fixed'));
  assert.notEqual(data.comment.author, 'agent');
  // 通知専用の属性: UI 非表示・集計除外の対象マーカー。
  assert.equal(data.comment.manualEdit, true);
  // 再生成: review.html が書かれ、state.json に generatedAt が入る。
  const paths = reviewPaths(tmp);
  assert.ok(fs.existsSync(paths.html));
  const status = (await (await fetch(`${baseUrl}/api/status`)).json()) as {
    generatedAt: string | null;
    total: number;
    unresolved: number;
  };
  assert.ok(status.generatedAt);
  // 記録コメントは open だが、total / unresolved のどちらにも数えられない。
  assert.equal(status.total, statusBefore.total);
  assert.equal(status.unresolved, statusBefore.unresolved);
});

test('POST /api/edit は内容不一致（stale）なら 409 でファイルを変更しない', async () => {
  const target = path.join(tmp, 'edit-target.txt');
  const before = fs.readFileSync(target, 'utf8');
  const res = await postEdit({
    file: 'edit-target.txt',
    startLine: 1,
    endLine: 1,
    expectedText: 'そんな行はない',
    newText: 'x',
  });
  assert.equal(res.status, 409);
  const err = (await res.json()) as { error: string };
  assert.ok(err.error.includes('stale'));
  assert.equal(fs.readFileSync(target, 'utf8'), before);
});

test('POST /api/edit は範囲がファイル末尾を超えるときも 409（stale）になる', async () => {
  const res = await postEdit({
    file: 'edit-target.txt',
    startLine: 100,
    endLine: 200,
    expectedText: 'x',
    newText: 'y',
  });
  assert.equal(res.status, 409);
});

test('POST /api/edit はプロジェクト外・.agent-review 配下・symlink を拒否する', async () => {
  const outside = await postEdit({ file: '../outside.txt', expectedText: 'a', newText: 'b' });
  assert.equal(outside.status, 400);

  const reviewDir = await postEdit({
    file: '.agent-review/review.html',
    expectedText: 'a',
    newText: 'b',
  });
  assert.equal(reviewDir.status, 400);

  fs.symlinkSync(path.join(tmp, 'edit-target.txt'), path.join(tmp, 'edit-link.txt'));
  const link = await postEdit({ file: 'edit-link.txt', expectedText: 'line1', newText: 'x' });
  assert.equal(link.status, 400);
});

test('readOnlyMode 中の POST /api/edit は 403 でファイルを変更しない', async () => {
  const target = path.join(tmp, 'edit-target.txt');
  const before = fs.readFileSync(target, 'utf8');
  const set = await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ readOnlyMode: true }),
  });
  assert.equal(set.status, 200);
  try {
    const res = await postEdit({
      file: 'edit-target.txt',
      startLine: 1,
      endLine: 1,
      expectedText: 'line1',
      newText: 'x',
    });
    assert.equal(res.status, 403);
    assert.equal(fs.readFileSync(target, 'utf8'), before);
  } finally {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ readOnlyMode: false }),
    });
  }
});

test('POST /api/edit で空文字を保存すると行が削除される', async () => {
  const target = path.join(tmp, 'edit-target.txt');
  // 現在の内容: line1 / line2 hand-fixed / line2b added / line3
  const res = await postEdit({
    file: 'edit-target.txt',
    startLine: 3,
    endLine: 3,
    expectedText: 'line2b added',
    newText: '',
  });
  assert.equal(res.status, 200);
  assert.equal(fs.readFileSync(target, 'utf8'), 'line1\nline2 hand-fixed\nline3\n');
  const data = (await res.json()) as { comment: { body: string } };
  assert.ok(data.comment.body.includes('削除'));
});

/* ---------- 手動修正（HTMLドキュメント: POST /api/documents/:id/edit） ---------- */

function postDocEdit(id: string, payload: Record<string, unknown>): Promise<Response> {
  return fetch(`${baseUrl}/api/documents/${encodeURIComponent(id)}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

async function docRevision(id: string): Promise<number> {
  const res = await fetch(`${baseUrl}/api/documents/${encodeURIComponent(id)}`);
  return ((await res.json()) as { document: { revision: number } }).document.revision;
}

test('POST /api/documents/:id/edit は本文を差し替え revision を上げ manualEdit コメントを記録する', async () => {
  const revision = await docRevision(documentId);
  const statusBefore = (await (await fetch(`${baseUrl}/api/status`)).json()) as {
    total: number;
    unresolved: number;
  };

  const newBody =
    '<html><head><title>Server Test Doc</title></head><body><h1>Heading edited</h1></body></html>';
  const res = await postDocEdit(documentId, {
    html: newBody,
    expectedRevision: revision,
    htmlTarget: { kind: 'element', selector: 'h1', tag: 'h1', label: 'h1 「Heading」' },
    newHtml: '<h1>Heading edited</h1>',
  });
  assert.equal(res.status, 200);
  const data = (await res.json()) as {
    status: string;
    revision: number;
    comment: { documentId?: string | null; manualEdit?: boolean; status: string; body: string };
  };
  assert.equal(data.status, 'applied');
  assert.equal(data.revision, revision + 1);
  // 保存済み本文が差し替わり、配信もその内容になる。
  const served = await (await fetch(`${baseUrl}/doc/${documentId}/content`)).text();
  assert.ok(served.includes('<h1>Heading edited</h1>'));
  // 記録コメント: 文書に紐づく manualEdit 通知（open で wait-comments 配達対象）。
  assert.equal(data.comment.documentId, documentId);
  assert.equal(data.comment.manualEdit, true);
  assert.equal(data.comment.status, 'open');
  assert.ok(data.comment.body.includes('手動修正'));
  assert.ok(data.comment.body.includes('上書き'));
  assert.ok(data.comment.body.includes('返信は不要'));
  // 集計には数えられない。
  const statusAfter = (await (await fetch(`${baseUrl}/api/status`)).json()) as {
    total: number;
    unresolved: number;
  };
  assert.equal(statusAfter.total, statusBefore.total);
  assert.equal(statusAfter.unresolved, statusBefore.unresolved);
});

test('POST /api/documents/:id/edit は revision 不一致なら 409 で本文を変更しない', async () => {
  const revision = await docRevision(documentId);
  const before = await (await fetch(`${baseUrl}/doc/${documentId}/content`)).text();
  const res = await postDocEdit(documentId, {
    html: '<html><body><p>should not land</p></body></html>',
    expectedRevision: revision - 1,
  });
  assert.equal(res.status, 409);
  const err = (await res.json()) as { error: string };
  assert.ok(err.error.includes('stale'));
  assert.equal(await (await fetch(`${baseUrl}/doc/${documentId}/content`)).text(), before);
  assert.equal(await docRevision(documentId), revision);
});

test('POST /api/documents/:id/edit は未知の id なら 404、readOnlyMode 中なら 403 になる', async () => {
  const unknown = await postDocEdit('no-such-doc', { html: '<p>x</p>', expectedRevision: 1 });
  assert.equal(unknown.status, 404);

  const set = await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ readOnlyMode: true }),
  });
  assert.equal(set.status, 200);
  try {
    const revision = await docRevision(documentId);
    const res = await postDocEdit(documentId, { html: '<p>x</p>', expectedRevision: revision });
    assert.equal(res.status, 403);
  } finally {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ readOnlyMode: false }),
    });
  }
});

/* ---------- 未 push (GET /api/unpushed) ---------- */

test('GET /api/unpushed はリモートの無いリポジトリでは unpushed: null を返す', async () => {
  const res = await fetch(`${baseUrl}/api/unpushed`);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { unpushed: null });
});

/* ---------- リポジトリファイルビューア (GET /api/repo-files, /api/file, /file/:path) ---------- */

test('GET /api/repo-files は追跡ファイルと未追跡ファイルを返し、ignore 対象と .agent-review は含めない', async () => {
  // 未追跡（.gitignore 対象外）は差分と同じ境界でツリーにも出る。
  fs.writeFileSync(path.join(tmp, '.gitignore'), '*.env\n');
  fs.writeFileSync(path.join(tmp, 'untracked-new.ts'), 'export const fresh = 1;\n');
  fs.writeFileSync(path.join(tmp, 'untracked-secret.env'), 'TOKEN=xyz\n');
  const res = await fetch(`${baseUrl}/api/repo-files`);
  assert.equal(res.status, 200);
  const data = (await res.json()) as { files: string[] };
  assert.ok(data.files.includes('README.md')); // tracked
  assert.ok(data.files.includes('untracked-new.ts')); // untracked
  assert.equal(data.files.includes('untracked-secret.env'), false); // ignored
  // .agent-review/ は self-ignore（generate/publishHtml が書く .gitignore）で除外。
  assert.equal(
    data.files.some((f) => f.startsWith('.agent-review/')),
    false
  );
});

test('GET /api/file は追跡ファイルの行とハイライトを返す', async () => {
  // snap.ts は既存テストがコミット済み（TypeScript なのでハイライトも付く）。
  const res = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent('snap.ts')}`);
  assert.equal(res.status, 200);
  const data = (await res.json()) as {
    file: { path: string; lines: string[]; html: string[] | null };
  };
  assert.equal(data.file.path, 'snap.ts');
  assert.equal(data.file.lines[0], 'export const answer: number = 42;');
  assert.ok(Array.isArray(data.file.html));
  assert.match(data.file.html![0], /color:#[0-9a-fA-F]{6}/);
});

test('GET /api/file は未追跡（ignore 対象外）ファイルも読める', async () => {
  // ツリーに出るファイルは中身も閲覧できる（前テストで作成済み）。
  const res = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent('untracked-new.ts')}`);
  assert.equal(res.status, 200);
  const data = (await res.json()) as { file: { path: string; lines: string[] } };
  assert.equal(data.file.path, 'untracked-new.ts');
  assert.equal(data.file.lines[0], 'export const fresh = 1;');
});

test('GET /api/file は ignore 対象ファイル・プロジェクト外パスを 404 で拒否する', async () => {
  // .gitignore 対象（.env のような秘密情報を配信しないことの検証。前テストで作成済み）。
  const ignored = await fetch(
    `${baseUrl}/api/file?path=${encodeURIComponent('untracked-secret.env')}`
  );
  assert.equal(ignored.status, 404);

  const outside = await fetch(`${baseUrl}/api/file?path=${encodeURIComponent('../outside.txt')}`);
  assert.equal(outside.status, 404);

  const reviewDir = await fetch(
    `${baseUrl}/api/file?path=${encodeURIComponent('.agent-review/review.html')}`
  );
  assert.equal(reviewDir.status, 404);
});

/* ---------- 定義へジャンプ (GET /api/definition) ---------- */

test('GET /api/definition は識別子でない name と未対応の lang を 400 で拒否する', async () => {
  for (const bad of ['', '1abc', 'a.b', 'a|b', 'x'.repeat(101)]) {
    const res = await fetch(`${baseUrl}/api/definition?name=${encodeURIComponent(bad)}&lang=rust`);
    assert.equal(res.status, 400, bad);
  }
  for (const lang of ['', 'go', 'toString']) {
    const res = await fetch(`${baseUrl}/api/definition?name=Widget&lang=${lang}`);
    assert.equal(res.status, 400, lang);
  }
});

test('GET /api/definition は Rust の定義行を返す', async () => {
  fs.writeFileSync(path.join(tmp, 'def_sample.rs'), 'fn helper() {}\npub struct Widget;\n');
  try {
    const res = await fetch(`${baseUrl}/api/definition?name=Widget&lang=rust`);
    assert.equal(res.status, 200);
    const data = (await res.json()) as { results: { path: string; line: number; text: string; score: number }[] };
    assert.deepEqual(data.results, [{ path: 'def_sample.rs', line: 2, text: 'pub struct Widget;', score: 0 }]);
  } finally {
    fs.rmSync(path.join(tmp, 'def_sample.rs'));
  }
});

/* ---------- 文字列のファイルパスへジャンプ (GET /api/file-path) ---------- */

test('GET /api/file-path はリポジトリの外を指しうる path を 400 で拒否する', async () => {
  for (const bad of ['', '/etc/passwd', '../outside/x.sql', 'a/../../x.sql', 'a/b\0.sql', 'a\\b.sql', 'x'.repeat(1001)]) {
    const res = await fetch(`${baseUrl}/api/file-path?path=${encodeURIComponent(bad)}`);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
});

test('GET /api/file-path は完全一致か末尾一致のファイルを定義へジャンプと同じ形で返す', async () => {
  const dir = path.join(tmp, 'fp_apps', 'core', 'sqls');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'report.sql'), 'select 1;\n');
  try {
    const get = async (q: string) => {
      const res = await fetch(`${baseUrl}/api/file-path?path=${encodeURIComponent(q)}`);
      assert.equal(res.status, 200, q);
      return res.json();
    };
    const hit = { results: [{ path: 'fp_apps/core/sqls/report.sql', line: 1, text: '' }], truncated: false };
    assert.deepEqual(await get('core/sqls/report.sql'), hit);
    assert.deepEqual(await get('./fp_apps/core/sqls/report.sql'), hit);
    assert.deepEqual(await get('ore/sqls/report.sql'), { results: [], truncated: false });
  } finally {
    fs.rmSync(path.join(tmp, 'fp_apps'), { recursive: true, force: true });
  }
});

test('GET /api/definition は from の use 文に一致する候補に高い score を付ける', async () => {
  const files = {
    'defscore/alpha-ctx/src/model.rs': 'pub struct Gadget;\n',
    'defscore/beta-ctx/src/model.rs': 'pub struct Gadget;\n',
    'defscore/app/src/main.rs': 'use beta_ctx::model::Gadget;\nfn main() { let _g: Gadget; }\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), body);
  }
  try {
    const res = await fetch(
      `${baseUrl}/api/definition?name=Gadget&lang=rust&from=${encodeURIComponent('defscore/app/src/main.rs')}`
    );
    assert.equal(res.status, 200);
    const data = (await res.json()) as { results: { path: string; score: number }[] };
    const score = (p: string) => data.results.find((r) => r.path === p)?.score;
    // beta / ctx / src / model の 4 単語が一致する。alpha-ctx は ctx / src / model の 3 単語。
    assert.equal(score('defscore/beta-ctx/src/model.rs'), 4);
    assert.ok(score('defscore/alpha-ctx/src/model.rs')! < 4);

    // from が無ければ score はすべて 0（並びは画面側の既定どおり）。
    const plain = (await (await fetch(`${baseUrl}/api/definition?name=Gadget&lang=rust`)).json()) as {
      results: { score: number }[];
    };
    assert.ok(plain.results.every((r) => r.score === 0));
  } finally {
    fs.rmSync(path.join(tmp, 'defscore'), { recursive: true, force: true });
  }
});

/* ---------- 参照をたどる (GET /api/references) ---------- */

interface ReferencesResponse {
  results: { path: string; line: number; text: string }[];
  truncated: boolean;
}

test('GET /api/references は /api/definition と同じく識別子でない name と未対応の lang を 400 で拒否する', async () => {
  for (const bad of ['', '1abc', 'a.b', 'a|b', '-e', 'x'.repeat(101)]) {
    const res = await fetch(`${baseUrl}/api/references?name=${encodeURIComponent(bad)}&lang=rust`);
    assert.equal(res.status, 400, bad);
  }
  for (const lang of ['', 'go', 'toString']) {
    const res = await fetch(`${baseUrl}/api/references?name=Widget&lang=${lang}`);
    assert.equal(res.status, 400, lang);
  }
});

test('GET /api/references は名前を使っている行を返し、定義の行は除く', async () => {
  fs.writeFileSync(
    path.join(tmp, 'ref_sample.ts'),
    [
      'export function zorblax() {}',
      'zorblax();',
      'const many = zorblaxes;',
      '// zorblax を呼ぶ',
      '',
    ].join('\n')
  );
  // 他の言語のファイルは同じ名前があっても探さない。
  fs.writeFileSync(path.join(tmp, 'ref_sample.py'), 'zorblax()\n');
  try {
    const res = await fetch(`${baseUrl}/api/references?name=zorblax&lang=typescript`);
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()) as ReferencesResponse, {
      results: [
        { path: 'ref_sample.ts', line: 2, text: 'zorblax();' },
        { path: 'ref_sample.ts', line: 4, text: '// zorblax を呼ぶ' },
      ],
      truncated: false,
    });

    // リポジトリの外を指す from は読まずに無視する（並べ替えの手がかりなし）。
    const outside = await fetch(
      `${baseUrl}/api/references?name=zorblax&lang=typescript&from=${encodeURIComponent('../outside.ts')}`
    );
    assert.equal(outside.status, 200);
    assert.equal(((await outside.json()) as ReferencesResponse).results.length, 2);
  } finally {
    fs.rmSync(path.join(tmp, 'ref_sample.ts'));
    fs.rmSync(path.join(tmp, 'ref_sample.py'));
  }
});

test('GET /api/references は上限を超えたら打ち切って truncated を返す（定義の行は数えない）', async () => {
  const file = path.join(tmp, 'ref_many.rs');
  const calls = (n: number) => Array.from({ length: n }, () => '    quuxed();');
  try {
    // 定義 1 行 + 参照 500 行: 定義の行を除けばちょうど上限なので打ち切らない。
    fs.writeFileSync(file, ['pub fn quuxed() {}', ...calls(500), ''].join('\n'));
    let data = (await (await fetch(`${baseUrl}/api/references?name=quuxed&lang=rust`)).json()) as ReferencesResponse;
    assert.equal(data.results.length, 500);
    assert.equal(data.truncated, false);
    assert.equal(data.results[0].line, 2);

    // 参照が 501 行なら 500 行で打ち切る。
    fs.writeFileSync(file, ['pub fn quuxed() {}', ...calls(501), ''].join('\n'));
    data = (await (await fetch(`${baseUrl}/api/references?name=quuxed&lang=rust`)).json()) as ReferencesResponse;
    assert.equal(data.results.length, 500);
    assert.equal(data.truncated, true);
  } finally {
    fs.rmSync(file, { force: true });
  }
});

test('GET /api/references はクリックしたファイルの行 → 出どころを use しているファイルの行の順に並べる', async () => {
  const files = {
    // 同名の定義が 2 つ。main.rs は beta-ctx のほうを use している。
    'refrank/alpha-ctx/src/model.rs': 'pub struct Gizmo;\nimpl Gizmo {}\n',
    'refrank/beta-ctx/src/model.rs': 'pub struct Gizmo;\n',
    'refrank/app/src/main.rs': 'use beta_ctx::model::Gizmo;\nfn main() { let _g: Gizmo; }\n',
    // use の無いファイル（パスの順では先頭）。
    'refrank/a0/src/plain.rs': 'fn g() { let _ = "Gizmo"; }\n',
    // alpha-ctx を use しているファイル（beta-ctx とは ctx / src / model の 3 単語が一致）。
    'refrank/mid/src/alpha_user.rs': 'use alpha_ctx::model::Gizmo;\nfn h(_: Gizmo) {}\n',
    // beta-ctx を use しているファイル（4 単語が一致。パスの順では最後）。
    'refrank/zed/src/user.rs': 'use beta_ctx::model::Gizmo;\nfn f(_: Gizmo) {}\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    fs.writeFileSync(path.join(tmp, rel), body);
  }
  try {
    const order = async (from: string) => {
      const res = await fetch(
        `${baseUrl}/api/references?name=Gizmo&lang=rust&from=${encodeURIComponent(from)}`
      );
      assert.equal(res.status, 200);
      return ((await res.json()) as ReferencesResponse).results.map((r) => `${r.path}:${r.line}`);
    };
    assert.deepEqual(await order('refrank/app/src/main.rs'), [
      'refrank/app/src/main.rs:1',
      'refrank/app/src/main.rs:2',
      'refrank/zed/src/user.rs:1',
      'refrank/zed/src/user.rs:2',
      'refrank/mid/src/alpha_user.rs:1',
      'refrank/mid/src/alpha_user.rs:2',
      'refrank/a0/src/plain.rs:1',
      'refrank/alpha-ctx/src/model.rs:2',
    ]);

    // from が無ければ git grep の順（パス・行）のまま。
    const plain = (await (await fetch(`${baseUrl}/api/references?name=Gizmo&lang=rust`)).json()) as ReferencesResponse;
    assert.deepEqual(plain.results.map((r) => `${r.path}:${r.line}`), [
      'refrank/a0/src/plain.rs:1',
      'refrank/alpha-ctx/src/model.rs:2',
      'refrank/app/src/main.rs:1',
      'refrank/app/src/main.rs:2',
      'refrank/mid/src/alpha_user.rs:1',
      'refrank/mid/src/alpha_user.rs:2',
      'refrank/zed/src/user.rs:1',
      'refrank/zed/src/user.rs:2',
    ]);
  } finally {
    fs.rmSync(path.join(tmp, 'refrank'), { recursive: true, force: true });
  }
});

/* ---------- ファイル内検索 (GET /api/grep) ---------- */

interface GrepResponse {
  results: { path: string; line: number; text: string }[];
  truncated: boolean;
}

test('GET /api/grep はマッチした行をパス・行番号付きで返す', async () => {
  // snap.ts は既存テストがコミット済み: `export const answer: number = 42;`。
  const res = await fetch(`${baseUrl}/api/grep?q=${encodeURIComponent('answer: number')}`);
  assert.equal(res.status, 200);
  const data = (await res.json()) as GrepResponse;
  assert.equal(data.truncated, false);
  const hit = data.results.find((r) => r.path === 'snap.ts');
  assert.ok(hit, 'snap.ts のマッチが返る');
  assert.equal(hit!.line, 1);
  assert.equal(hit!.text, 'export const answer: number = 42;');
});

test('GET /api/grep はマッチしない語で空の results を返す', async () => {
  const res = await fetch(`${baseUrl}/api/grep?q=${encodeURIComponent('絶対に存在しない検索語XYZQ')}`);
  assert.equal(res.status, 200);
  const data = (await res.json()) as GrepResponse;
  assert.deepEqual(data.results, []);
  assert.equal(data.truncated, false);
});

test('GET /api/grep は q なし・長すぎる q を 400 で拒否する', async () => {
  const empty = await fetch(`${baseUrl}/api/grep`);
  assert.equal(empty.status, 400);

  const tooLong = await fetch(`${baseUrl}/api/grep?q=${'a'.repeat(201)}`);
  assert.equal(tooLong.status, 400);
});

test('GET /api/grep は regex=1 で正規表現として検索し、既定はリテラル検索になる', async () => {
  const regex = await fetch(`${baseUrl}/api/grep?q=${encodeURIComponent('answer.*= *42')}&regex=1`);
  assert.equal(regex.status, 200);
  const matched = (await regex.json()) as GrepResponse;
  assert.ok(matched.results.some((r) => r.path === 'snap.ts'));

  // 同じ式をリテラル扱いすればどこにもマッチしない（正規表現が既定でない証拠）。
  const literal = await fetch(`${baseUrl}/api/grep?q=${encodeURIComponent('answer.*= *42')}`);
  assert.equal(literal.status, 200);
  assert.deepEqual(((await literal.json()) as GrepResponse).results, []);
});

test('GET /api/grep は regex=1 で ERE メタ文字（交替・繰り返し）を解釈する', async () => {
  fs.writeFileSync(path.join(tmp, 'ere.txt'), 'call ab here\ncall ac here\nxxx tail\n');
  git(['add', 'ere.txt'], tmp);
  git(['commit', '-m', 'add ere.txt'], tmp);

  // BRE では ( ) | がリテラルなのでヒットしない式。ERE として解釈される検証。
  const alt = await fetch(`${baseUrl}/api/grep?q=${encodeURIComponent('a(b|c)')}&regex=1`);
  assert.equal(alt.status, 200);
  const altHits = ((await alt.json()) as GrepResponse).results.filter(
    (r) => r.path === 'ere.txt'
  );
  assert.deepEqual(
    altHits.map((r) => r.line),
    [1, 2]
  );

  // + も同様に BRE ではリテラル。
  const plus = await fetch(`${baseUrl}/api/grep?q=${encodeURIComponent('x+ tail')}&regex=1`);
  assert.equal(plus.status, 200);
  const plusHits = ((await plus.json()) as GrepResponse).results.filter(
    (r) => r.path === 'ere.txt'
  );
  assert.deepEqual(
    plusHits.map((r) => r.line),
    [3]
  );

  // 同じ式をリテラル扱いすればマッチしない（ERE 解釈が regex=1 限定である証拠）。
  const literal = await fetch(`${baseUrl}/api/grep?q=${encodeURIComponent('a(b|c)')}`);
  assert.equal(literal.status, 200);
  assert.deepEqual(((await literal.json()) as GrepResponse).results, []);
});

test('GET /api/grep は不正な正規表現を 400 で返す', async () => {
  // ERE では括弧が閉じていない式がエラー（BRE の `a\(` は ERE ではリテラル）。
  const res = await fetch(`${baseUrl}/api/grep?q=${encodeURIComponent('a(')}&regex=1`);
  assert.equal(res.status, 400);
  const data = (await res.json()) as { error: string };
  assert.match(data.error, /検索できませんでした/);
});

test('GET /file/<path> は読み取り専用ページを返し、未追跡は 404 になる', async () => {
  const res = await fetch(`${baseUrl}/file/${encodeURIComponent('README.md')}`);
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes('window.__FILE__'));
  assert.ok(body.includes('README.md'));

  const missing = await fetch(`${baseUrl}/file/${encodeURIComponent('untracked-secret.env')}`);
  assert.equal(missing.status, 404);
});

/* ---------- 未解決の集計 (GET /api/status) ---------- */

interface StatusResponse {
  unresolved: number;
  counts: Record<string, number>;
}

test('unresolved は wontfix / dismissed を未解決に数えない', async () => {
  const post = async (payload: Record<string, unknown>): Promise<{ id: string }> => {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 201);
    return ((await res.json()) as { comment: { id: string } }).comment;
  };
  const getStatus = async (): Promise<StatusResponse> =>
    (await (await fetch(`${baseUrl}/api/status`)).json()) as StatusResponse;
  const setStatus = async (id: string, status: string): Promise<void> => {
    const res = await fetch(`${baseUrl}/api/comments/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    assert.equal(res.status, 200);
  };

  const target = await post({ body: '未解決集計の検証' });

  // 投稿直後は open = エージェント側の作業待ちなので unresolved に入る。
  const open = await getStatus();

  // resolved にすると作業待ちが消えて unresolved が1件減る。これを基準にする。
  await setStatus(target.id, 'resolved');
  const resolved = await getStatus();
  assert.equal(resolved.unresolved, open.unresolved - 1);

  // wontfix（対応しない判断）は解決済みではない（画面では「要確認」に残る）が、
  // 待っているのはユーザーの確認でエージェントの作業ではないので unresolved は
  // resolved と同じまま増えない。
  await setStatus(target.id, 'wontfix');
  const wontfix = await getStatus();
  assert.equal(wontfix.counts.wontfix, resolved.counts.wontfix + 1);
  assert.equal(wontfix.counts.resolved, resolved.counts.resolved - 1);
  assert.equal(wontfix.unresolved, resolved.unresolved);

  // dismissed（レビュー終了時の AI 指摘見送り）も同じ扱い。
  await setStatus(target.id, 'dismissed');
  const dismissed = await getStatus();
  assert.equal(dismissed.counts.dismissed, resolved.counts.dismissed + 1);
  assert.equal(dismissed.unresolved, resolved.unresolved);

  // 集計式そのもの: unresolved = open + seen。
  assert.equal(dismissed.unresolved, dismissed.counts.open + dismissed.counts.seen);
});

test('editorUriTemplate は status/settings に載るが PUT /api/settings では変更されない', async () => {
  const getSettings = async (): Promise<Record<string, unknown>> =>
    ((await (await fetch(`${baseUrl}/api/settings`)).json()) as {
      settings: Record<string, unknown>;
    }).settings;

  // HOME は空の一時ディレクトリなので .env は無く、組み込みデフォルトが出る。
  const status = (await (await fetch(`${baseUrl}/api/status`)).json()) as {
    projectDir: string;
    settings: Record<string, unknown>;
  };
  assert.equal(status.settings.editorUriTemplate, 'vscode://file{path}');
  assert.equal(typeof status.projectDir, 'string');
  assert.equal((await getSettings()).editorUriTemplate, 'vscode://file{path}');

  // 環境ファイル専用のマシンごとの設定なので、ブラウザからは書き換えられない
  // （href に入る値なので許可キーに入れていない）。
  const res = await fetch(`${baseUrl}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ editorUriTemplate: 'javascript:alert(1)' }),
  });
  assert.equal(res.status, 200);
  const after = ((await res.json()) as { settings: Record<string, unknown> }).settings;
  assert.equal(after.editorUriTemplate, 'vscode://file{path}');
  assert.equal((await getSettings()).editorUriTemplate, 'vscode://file{path}');
});

test('prPendingCommentEnabled は既定 false で、PUT /api/settings で切り替えられる', async () => {
  const getSettings = async (): Promise<Record<string, unknown>> =>
    ((await (await fetch(`${baseUrl}/api/settings`)).json()) as {
      settings: Record<string, unknown>;
    }).settings;
  const put = async (payload: Record<string, unknown>): Promise<Record<string, unknown>> => {
    const res = await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 200);
    return ((await res.json()) as { settings: Record<string, unknown> }).settings;
  };

  assert.equal((await getSettings()).prPendingCommentEnabled, false);
  try {
    // peer スキルは読み取り専用モードと同時に設定する。
    const on = await put({ readOnlyMode: true, prPendingCommentEnabled: true });
    assert.equal(on.prPendingCommentEnabled, true);
    assert.equal(on.readOnlyMode, true);
    const status = (await (await fetch(`${baseUrl}/api/status`)).json()) as {
      settings: Record<string, unknown>;
    };
    assert.equal(status.settings.prPendingCommentEnabled, true);

    // bool 以外は無視される（allow-list の型チェック）。
    assert.equal((await put({ prPendingCommentEnabled: 'false' })).prPendingCommentEnabled, true);
    assert.equal((await put({ prPendingCommentEnabled: false })).prPendingCommentEnabled, false);
  } finally {
    await put({ readOnlyMode: false, prPendingCommentEnabled: false });
  }
});

test('serve --pr-pending-comment は起動時に prPendingCommentEnabled を ON にする', async () => {
  const getEnabled = async (): Promise<unknown> =>
    ((await (await fetch(`${baseUrl}/api/settings`)).json()) as {
      settings: Record<string, unknown>;
    }).settings.prPendingCommentEnabled;

  // フラグ無しの起動は保存済みの値を変えない。
  applyServeSettings(reviewPaths(tmp), {});
  assert.equal(await getEnabled(), false);
  try {
    applyServeSettings(reviewPaths(tmp), { prPendingComment: true });
    assert.equal(await getEnabled(), true);
  } finally {
    await fetch(`${baseUrl}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prPendingCommentEnabled: false }),
    });
  }
});

/* ---------- コメント添付画像 (POST/GET /api/images, comments.images) ---------- */

// 1x1 の透明 PNG。マジックバイト検証・保存・配信の一連を賄う最小の実画像。
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64'
);

async function uploadImage(body: Buffer): Promise<Response> {
  return fetch(`${baseUrl}/api/images`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body,
  });
}

test('POST /api/images は PNG を保存して id を返し、GET で配信できる', async () => {
  const res = await uploadImage(TINY_PNG);
  assert.equal(res.status, 201);
  const { id } = (await res.json()) as { id: string };
  // Content-Type ヘッダではなくマジックバイトで判定される（octet-stream で送っても png）。
  assert.match(id, /^img_[a-z0-9]+\.png$/);
  assert.ok(fs.existsSync(path.join(reviewPaths(tmp).imagesDir, id)));

  const get = await fetch(`${baseUrl}/api/images/${id}`);
  assert.equal(get.status, 200);
  assert.equal(get.headers.get('content-type'), 'image/png');
  assert.equal(get.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await get.arrayBuffer()), TINY_PNG);
});

test('POST /api/images は画像でないデータを 400 で拒否する', async () => {
  const res = await uploadImage(Buffer.from('<html>not an image</html>'));
  assert.equal(res.status, 400);
});

test('GET /api/images は id 形状に合わないパスを 404 にする', async () => {
  for (const bad of ['..%2Fcomments.json', 'img_abc.txt', 'notimg.png']) {
    const res = await fetch(`${baseUrl}/api/images/${bad}`);
    assert.equal(res.status, 404, bad);
  }
});

test('POST /api/comments は images を各コメント形（diff・全体・返信）に保存する', async () => {
  const up = (await (await uploadImage(TINY_PNG)).json()) as { id: string };

  // diff コメント
  const diffRes = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      file: 'a.ts',
      side: 'new',
      startLine: 1,
      endLine: 1,
      startDiffLine: 1,
      endDiffLine: 1,
      body: 'with image',
      images: [up.id],
    }),
  });
  assert.equal(diffRes.status, 201);
  const diffComment = ((await diffRes.json()) as { comment: { id: string; images?: string[] } })
    .comment;
  assert.deepEqual(diffComment.images, [up.id]);

  // 返信
  const replyRes = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parentId: diffComment.id, body: 'reply image', images: [up.id] }),
  });
  assert.equal(replyRes.status, 201);
  assert.deepEqual(
    ((await replyRes.json()) as { comment: { images?: string[] } }).comment.images,
    [up.id]
  );

  // 全体コメント（images 省略時はフィールドごと省かれる）
  const overallRes = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: 'no image' }),
  });
  assert.equal(overallRes.status, 201);
  assert.ok(
    !('images' in ((await overallRes.json()) as { comment: Record<string, unknown> }).comment)
  );
});

test('POST /api/comments は ```lang フェンスをトークン化して fences に保存する', async () => {
  const res = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: '直して\n```ts\nconst x = 1\n```' }),
  });
  assert.equal(res.status, 201);
  const comment = ((await res.json()) as {
    comment: { fences?: Array<null | { lines: Array<Array<{ t: string; s?: string }>> }> };
  }).comment;
  assert.ok(comment.fences);
  assert.equal(comment.fences.length, 1);
  const fence = comment.fences[0];
  assert.ok(fence);
  // トークンのテキストを連結するとフェンス本文が復元できる（クライアント側
  // fenceHtml の検証と同じ不変条件）。
  assert.deepEqual(
    fence.lines.map((line) => line.map((tok) => tok.t).join('')),
    ['const x = 1']
  );

  // 言語なしフェンスだけの本文にはフィールドごと保存されない。
  const plainRes = await fetch(`${baseUrl}/api/comments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ body: '```\nplain\n```' }),
  });
  assert.equal(plainRes.status, 201);
  assert.ok(
    !('fences' in ((await plainRes.json()) as { comment: Record<string, unknown> }).comment)
  );
});

test('POST /api/comments は不正な画像 id・未アップロード id を 400 にする', async () => {
  for (const images of [['../etc/passwd'], ['img_notuploaded.png'], 'img_x.png']) {
    const res = await fetch(`${baseUrl}/api/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'bad images', images }),
    });
    assert.equal(res.status, 400, JSON.stringify(images));
  }
});

test('GET /api/status returns the PR/MR registered for the branch', async () => {
  const paths = reviewPaths(tmp);
  const pr = {
    url: 'https://github.com/o/r/pull/3',
    provider: 'github' as const,
    number: 3,
    setAt: '2026-10-14T00:00:00.000Z',
  };
  savePr(paths.pr, pr);
  try {
    const status = (await (await fetch(`${baseUrl}/api/status`)).json()) as { pr: unknown };
    assert.deepEqual(status.pr, pr);
  } finally {
    clearPr(paths.pr);
  }
  const cleared = (await (await fetch(`${baseUrl}/api/status`)).json()) as { pr: unknown };
  assert.equal(cleared.pr, null);
});

test('GET /api/settings は書き込み先の envFile を返す', async () => {
  const res = await fetch(`${baseUrl}/api/settings`);
  assert.equal(res.status, 200);
  const data = (await res.json()) as { envFile: string };
  assert.equal(data.envFile, path.join(process.env.HOME!, '.agent-review', '.env'));
});

test('PUT /api/settings/env は指示テキストと ON/OFF だけを .env に書き、他の行は残す', async () => {
  const envFile = path.join(process.env.HOME!, '.agent-review', '.env');
  fs.mkdirSync(path.dirname(envFile), { recursive: true });
  fs.writeFileSync(envFile, '# keep\nARK_SNAPSHOTS_ENABLED=false\nARK_DELIVERY_NOTE_TEXT="old"\n');
  try {
    const settingsBefore = fs.existsSync(reviewPaths(tmp).settings)
      ? fs.readFileSync(reviewPaths(tmp).settings, 'utf8')
      : null;
    const res = await fetch(`${baseUrl}/api/settings/env`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deliveryNoteEnabled: true,
        deliveryNoteText: '新しい指示\n2行目',
        snapshotsEnabled: true, // 対象外のキーは無視される
      }),
    });
    assert.equal(res.status, 200);
    const data = (await res.json()) as {
      status: string;
      envFile: string;
      keys: string[];
      defaults: { deliveryNoteEnabled: boolean; deliveryNoteText: string; snapshotsEnabled: boolean };
    };
    assert.equal(data.status, 'written');
    assert.equal(data.envFile, envFile);
    assert.deepEqual(data.keys, ['ARK_DELIVERY_NOTE_ENABLED', 'ARK_DELIVERY_NOTE_TEXT']);
    assert.equal(data.defaults.deliveryNoteEnabled, true);
    assert.equal(data.defaults.deliveryNoteText, '新しい指示\n2行目');
    assert.equal(data.defaults.snapshotsEnabled, false);
    assert.equal(
      fs.readFileSync(envFile, 'utf8'),
      '# keep\nARK_SNAPSHOTS_ENABLED=false\nARK_DELIVERY_NOTE_TEXT="新しい指示\\n2行目"\nARK_DELIVERY_NOTE_ENABLED=true\n'
    );
    // ブランチの settings.json には触れない
    const settingsAfter = fs.existsSync(reviewPaths(tmp).settings)
      ? fs.readFileSync(reviewPaths(tmp).settings, 'utf8')
      : null;
    assert.equal(settingsAfter, settingsBefore);
  } finally {
    fs.rmSync(envFile, { force: true });
  }
});

test('PUT /api/settings/env は対象キーが無い・表せない文字列なら 400 でファイルを変えない', async () => {
  const envFile = path.join(process.env.HOME!, '.agent-review', '.env');
  fs.mkdirSync(path.dirname(envFile), { recursive: true });
  fs.writeFileSync(envFile, 'ARK_DELIVERY_NOTE_TEXT="old"\n');
  try {
    for (const body of [{}, { deliveryNoteEnabled: 'true' }, { deliveryNoteText: 'C:\\new' }]) {
      const res = await fetch(`${baseUrl}/api/settings/env`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(res.status, 400);
    }
    assert.equal(fs.readFileSync(envFile, 'utf8'), 'ARK_DELIVERY_NOTE_TEXT="old"\n');
  } finally {
    fs.rmSync(envFile, { force: true });
  }
});
