import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Connect, type Plugin } from 'vite';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
/** Generated test media and exported files. Local dev/test use only; never part of the build. */
const STORE = path.join(ROOT, 'stress', '.store');

const TYPES: Record<string, string> = { '.mp4': 'video/mp4', '.json': 'application/json' };

/** GET/HEAD/PUT /__store/<path> backed by stress/.store, with path traversal rejected. */
function storeMiddleware(): Connect.NextHandleFunction {
  return (req, res, next) => {
    const rel = decodeURIComponent(new URL(req.url ?? '/', 'http://local').pathname).replace(/^\/+/, '');
    const file = path.resolve(STORE, rel);
    if (!rel || !file.startsWith(STORE + path.sep)) {
      res.statusCode = 400;
      res.end('bad path');
      return;
    }
    if (req.method === 'PUT') {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.part`;
      const out = fs.createWriteStream(tmp);
      req.pipe(out);
      out.on('finish', () => {
        fs.renameSync(tmp, file);
        res.statusCode = 201;
        res.end('stored');
      });
      out.on('error', (e) => {
        res.statusCode = 500;
        res.end(String(e));
      });
      return;
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      fs.stat(file, (err, st) => {
        if (err || !st.isFile()) {
          res.statusCode = 404;
          res.end('not found');
          return;
        }
        res.setHeader('Content-Length', String(st.size));
        res.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
        if (req.method === 'HEAD') res.end();
        else fs.createReadStream(file).pipe(res);
      });
      return;
    }
    next();
  };
}

function store(): Plugin {
  return {
    name: 'nle-store',
    configureServer(server) {
      server.middlewares.use('/__store', storeMiddleware());
    },
    configurePreviewServer(server) {
      server.middlewares.use('/__store', storeMiddleware());
    },
  };
}

// Cross-origin isolation: high-resolution timers and performance.measureUserAgentSpecificMemory().
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
};

export default defineConfig({
  plugins: [store()],
  server: { headers: isolation, host: '127.0.0.1', port: 5173 },
  preview: { headers: isolation, host: '127.0.0.1', port: 4173 },
  worker: { format: 'es' },
  build: { target: 'es2022', sourcemap: true },
});
