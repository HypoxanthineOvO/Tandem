import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
test('native ModuleLoader bundle registers disposable video viewer without eager reads', async () => {
    let plugin, viewer, disposed = false;
    const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
    vm.runInNewContext(source, { window: { __ModuleLoader__: { load: entry => { assert.equal(entry.id, '@tandem-dsh/sidebar-video'); plugin = entry.factory(id => { assert.equal(id, 'react'); return {}; }); } } } });
    assert.deepEqual(Array.from(plugin.inject), ['betterSidebar']);
    const cleanups = [];
    plugin.apply({ effect: fn => cleanups.push(fn()), betterSidebar: { registerFileViewer: entry => { viewer = entry; return () => { disposed = true; }; } } });
    assert.equal(viewer.id, 'video');
    assert.equal(viewer.fetchStrategy, 'none');
    assert.ok(viewer.exts.includes('mp4'));
    assert.ok(viewer.exts.includes('webm'));
    assert.ok(!viewer.exts.includes('ogg'));
    cleanups.forEach(fn => fn());
    assert.equal(disposed, true);
});
