import http from 'node:http';
import { execFile } from 'node:child_process';

const PORT = process.env.PORT || 3000;
const API_SECRET = process.env.API_SECRET;
const MAX_BODY_SIZE = 1024 * 64;

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    return sendJson(res, 200, { status: 'ok', service: 'gemini-cli-wrapper' });
  }

  if (req.method === 'POST' && req.url === '/api/run') {
    if (API_SECRET && req.headers['x-api-key'] !== API_SECRET) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY_SIZE) {
        req.destroy();
      }
    });

    req.on('end', () => {
      let prompt;
      try {
        const parsed = JSON.parse(body || '{}');
        prompt = typeof parsed.prompt === 'string' ? parsed.prompt.trim() : '';
      } catch {
        return sendJson(res, 400, { error: 'Invalid JSON body' });
      }

      if (!prompt) {
        return sendJson(res, 400, { error: 'Missing "prompt" field' });
      }

      execFile(
        'gemini',
        ['-p', prompt],
        {
          timeout: 60_000,
          maxBuffer: 1024 * 1024 * 5,
          env: process.env,
        },
        (error, stdout, stderr) => {
          if (error) {
            return sendJson(res, 500, {
              error: 'CLI execution failed',
              detail: stderr || error.message,
            });
          }
          return sendJson(res, 200, { output: stdout });
        }
      );
    });
    return;
  }

  sendJson(res, 404, { error: 'Not Found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server listening on port ${PORT}`);
});
