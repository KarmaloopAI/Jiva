import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeModelFailure, modelFailureHint } from './error-message.js';

test('a JSON error body is reduced to the provider message', () => {
  assert.equal(
    describeModelFailure('API error (401): {"error":{"message":"Invalid API key provided","type":"x"}}'),
    'API error (401): Invalid API key provided',
  );
  assert.equal(describeModelFailure('API error (400): {"message":"bad"}'), 'API error (400): bad');
  assert.equal(describeModelFailure('API error (404): {"error":"model not found"}'), 'API error (404): model not found');
});

test('other bodies are kept, on one line and cut when long', () => {
  assert.equal(describeModelFailure('API error (404): <html>\n  Not Found\n</html>'), 'API error (404): <html> Not Found </html>');
  assert.equal(describeModelFailure(`API error (500): ${'a'.repeat(1000)}`), `API error (500): ${'a'.repeat(300)}...`);
  assert.equal(describeModelFailure('API error (502): '), 'API error (502): no details given');
  assert.equal(describeModelFailure('API error (400): {"detail":1}'), 'API error (400): {"detail":1}');
});

test('OpenRouter advice survives, and errors without a response are untouched', () => {
  assert.equal(
    describeModelFailure('API error (402): {"error":{"message":"No credit"}}\n[OpenRouter] Add credits.'),
    'API error (402): No credit\n[OpenRouter] Add credits.',
  );
  assert.equal(describeModelFailure('fetch failed: connection refused'), 'fetch failed: connection refused');
});

test('hints name the setting to check', () => {
  assert.match(modelFailureHint('API error (401): x')!, /API key/);
  assert.match(modelFailureHint('API error (403): {"error":{"code":"invalid_api_key"}}')!, /API key/);
  assert.match(modelFailureHint('API error (404): x')!, /model name/);
  assert.equal(modelFailureHint('API error (429): x'), undefined);
});
