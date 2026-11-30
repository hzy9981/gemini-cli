import http from 'node:http';
import { spawn } from 'node:child_process';

const PORT = process.env.PORT || 3000;
const MAX_BODY_SIZE = 1024 * 256; // 256KB，支持较大代码片段或 PR diff
const MAX_CONCURRENT = Number(process.env.MAX_CONCURRENT || 4);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 120_000);

// 支持多租户 API Key（逗号分隔），兼容旧的 API_SECRET
const VALID_KEYS = new Set(
  [process.env.API_SECRET, ...(process.env.API_KEYS || '').split(',')]
    .map((k) => (k || '').trim())
    .filter(Boolean)
);

let activeJobs = 0;

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

function isAuthorized(req) {
  if (VALID_KEYS.size === 0) return true;
  const key = req.headers['x-api-key'] || '';
  return VALID_KEYS.has(String(key).trim());
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > MAX_BODY_SIZE) {
        req.destroy();
        reject(new Error('PAYLOAD_TOO_LARGE'));
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function buildAuditPrompt({ code, language = 'auto', focus = 'general' }) {
  return [
    'You are a senior application security engineer performing a fast, high-signal static security pre-screen.',
    `Target language: ${language}. Audit focus: ${focus}.`,
    'Analyze the following code or diff for real, exploitable security vulnerabilities (e.g., command/SQL/template injection, auth/permission bypass, SSRF, path traversal, hardcoded secrets, insecure deserialization, unsafe CI/CD workflow triggers).',
    'Output strictly in structured Markdown with:',
    '1. Risk Level (Critical / High / Medium / Low / None)',
    '2. Findings (file/line reference if present, vulnerability type, attack vector, concrete fix)',
    '3. False-positive notes (keep brief).',
    'Do not execute any shell commands or read local environment files.',
    '',
    '--- CODE START ---',
    code,
    '--- CODE END ---',
  ].join('\n');
}

function runGemini(prompt, { stream, res }) {
  activeJobs += 1;
  const startTime = Date.now();

  // 仅传递必要环境变量，避免子进程泄露 API_KEYS / API_SECRET
  const safeEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NODE_ENV: process.env.NODE_ENV || 'production',
    GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  };

  const child = spawn('gemini', ['-p', prompt], {
    env: safeEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  let finished = false;

  const timer = setTimeout(() => {
    if (!finished) child.kill('SIGTERM');
  }, REQUEST_TIMEOUT_MS);

  if (stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
  }

  child.stdout.on('data', (chunk) => {
    const text = chunk.toString('utf8');
    if (stream) {
      res.write(`data: ${JSON.stringify({ chunk: text })}\n\n`);
    } else {
      stdout += text;
    }
  });

  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  child.on('close', (code) => {
    finished = true;
    clearTimeout(timer);
    activeJobs = Math.max(0, activeJobs - 1);
    const durationMs = Date.now() - startTime;

    if (stream) {
      res.write(
        `event: done\ndata: ${JSON.stringify({ exitCode: code, durationMs, error: code === 0 ? null : stderr || 'CLI failed' })}\n\n`
      );
      return res.end();
    }

    if (code !== 0) {
      return sendJson(res, 500, {
        error: 'CLI execution failed',
        durationMs,
        detail: stderr || `Exit code ${code}`,
      });
    }
    return sendJson(res, 200, { output: stdout, durationMs });
  });

  child.on('error', (err) => {
    finished = true;
    clearTimeout(timer);
    activeJobs = Math.max(0, activeJobs - 1);
    if (stream) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: err.message })}\n\n`);
      return res.end();
    }
    return sendJson(res, 500, { error: 'Spawn failed', detail: err.message });
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'GET' && (req.url === '/' || req.url === '/health')) {
    return sendJson(res, 200, {
      status: 'ok',
      service: 'gemini-sec-audit-api',
      activeJobs,
      maxConcurrent: MAX_CONCURRENT,
      endpoints: ['/health', '/api/audit', '/api/run'],
    });
  }

  if (req.method === 'POST' && (req.url === '/api/audit' || req.url === '/api/run')) {
    if (!isAuthorized(req)) {
      return sendJson(res, 401, { error: 'Unauthorized: invalid or missing x-api-key' });
    }
    if (activeJobs >= MAX_CONCURRENT) {
      return sendJson(res, 429, { error: 'Too many concurrent requests, please retry shortly' });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = err.message === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
      return sendJson(res, status, { error: err.message });
    }

    const stream = Boolean(body.stream);

    if (req.url === '/api/audit') {
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      if (!code) return sendJson(res, 400, { error: 'Missing "code" field' });
      const prompt = buildAuditPrompt({
        code,
        language: body.language,
        focus: body.focus,
      });
      return runGemini(prompt, { stream, res });
    }

    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (!prompt) return sendJson(res, 400, { error: 'Missing "prompt" field' });
    return runGemini(prompt, { stream, res });
  }

  sendJson(res, 404, { error: 'Not Found' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Server listening on port ${PORT}`);
});
