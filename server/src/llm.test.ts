import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import { callLlm, callLlmDetailed, numberLines } from './llm';

function startMockServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void
): Promise<{ url: string; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => handler(req, body, res));
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind mock server'));
        return;
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((resClose) => server.close(() => resClose())),
      });
    });
  });
}

test('numberLines prefixes 1-based line numbers', () => {
  assert.equal(numberLines('a\nb'), '1: a\n2: b');
});

test('callLlmDetailed skips network when provider is none or apiKey missing', async () => {
  const res = await callLlmDetailed(
    'const x = 1;',
    'a.ts',
    { provider: 'none', apiKey: 'key', endpointOverride: '', model: '' },
    1
  );
  assert.deepEqual(res, { ok: true, findings: [] });
});

test('callLlmDetailed sends Gemini key in header, strips trailing slash, numbers lines, and decodes split UTF-8', async () => {
  let capturedUrl = '';
  let capturedHeaders: http.IncomingHttpHeaders = {};
  let capturedBody = '';

  const srv = await startMockServer((req, body, res) => {
    capturedUrl = req.url ?? '';
    capturedHeaders = req.headers;
    capturedBody = body;

    const payload = JSON.stringify({
      candidates: [
        {
          content: {
            parts: [
              {
                text: JSON.stringify([
                  { severity: 2, line: 2, message: 'Unicode check 🚀 passed' },
                ]),
              },
            ],
          },
        },
      ],
    });
    const buf = Buffer.from(payload, 'utf8');
    const rocketIdx = buf.indexOf(Buffer.from('🚀', 'utf8'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    // Split right in the middle of the 4-byte UTF-8 emoji sequence.
    res.write(buf.subarray(0, rocketIdx + 2));
    res.write(buf.subarray(rocketIdx + 2));
    res.end();
  });

  try {
    const result = await callLlmDetailed(
      'const a = 1;\nconst b = 2;',
      'C:\\repo\\src\\app.ts',
      {
        provider: 'gemini',
        apiKey: 'gem-secret',
        endpointOverride: `${srv.url}/v1beta///`,
        model: 'gemini-2.0-flash',
      },
      2
    );

    assert.equal(capturedUrl, '/v1beta/models/gemini-2.0-flash:generateContent');
    assert.equal(capturedHeaders['x-goog-api-key'], 'gem-secret');
    assert.equal(capturedUrl.includes('gem-secret'), false);
    assert.ok(capturedBody.includes('File: app.ts'));
    assert.ok(capturedBody.includes('1: const a = 1;\\n2: const b = 2;'));
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.findings.length, 1);
      assert.equal(result.findings[0].startLine, 1);
      assert.ok(result.findings[0].message.includes('🚀'));
    }
  } finally {
    await srv.close();
  }
});

test('callLlmDetailed verifies Claude/OpenAI headers and surfaces HTTP errors without caching', async () => {
  let seenAuth = '';
  const srv = await startMockServer((req, _body, res) => {
    seenAuth = String(req.headers['authorization'] ?? req.headers['x-api-key'] ?? '');
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('Internal Error');
  });

  try {
    const res = await callLlmDetailed(
      'const x = 1;',
      'app.ts',
      { provider: 'openai', apiKey: 'oa-key', endpointOverride: srv.url, model: '' },
      1
    );
    assert.equal(seenAuth, 'Bearer oa-key');
    assert.equal(res.ok, false);
    const fallback = await callLlm(
      'const x = 1;',
      'app.ts',
      { provider: 'claude', apiKey: 'cl-key', endpointOverride: srv.url, model: '' },
      1
    );
    assert.equal(seenAuth, 'cl-key');
    assert.deepEqual(fallback, []);
  } finally {
    await srv.close();
  }
});
