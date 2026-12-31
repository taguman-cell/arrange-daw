// 手元で開くための小さなサーバー。実行：node tests/server.mjs → http://localhost:8080
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const TYPE = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.mp3': 'audio/mpeg', '.wav': 'audio/wav' };
export function serve(port = 0, override = {}, log = []) {
  const srv = http.createServer(async (q, r) => {
    let p = decodeURIComponent(new URL(q.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    log.push(p);
    try {
      const o = override[p];
      if (typeof o === 'number') { r.writeHead(o).end(); return; }
      const body = o ?? await readFile(join(ROOT, normalize(p)));
      r.writeHead(200, { 'content-type': TYPE[extname(p)] ?? 'application/octet-stream' }).end(body);
    } catch { r.writeHead(404).end(); }
  });
  return new Promise((ok) => srv.listen(port, () => ok({ srv, url: `http://localhost:${srv.address().port}/` })));
}
if (process.argv[1] === fileURLToPath(import.meta.url)) console.log('http://localhost:8080 を開いてください', await serve(8080) && '');
