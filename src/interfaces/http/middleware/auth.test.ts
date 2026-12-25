import { test } from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import { authMiddleware, extractAuthFromWebSocket } from './auth.js';

const SECRET = 'test-secret';

async function run(headers: Record<string, string>, env: Record<string, string> = {}) {
  const saved = { ...process.env };
  Object.assign(process.env, { JWT_SECRET: SECRET, AUTH_STRATEGY: 'custom', AUTH_DISABLED: 'false' }, env);
  try {
    const req: any = { headers };
    let status = 200;
    const res: any = { status: (code: number) => ((status = code), res), json: () => res };
    await authMiddleware(req, res, () => {});
    return { status, auth: req.auth };
  } finally {
    process.env = saved;
  }
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');

test('a correctly signed token is accepted', async () => {
  const { status, auth } = await run(bearer(jwt.sign({ sub: 'alice', sessionId: 's1' }, SECRET)));
  assert.equal(status, 200);
  assert.equal(auth.tenantId, 'alice');
  assert.equal(auth.sessionId, 's1');
});

test('tokens that cannot be verified are rejected', async () => {
  const tokens = {
    'wrong secret': jwt.sign({ sub: 'alice' }, 'other-secret'),
    'made-up signature': `${part({ alg: 'HS256' })}.${part({ sub: 'alice' })}.nope`,
    'alg none': `${part({ alg: 'none' })}.${part({ sub: 'alice' })}.`,
    expired: jwt.sign({ sub: 'alice', exp: 1 }, SECRET),
  };
  for (const [name, token] of Object.entries(tokens)) {
    assert.equal((await run(bearer(token))).status, 401, name);
    assert.equal((await run(bearer(token), { AUTH_STRATEGY: 'firebase' })).status, 401, `firebase: ${name}`);
  }
});

test('ids that would escape their storage folder are rejected', async () => {
  for (const id of ['../x', 'a/b', 'a\\b', '..', '.']) {
    assert.equal((await run(bearer(jwt.sign({ sub: id }, SECRET)))).status, 401, id);
    assert.equal((await run(bearer(jwt.sign({ sub: 'a', sessionId: id }, SECRET)))).status, 401, id);
    assert.equal((await run({ 'x-session-id': id }, { AUTH_DISABLED: 'true' })).status, 401, id);
  }
});

test('the WebSocket path verifies tokens too', async () => {
  const saved = { ...process.env };
  Object.assign(process.env, { JWT_SECRET: SECRET, AUTH_STRATEGY: 'custom', AUTH_DISABLED: 'false' });
  try {
    const request = (token: string) => ({ url: `/ws?token=${token}`, headers: { host: 'localhost' } });
    const good = await extractAuthFromWebSocket(request(jwt.sign({ sub: 'alice' }, SECRET)));
    assert.equal(good.tenantId, 'alice');
    await assert.rejects(extractAuthFromWebSocket(request(jwt.sign({ sub: 'alice' }, 'other-secret'))));
  } finally {
    process.env = saved;
  }
});
