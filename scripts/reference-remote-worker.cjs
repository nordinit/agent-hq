/**
 * Local webhook transport fixture. Run with node scripts/reference-remote-worker.cjs.
 * Never runs prompts, calls a model, contacts HQ or writes to disk.
 */
const http = require('node:http');
const { createHash, randomUUID } = require('node:crypto');

function createReferenceWorker(authorization) {
  const byKey = new Map();
  const runs = new Map();
  return http.createServer(async (req, res) => {
    function send(code, object) {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(object));
    }
    if (authorization && req.headers.authorization !== authorization) return send(401, {});
    if (req.method !== 'POST') return send(405, {});
    let raw = '';
    try {
      req.setEncoding('utf8');
      for await (const part of req) {
        raw += part;
        if (raw.length > 1_048_576) return send(413, {});
      }
      const body = JSON.parse(raw);
      if (!body || typeof body.sessionKey !== 'string' || !body.sessionKey.trim()) return send(400, {});
      if (req.url === '/dispatch') {
        const key = req.headers['idempotency-key'];
        const digest = createHash('sha256').update(raw).digest('hex');
        const previous = key && byKey.get(key);
        if (previous) {
          // A repeated request must describe the same work.
          if (previous.digest !== digest) return send(409, {});
          return send(200, { runId: previous.runId });
        }
        if (runs.size >= 1000) return send(503, {});
        const runId = randomUUID();
        runs.set(runId, { sessionKey: body.sessionKey, cancelled: false });
        if (key) byKey.set(key, { runId, digest });
        return send(202, { runId });
      }
      if (req.url === '/abort') {
        const { runId, sessionKey } = body;
        const run = runs.get(runId);
        if (!run || run.sessionKey !== sessionKey) return send(404, {});
        const status = run.cancelled ? 'already_gone' : 'cancelled';
        run.cancelled = true;
        return send(200, { runId, sessionKey, status });
      }
      return send(404, {});
    } catch {
      return send(400, {});
    }
  });
}

module.exports = { createReferenceWorker };

if (require.main === module) {
  const worker = createReferenceWorker(process.env.WORKER_AUTH_HEADER);
  worker.listen(0, '127.0.0.1', () => {
    const url = 'http://127.0.0.1:' + worker.address().port;
    console.log(JSON.stringify({ dispatchUrl: url + '/dispatch', abortUrl: url + '/abort' }));
  });
}
