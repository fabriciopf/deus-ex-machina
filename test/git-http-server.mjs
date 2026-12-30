// Serves one bare repository over HTTP with `git http-backend` and refuses a push sent in chunks with
// HTTP 400, as GitHub may do (card #213). Usage: node git-http-server.mjs <bare repo>; prints its URL.
import { spawn } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';

const repo = path.resolve(process.argv[2]);

const server = http.createServer((req, res) => {
  const { pathname, search } = new URL(req.url, 'http://localhost');
  if (req.headers['transfer-encoding'] === 'chunked' && pathname.endsWith('/git-receive-pack')) {
    req.resume();
    res.writeHead(400, { connection: 'close' }).end();
    return;
  }
  const cgi = spawn('git', ['http-backend'], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: path.dirname(repo),
      GIT_HTTP_EXPORT_ALL: '1',
      REMOTE_USER: 'test', // http-backend accepts a push only from a user
      REQUEST_METHOD: req.method,
      PATH_INFO: pathname,
      QUERY_STRING: search.slice(1),
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      ...(req.headers['content-length'] ? { CONTENT_LENGTH: req.headers['content-length'] } : {}),
      ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: req.headers['content-encoding'] } : {}),
      ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: req.headers['git-protocol'] } : {}),
    },
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  cgi.stdin.on('error', () => {});
  req.pipe(cgi.stdin);
  const chunks = [];
  cgi.stdout.on('data', (c) => chunks.push(c));
  cgi.on('close', () => {
    const out = Buffer.concat(chunks);
    const end = out.indexOf('\r\n\r\n');
    let status = 200;
    const headers = {};
    for (const line of out.subarray(0, end).toString().split('\r\n')) {
      const [name, ...value] = line.split(': ');
      if (name.toLowerCase() === 'status') status = Number.parseInt(value.join(': '), 10);
      else headers[name] = value.join(': ');
    }
    res.writeHead(status, headers).end(out.subarray(end + 4));
  });
});

server.listen(0, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}/${path.basename(repo)}`));
