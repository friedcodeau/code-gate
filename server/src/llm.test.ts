import test from 'node:test';
import * as assert from 'node:assert/strict';
import * as http from 'http';
import {
  callLlm,
  callLlmDetailed,
  fetchManagedQuota,
  numberLines,
  updateManagedPaygSettings,
} from './llm';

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

test('callLlmDetailed sends Gemini v1/interactions request with header auth, upgrades deprecated models, and decodes split UTF-8', async () => {
  let capturedUrl = '';
  let capturedHeaders: http.IncomingHttpHeaders = {};
  let capturedBody = '';

  const srv = await startMockServer((req, body, res) => {
    capturedUrl = req.url ?? '';
    capturedHeaders = req.headers;
    capturedBody = body;

    const payload = JSON.stringify({
      id: 'int_1',
      status: 'completed',
      steps: [
        {
          type: 'model_output',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                findings: [{ severity: 2, line: 2, endLine: 2, message: 'Unicode check 🚀 passed' }],
              }),
            },
          ],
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
        endpointOverride: `${srv.url}/v1///`,
        model: 'gemini-2.0-flash',
      },
      2
    );

    assert.equal(capturedUrl, '/v1/interactions');
    assert.equal(capturedHeaders['x-goog-api-key'], 'gem-secret');
    assert.equal(capturedUrl.includes('gem-secret'), false);
    const parsedReq = JSON.parse(capturedBody);
    assert.equal(parsedReq.model, 'gemini-4-hydrogen');
    assert.equal(parsedReq.store, false);
    assert.ok(parsedReq.input.includes('File: app.ts'));
    assert.ok(parsedReq.input.includes('1: const a = 1;\n2: const b = 2;'));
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

test('callLlmDetailed supports managed Pro provider with quota snapshot and 402 quota_exceeded handling', async () => {
  let reqCount = 0;
  let capturedAuth = '';
  let capturedPath = '';
  let capturedBody: any;

  const srv = await startMockServer((req, body, res) => {
    reqCount++;
    capturedAuth = String(req.headers['authorization'] ?? '');
    capturedPath = req.url ?? '';
    if (capturedPath === '/v1/review') {
      capturedBody = JSON.parse(body);
      if (reqCount === 1) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            findings: [{ severity: 1, line: 1, endLine: 1, message: 'Null deref bug' }],
            quota: {
              plan: 'pro',
              status: 'active',
              includedGrantMicros: 10_000_000,
              includedUsedMicros: 45_000,
              paygEnabled: false,
              paygCapMicros: 25_000_000,
              paygUsedMicros: 0,
            },
          })
        );
        return;
      }
      res.writeHead(402, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          code: 'quota_exceeded',
          error: 'Monthly credits exhausted',
          quota: {
            plan: 'pro',
            status: 'active',
            includedGrantMicros: 10_000_000,
            includedUsedMicros: 10_000_000,
            paygEnabled: false,
            paygCapMicros: 25_000_000,
            paygUsedMicros: 0,
          },
        })
      );
      return;
    }

    if (capturedPath === '/v1/quota') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          quota: {
            plan: 'pro',
            status: 'active',
            includedGrantMicros: 10_000_000,
            includedUsedMicros: 100_000,
            paygEnabled: true,
            paygCapMicros: 30_000_000,
            paygUsedMicros: 0,
          },
        })
      );
      return;
    }

    if (capturedPath === '/v1/billing/payg') {
      const payload = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          quota: {
            plan: 'pro',
            status: 'active',
            includedGrantMicros: 10_000_000,
            includedUsedMicros: 10_000_000,
            paygEnabled: payload.paygEnabled,
            paygCapMicros: payload.paygCapMicros,
            paygUsedMicros: 0,
          },
        })
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  try {
    const okRes = await callLlmDetailed(
      'const x = null;\nconsole.log(x.foo);',
      '/repo/src/bug.ts',
      {
        provider: 'managed',
        apiKey: 'cg_live_test_token_1234567890',
        endpointOverride: srv.url,
        model: '',
        thinkingLevel: 'high',
      },
      2
    );
    assert.equal(capturedAuth, 'Bearer cg_live_test_token_1234567890');
    assert.equal(capturedPath, '/v1/review');
    assert.equal(capturedBody.thinkingLevel, 'high');
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.findings.length, 1);
      assert.equal(okRes.quota?.includedUsedMicros, 45_000);
    }

    const blockedRes = await callLlmDetailed(
      'const y = 1;',
      '/repo/src/bug.ts',
      {
        provider: 'managed',
        apiKey: 'cg_live_test_token_1234567890',
        endpointOverride: srv.url,
        model: '',
      },
      1
    );
    assert.equal(blockedRes.ok, false);
    if (!blockedRes.ok) {
      assert.equal(blockedRes.errorCode, 'quota_exceeded');
      assert.equal(blockedRes.quota?.includedUsedMicros, 10_000_000);
    }

    const quotaRes = await fetchManagedQuota('cg_live_test_token_1234567890', srv.url);
    assert.equal(quotaRes.ok, true);
    if (quotaRes.ok) {
      assert.equal(quotaRes.quota.paygCapMicros, 30_000_000);
    }

    const paygRes = await updateManagedPaygSettings(
      'cg_live_test_token_1234567890',
      { paygEnabled: true, paygCapMicros: 40_000_000 },
      srv.url
    );
    assert.equal(paygRes.ok, true);
    if (paygRes.ok) {
      assert.equal(paygRes.quota.paygEnabled, true);
      assert.equal(paygRes.quota.paygCapMicros, 40_000_000);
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
