import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hasCredentials } from './credentials.js';

const local = { endpoint: 'http://localhost:11434/v1/chat/completions', apiKey: '', defaultModel: 'llama3' };

test('a local or custom endpoint needs no key', () => {
  assert.equal(hasCredentials(local), true);
  assert.equal(hasCredentials({ ...local, defaultModel: undefined, model: 'llama3' }), true);
  assert.equal(hasCredentials({ ...local, endpoint: 'http://gpu-box:8000/v1/chat/completions' }), true);
});

test('a hosted provider still needs a key or ADC', () => {
  const groq = { ...local, endpoint: 'https://api.groq.com/openai/v1/chat/completions' };
  assert.equal(hasCredentials(groq), false);
  assert.equal(hasCredentials({ ...groq, apiKey: 'k' }), true);
  assert.equal(hasCredentials({ ...groq, useGoogleADC: true }), true);
});

test('a keyless config needs an endpoint and a model name', () => {
  assert.equal(hasCredentials({ ...local, defaultModel: '' }), false);
  assert.equal(hasCredentials({ ...local, endpoint: 'not a url' }), false);
  assert.equal(hasCredentials(undefined), false);
});
