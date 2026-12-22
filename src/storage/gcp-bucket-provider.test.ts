/**
 * Runs the real @google-cloud/storage client against a small in-memory fake of
 * the GCS JSON API (the client's STORAGE_EMULATOR_HOST hook), so a client
 * upgrade is checked on the calls Jiva makes: bucket.exists, file.exists,
 * file.download, file.save, file.delete and bucket.getFiles.
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';

const objects = new Map<string, Buffer>();
const BUCKET = 'jiva-test-bucket';

// The client checks uploads against the hashes in the response, so the fake
// has to report them.
function crc32c(buf: Buffer): string {
  let crc = ~0;
  for (const byte of buf) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0x82f63b78 & -(crc & 1));
  }
  const out = Buffer.alloc(4);
  out.writeUInt32BE(~crc >>> 0);
  return out.toString('base64');
}
const meta = (name: string, data: Buffer) => ({
  name,
  bucket: BUCKET,
  size: String(data.length),
  md5Hash: createHash('md5').update(data).digest('base64'),
  crc32c: crc32c(data),
});

function multipartBody(raw: Buffer, contentType: string): { name: string; data: Buffer } {
  const boundary = /boundary=(.+)$/.exec(contentType)?.[1]?.replace(/"/g, '');
  assert.ok(boundary, 'multipart boundary');
  const parts = raw.toString('latin1').split(`--${boundary}`).filter(p => p.trim() && p.trim() !== '--');
  const split = (p: string) => {
    const i = p.indexOf('\r\n\r\n');
    return { headers: p.slice(0, i), body: p.slice(i + 4).replace(/\r\n$/, '') };
  };
  const meta = JSON.parse(Buffer.from(split(parts[0]).body, 'latin1').toString('utf-8'));
  return { name: meta.name, data: Buffer.from(split(parts[1]).body, 'latin1') };
}

const server = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const url = new URL(req.url!, 'http://x');
    const send = (status: number, body?: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(body === undefined ? '' : JSON.stringify(body));
    };
    const p = decodeURIComponent(url.pathname);
    // The client still asks for Application Default Credentials; answer as the
    // GCE metadata server would, so the test needs no real credentials.
    if (p.startsWith('/computeMetadata/v1')) {
      res.setHeader('Metadata-Flavor', 'Google');
      if (p.endsWith('/token')) return send(200, { access_token: 'fake-token', expires_in: 3600, token_type: 'Bearer' });
      res.setHeader('content-type', 'application/json');
      return res.end(p.endsWith('/project/project-id') ? 'test-project' : JSON.stringify({ email: 'fake@example.iam', scopes: [] }));
    }
    const prefix = `/storage/v1/b/${BUCKET}`;
    if ((req.method === 'POST' || req.method === 'PUT') && p.startsWith(`/upload/storage/v1/b/${BUCKET}/o`)) {
      const ct = String(req.headers['content-type'] ?? '');
      if (url.searchParams.get('uploadType') === 'multipart') {
        const { name, data } = multipartBody(Buffer.concat(chunks), ct);
        objects.set(name, data);
        return send(200, meta(name, data));
      }
      // Resumable: start a session, then accept the bytes on the session URL.
      if (url.searchParams.get('uploadType') === 'resumable' && !url.searchParams.get('upload_id')) {
        const meta = JSON.parse(Buffer.concat(chunks).toString('utf-8') || '{}');
        const loc = `http://127.0.0.1:${(server.address() as AddressInfo).port}${p}?uploadType=resumable&upload_id=${encodeURIComponent(url.searchParams.get('name') ?? meta.name)}`;
        res.writeHead(200, { location: loc });
        return res.end();
      }
      const name = url.searchParams.get('upload_id')!;
      objects.set(name, Buffer.concat(chunks));
      return send(200, meta(name, Buffer.concat(chunks)));
    }
    if (p === prefix) return send(200, { name: BUCKET });
    if (p === `${prefix}/o` && req.method === 'GET') {
      const pre = url.searchParams.get('prefix') ?? '';
      const items = [...objects.keys()].filter(k => k.startsWith(pre)).map(name => ({ name, bucket: BUCKET }));
      return send(200, { items });
    }
    if (p.startsWith(`${prefix}/o/`)) {
      const name = p.slice(`${prefix}/o/`.length);
      if (req.method === 'DELETE') return objects.delete(name) ? send(204) : send(404, { error: { code: 404, message: 'No such object' } });
      const obj = objects.get(name);
      if (!obj) return send(404, { error: { code: 404, message: 'No such object' } });
      if (url.searchParams.get('alt') === 'media') { res.writeHead(200); return res.end(obj); }
      return send(200, meta(name, obj));
    }
    if (p.startsWith(`/download/storage/v1/b/${BUCKET}/o/`)) {
      const obj = objects.get(p.slice(`/download/storage/v1/b/${BUCKET}/o/`.length));
      if (!obj) return send(404, { error: { code: 404, message: 'No such object' } });
      res.writeHead(200);
      return res.end(obj);
    }
    send(404, { error: { code: 404, message: `fake GCS: unhandled ${req.method} ${req.url}` } });
  });
});

await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
const origin = `127.0.0.1:${(server.address() as AddressInfo).port}`;
process.env.STORAGE_EMULATOR_HOST = `http://${origin}`;
process.env.GCE_METADATA_HOST = origin;
delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
// Keep a developer's own gcloud login out of the test.
process.env.CLOUDSDK_CONFIG = fs.mkdtempSync(path.join(os.tmpdir(), 'jiva-no-gcloud-'));
const { GCPBucketProvider } = await import('./gcp-bucket-provider.js');

after(() => { server.close(); server.closeAllConnections(); });

async function makeProvider() {
  const provider = new GCPBucketProvider({ mode: 'cloud', gcpBucketName: BUCKET, gcpProjectId: 'test-project' } as any);
  await provider.initialize();
  provider.setContext({ tenantId: 'tenant-a', sessionId: 's1' });
  return provider;
}

test('gcs: initialize reaches the bucket', async () => {
  await makeProvider();
});

test('gcs: conversations round-trip, list newest first, and delete', async () => {
  const p = await makeProvider();
  const meta = (id: string, updated: string) => ({ id, created: updated, updated, messageCount: 1 });
  await p.saveConversation({ metadata: meta('c1', '2026-01-01T00:00:00Z'), messages: [{ role: 'user', content: 'one' }] } as any);
  await p.saveConversation({ metadata: meta('c2', '2026-02-01T00:00:00Z'), messages: [{ role: 'user', content: 'two' }] } as any);

  const loaded = await p.loadConversation('c1');
  assert.equal(loaded?.messages[0].content, 'one');
  assert.deepEqual((await p.listConversations()).map(c => c.id), ['c2', 'c1']);

  await p.deleteConversation('c1');
  assert.equal(await p.loadConversation('c1'), null);
  assert.deepEqual((await p.listConversations()).map(c => c.id), ['c2']);
});

test('gcs: tenants do not see each other\'s conversations', async () => {
  const a = await makeProvider();
  const b = a.createSessionScoped({ tenantId: 'tenant-b', sessionId: 's9' });
  await b.saveConversation({ metadata: { id: 'only-b', created: '2026-03-01T00:00:00Z', updated: '2026-03-01T00:00:00Z', messageCount: 0 }, messages: [] } as any);
  assert.equal(await a.loadConversation('only-b'), null);
  assert.ok(await b.loadConversation('only-b'));
});

test('gcs: config and directive round-trip', async () => {
  const p = await makeProvider();
  await p.setConfig('mcpServers', { fs: { command: 'x' } });
  assert.deepEqual(await p.getConfig('mcpServers'), { fs: { command: 'x' } });
  await p.saveDirective('/work', 'be brief');
  assert.equal(await p.loadDirective('/work'), 'be brief');
});
