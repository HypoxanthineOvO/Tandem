import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm, realpath, stat, symlink } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { tmpdir } from 'node:os';
import { apply, parseRange, inject } from '../index.js';
let root, server, base, handler;
let detachedReads = 0, detachedRevision = 'initial', detachedCwd, checkpoint;
const persistence = {
    identity: Symbol('persistence'),
    stat: async id => id === 'detached' ? { header: { cwd: root }, revision: detachedRevision, eventCount: 3 } : undefined,
};
const bytes = Buffer.alloc(4096, 17);
const fs = { resolve: async (path) => ({ path: await realpath(path) }), contains: (a, b) => { const p = relative(a.path, b.path); return !p.startsWith('..'); }, processPath: t => t.path, processPathFromHostPath: p => p, stat: async (t) => ({ type: (await stat(t.path)).isFile() ? 'file' : 'directory' }) };
before(async () => {
    root = await mkdtemp(join(tmpdir(), 'video-preview-'));
    detachedCwd = root;
    await writeFile(join(root, 'clip.mp4'), bytes);
    await writeFile(join(root, 'empty.mp4'), '');
    await writeFile(join(root, 'secret.txt'), 'test');
    await symlink('/etc/hosts', join(root, 'escape.mp4'));
    apply({ fs, sessions: { get: id => id === 'valid' ? { header: { cwd: root } } : undefined }, get: name => {
            if (!inject.includes(name) && name !== 'sessionPersistence' && name !== 'sessionProjectionCache')
                throw Error('undeclared service');
            if (name === 'sessionPersistence')
                return persistence;
            if (name === 'sessionProjectionCache')
                return { cachedSnapshot: () => checkpoint?.snapshot,
                    exactSnapshot: (_header, identity, revision) => identity === persistence.identity && revision === checkpoint?.revision ? checkpoint.snapshot : undefined };
            return name === 'sessionQuery' ? { observeSession: async (id, options) => {
                    if (id !== 'detached')
                        throw Error('missing');
                    assert.deepEqual(options, { projectionKeys: ['workingDirectory'], retainCache: false });
                    detachedReads++;
                    return { header: { cwd: root }, revision: detachedRevision, projections: { values: { workingDirectory: detachedCwd } }, [Symbol.dispose]() { } };
                } } : undefined;
        }, connection: { requestRejection: r => r.headers['sec-fetch-site'] === 'cross-site' ? 403 : r.headers.authorization === 'test' ? undefined : 401 }, effect: fn => fn(), webServer: { register: e => { handler = e.handler; return () => { }; } } });
    server = createServer((q, s) => void handler(q, s));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}/video`;
});
after(async () => { await new Promise(r => server.close(r)); await rm(root, { recursive: true, force: true }); });
function url(name = 'clip.mp4', id = 'valid') { return base + '?' + new URLSearchParams({ sessionId: id, path: join(root, name) }); }
const req = (u, headers = {}, method = 'GET') => fetch(u, { method, headers: { authorization: 'test', ...headers } });
test('authentication also applies to HEAD and Range', async () => {
    for (const method of ['GET', 'HEAD'])
        assert.equal((await fetch(url(), { method, headers: { range: 'bytes=0-10' } })).status, 401);
});
test('cross site authenticated request rejected', async () => assert.equal((await req(url(), { 'sec-fetch-site': 'cross-site' })).status, 403));
test('streams full file with video MIME and private cache', async () => { const r = await req(url()); assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'video/mp4'); assert.equal(r.headers.get('cache-control'), 'private, no-store'); assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes); });
test('range and suffix', async () => {
    for (const [range, start, end] of [['bytes=10-20', 10, 21], ['bytes=-30', 4066, 4096], ['bytes=4000-', 4000, 4096]]) {
        const r = await req(url(), { range });
        assert.equal(r.status, 206);
        assert.deepEqual(Buffer.from(await r.arrayBuffer()), bytes.subarray(start, end));
    }
});
test('invalid bounds return416', async () => {
    for (const range of ['bytes=4096-', 'bytes=20-10', 'bytes=-0']) {
        const r = await req(url(), { range });
        assert.equal(r.status, 416);
        assert.equal(r.headers.get('content-range'), 'bytes */4096');
    }
});
test('multi ranges ignored consistently, malformed ignored', async () => {
    for (const range of ['bytes=1-2,5-6', 'bytes=NaN-2', 'items=2-4'])
        assert.equal((await req(url(), { range })).status, 200);
});
test('If-Range validates strong etag and dates', async () => { const first = await req(url(), {}, 'HEAD'); const etag = first.headers.get('etag'); assert.equal((await req(url(), { range: 'bytes=1-2', 'if-range': etag })).status, 206); assert.equal((await req(url(), { range: 'bytes=1-2', 'if-range': '"old"' })).status, 200); assert.equal((await req(url(), { range: 'bytes=1-2', 'if-range': 'W/' + etag })).status, 200); assert.equal((await req(url(), { range: 'bytes=1-2', 'if-range': first.headers.get('last-modified') })).status, 206); });
test('HEAD ignores Range, reports full byte length, no body', async () => {
    const r = await req(url(), { range: 'bytes=2-4' }, 'HEAD');
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-length'), '4096');
    assert.equal(r.headers.get('content-range'), null);
    assert.equal((await r.arrayBuffer()).byteLength, 0);
});
test('unknown session cannot use attacker cwd', async () => { const r = await req(url('clip.mp4', 'unknown') + '&cwd=' + encodeURIComponent(root)); assert.equal(r.status, 404); });
test('path escape and symlink denied', async () => { assert.equal((await req(base + '?' + new URLSearchParams({ sessionId: 'valid', path: '/etc/hosts' }))).status, 403); assert.equal((await req(url('escape.mp4'))).status, 403); });
test('unknown format and empty file rejected', async () => { assert.equal((await req(url('secret.txt'))).status, 415); assert.equal((await req(url('empty.mp4'))).status, 422); });
test('errors do not disclose host paths', async () => { const r = await req(url('missing.mp4')); assert.equal(r.status, 404); assert.ok(!(await r.text()).includes(root)); });
test('download remains authenticated and has disposition', async () => { const r = await req(url() + '&download=1', {}, 'HEAD'); assert.match(r.headers.get('content-disposition'), /^attachment;/); });
test('POST rejected', async () => assert.equal((await req(url(), {}, 'POST')).status, 405));
test('parser handles safe integers', () => assert.equal(parseRange('bytes=999999999999999999999-', 10), null));
test('persisted session scope reuses the cold directory through range requests until its revision changes', async () => {
    const target = url('clip.mp4', 'detached');
    assert.equal((await req(target, {}, 'HEAD')).status, 200);
    const ranged = await req(target, { range: 'bytes=0-9' });
    assert.equal(ranged.status, 206);
    assert.equal((await ranged.arrayBuffer()).byteLength, 10);
    assert.equal(detachedReads, 1);

    detachedRevision = 'changed';
    detachedCwd = join(root, 'nested');
    assert.equal((await req(target, {}, 'HEAD')).status, 403);
    assert.equal(detachedReads, 2);
});
test('same-length replacement cannot use the previous directory checkpoint', async () => {
    detachedRevision = 'checkpoint';
    detachedCwd = root;
    checkpoint = { revision: detachedRevision, snapshot: { asOfSeq: 2, values: { workingDirectory: root } } };
    const target = url('clip.mp4', 'detached');
    const before = detachedReads;
    assert.equal((await req(target, {}, 'HEAD')).status, 200);
    assert.equal(detachedReads, before);

    detachedRevision = 'same-length-replacement';
    detachedCwd = join(root, 'nested');
    assert.equal((await req(target, {}, 'HEAD')).status, 403);
    assert.equal(detachedReads, before + 1);
    checkpoint = undefined;
});
test('relative target resolves from authoritative cwd, ignoring caller cwd', async () => {
    for (const path of ['clip.mp4', './clip.mp4']) {
      const r=await req(base+'?'+new URLSearchParams({sessionId:'valid',path,cwd:'/etc'}),{range:'bytes=0-9'});
      assert.equal(r.status,206);assert.equal((await r.arrayBuffer()).byteLength,10);
    }
});
test('relative traversal and NUL denied', async () => {
    assert.equal((await req(base+'?'+new URLSearchParams({sessionId:'valid',path:'../outside.mp4'}))).status,403);
    assert.equal((await req(base+'?'+new URLSearchParams({sessionId:'valid',path:'clip.mp4\0'}))).status,400);
});
test('client abort does not damage later stream requests', async () => { const controller = new AbortController(); const r = await fetch(url(), { headers: { authorization: 'test' }, signal: controller.signal }); controller.abort(); await r.body?.cancel().catch(() => { }); const next = await req(url(), { range: 'bytes=1-10' }); assert.equal(next.status, 206); assert.equal((await next.arrayBuffer()).byteLength, 10); });
test('replacement changes validator and stale IfRange falls back200', async () => { const old = (await req(url(), {}, 'HEAD')).headers.get('etag'); await writeFile(join(root, 'next.mp4'), Buffer.alloc(1000, 31)); const { rename } = await import('node:fs/promises'); await rename(join(root, 'next.mp4'), join(root, 'clip.mp4')); const response = await req(url(), { range: 'bytes=1-10', 'if-range': old }); assert.equal(response.status, 200); assert.notEqual(response.headers.get('etag'), old); assert.equal((await response.arrayBuffer()).byteLength, 1000); });

test('version-pinned media is private cacheable and still authenticates every request', async () => {
    const metadata=await req(url(),{},'HEAD');const tag=metadata.headers.get('etag');
    assert.equal(metadata.headers.get('cache-control'),'private, no-store');
    const pinned=url()+'&version='+encodeURIComponent(tag);
    const response=await req(pinned,{range:'bytes=1-10'});
    assert.equal(response.status,206);assert.equal(response.headers.get('cache-control'),'private, max-age=3600');assert.equal(response.headers.get('vary'),'Cookie, Origin, Sec-Fetch-Site');assert.equal(response.headers.get('cross-origin-resource-policy'),'same-origin');
    assert.equal((await response.arrayBuffer()).byteLength,10);
    assert.equal((await fetch(pinned,{headers:{range:'bytes=1-10'}})).status,401);
    assert.equal((await req(pinned,{'sec-fetch-site':'cross-site'})).status,403);
});
test('old version refuses fresh ranges after same-path replacement instead of mixing bytes', async () => {
    await writeFile(join(root,'versioned.mp4'),Buffer.alloc(256,1));
    const original=url('versioned.mp4'), old=(await req(original,{},'HEAD')).headers.get('etag');
    await writeFile(join(root,'replacement.mp4'),Buffer.alloc(256,2));const {rename}=await import('node:fs/promises');await rename(join(root,'replacement.mp4'),join(root,'versioned.mp4'));
    const response=await req(original+'&version='+encodeURIComponent(old),{range:'bytes=50-100'});
    assert.equal(response.status,409);assert.equal(response.headers.get('cache-control'),'no-store');assert.equal((await response.json()).error.code,'video-version-changed');
    const current=(await req(original,{},'HEAD')).headers.get('etag');assert.notEqual(current,old);
    const fresh=await req(original+'&version='+encodeURIComponent(current),{range:'bytes=50-100'});assert.equal(fresh.status,206);assert.deepEqual(Buffer.from(await fresh.arrayBuffer()),Buffer.alloc(51,2));
});

test('media isolation headers cover metadata, unversioned downloads and versioned ranges', async () => {
    const head=await req(url(),{},'HEAD');const tag=head.headers.get('etag');
    for(const response of [head,await req(url()+'&download=1'),await req(url()+'&version='+encodeURIComponent(tag),{range:'bytes=0-15'})]){
        assert.equal(response.headers.get('cross-origin-resource-policy'),'same-origin');
        assert.equal(response.headers.get('vary'),'Cookie, Origin, Sec-Fetch-Site');
        await response.arrayBuffer();
    }
});
