#!/usr/bin/env node
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {BASE_HARNESS_FILES, getSection} from './core.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.dirname(__dirname);
const webRoot = path.join(__dirname, 'web');
const test262Root = path.join(__dirname, 'test262-es5-tests');
const suiteRoot = path.join(test262Root, 'test', 'suite');
const harnessRoot = path.join(test262Root, 'test', 'harness');
const baselinePath = path.join(__dirname, 'baseline.json');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

const ROOT_SCRIPT_ALLOWLIST = new Set([
  '/acorn.js',
  '/interpreter.js',
  '/acorn_interpreter.js',
  '/logo.png',
]);

function collectJsFiles(dir, baseDir, out) {
  const entries = fs.readdirSync(dir, {withFileTypes: true});
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectJsFiles(full, baseDir, out);
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(path.relative(baseDir, full).split(path.sep).join('/'));
    }
  }
}

function readGitHead(dir) {
  try {
    const headPath = path.join(dir, '.git', 'HEAD');
    const head = fs.readFileSync(headPath, 'utf8').trim();
    if (head.startsWith('ref: ')) {
      return fs.readFileSync(path.join(dir, '.git', head.slice(5).trim()), 'utf8').trim();
    }
    return head;
  } catch {
    return '';
  }
}

function isInsideDir(targetPath, baseDir) {
  const resolvedBase = path.resolve(baseDir) + path.sep;
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget.startsWith(resolvedBase);
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendFile(res, filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
    res.end('Not found');
    return;
  }
  const ext = path.extname(filePath);
  const contentType = MIME_TYPES[ext] || 'application/octet-stream';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(filePath).pipe(res);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function loadAllTestFiles() {
  if (!fs.existsSync(suiteRoot)) {
    return [];
  }
  const files = [];
  collectJsFiles(suiteRoot, suiteRoot, files);
  return files;
}

function main() {
  const {values} = parseArgs({
    options: {
      port: {type: 'string', default: process.env.PORT || '8000'},
      host: {type: 'string', default: '127.0.0.1'},
      help: {type: 'boolean', default: false},
    },
    strict: true,
  });

  if (values.help) {
    console.log(
      'Usage: node tests/serve.mjs [--port <n>] [--host <addr>]\n' +
      'Serves the Test262 ES5 web UI (default: http://127.0.0.1:8000).'
    );
    process.exit(0);
  }

  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error(`Invalid --port "${values.port}".`);
    process.exit(1);
  }

  const hasSuite = fs.existsSync(suiteRoot) && fs.existsSync(harnessRoot);
  if (!hasSuite) {
    console.error(
      `Test262 ES5 suite not found at ${test262Root}.\n` +
      'Run ./tests/fetch_test262.sh first.'
    );
    process.exit(1);
  }

  const allFiles = loadAllTestFiles();
  const commit = readGitHead(test262Root);
  const sectionCounts = new Map();
  for (const id of allFiles) {
    const sec = getSection(id);
    sectionCounts.set(sec, (sectionCounts.get(sec) || 0) + 1);
  }
  const sections = Array.from(sectionCounts.entries())
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .map(([name, count]) => ({name, count}));

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = decodeURIComponent(url.pathname);

      if (pathname === '/' || pathname === '/index.html') {
        sendFile(res, path.join(webRoot, 'index.html'));
        return;
      }

      if (pathname === '/core.mjs') {
        sendFile(res, path.join(__dirname, 'core.mjs'));
        return;
      }

      if (pathname === '/baseline.json') {
        if (fs.existsSync(baselinePath)) {
          sendFile(res, baselinePath);
        } else {
          sendJson(res, 404, {error: 'No baseline.json found'});
        }
        return;
      }

      if (ROOT_SCRIPT_ALLOWLIST.has(pathname)) {
        sendFile(res, path.join(repoRoot, pathname.slice(1)));
        return;
      }

      if (pathname.startsWith('/web/')) {
        const target = path.join(webRoot, pathname.slice('/web/'.length));
        if (!isInsideDir(target, webRoot)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        sendFile(res, target);
        return;
      }

      if (pathname.startsWith('/test262/')) {
        const rel = pathname.slice('/test262/'.length);
        const target = path.join(suiteRoot, rel);
        if (!isInsideDir(target, suiteRoot)) {
          res.writeHead(403);
          res.end('Forbidden');
          return;
        }
        sendFile(res, target);
        return;
      }

      if (pathname === '/api/info') {
        sendJson(res, 200, {
          commit,
          totalFiles: allFiles.length,
          hasBaseline: fs.existsSync(baselinePath),
          sections,
        });
        return;
      }

      if (pathname === '/api/harnesses') {
        const baseHarness = BASE_HARNESS_FILES.map((name) => ({
          name,
          source: fs.readFileSync(path.join(harnessRoot, name), 'utf8'),
        }));
        const extraHarnesses = {};
        for (const entry of fs.readdirSync(harnessRoot, {withFileTypes: true})) {
          if (entry.isFile() && entry.name.endsWith('.js')) {
            extraHarnesses[entry.name] = fs.readFileSync(
                path.join(harnessRoot, entry.name),
                'utf8'
            );
          }
        }
        sendJson(res, 200, {baseHarness, extraHarnesses});
        return;
      }

      if (pathname === '/api/tests') {
        const includeIntl = url.searchParams.get('includeIntl') === 'true';
        const filterParam = url.searchParams.get('filter') || '';
        const filters = filterParam
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
        const files = allFiles.filter((rel) => {
          if (!includeIntl && rel.startsWith('intl402/')) return false;
          if (filters.length > 0) {
            return filters.some((f) => rel.includes(f));
          }
          return true;
        });
        sendJson(res, 200, {files});
        return;
      }

      if (pathname === '/api/batch' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body || !Array.isArray(body.ids)) {
          sendJson(res, 400, {error: 'Expected { ids: string[] }'});
          return;
        }
        const sources = {};
        for (const id of body.ids) {
          if (typeof id !== 'string') continue;
          const target = path.join(suiteRoot, id);
          if (!isInsideDir(target, suiteRoot)) continue;
          if (fs.existsSync(target) && fs.statSync(target).isFile()) {
            sources[id] = fs.readFileSync(target, 'utf8');
          }
        }
        sendJson(res, 200, {sources});
        return;
      }

      res.writeHead(404, {'Content-Type': 'text/plain; charset=utf-8'});
      res.end('Not found');
    } catch (err) {
      sendJson(res, 500, {error: err.message || String(err)});
    }
  });

  server.listen(port, values.host, () => {
    const addr = server.address();
    console.log(`Test262 ES5 Web UI running at http://${values.host}:${addr.port}/`);
    console.log(`Suite: ${allFiles.length} files (${commit ? commit.slice(0, 12) : 'unknown commit'})`);
    console.log('Press Ctrl+C to stop.');
  });
}

main();
