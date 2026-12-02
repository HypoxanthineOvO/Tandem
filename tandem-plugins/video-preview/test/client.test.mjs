import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
test('native ModuleLoader bundle registers disposable video viewer without eager reads', async () => {
    let plugin, viewer, disposed = false;
    const source = await readFile(new URL('../client.js', import.meta.url), 'utf8');
    vm.runInNewContext(source, { window: { __ModuleLoader__: { load: entry => { assert.equal(entry.id, 'dsh-video-preview'); plugin = entry.factory(id => { assert.equal(id, 'react'); return {}; }); } } } });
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

async function playerFixture() {
    const refs = [], states = [], effects = [], timers = new Map(), requests = [];
    let refIndex, stateIndex, effectIndex, component;
    const media = () => ({ volume: 1, muted: false, buffered: { length: 0 }, paused: true,
        pause() {}, load() {}, removeAttribute(name) { delete this[name]; } });
    let video = media(), renderedUrl;
    const react = {
        createElement: (type, props, children) => ({ type, props, children }),
        useRef(value) { return refs[refIndex++] ?? (refs[refIndex - 1] = { current: value }); },
        useState(value) {
            const index = stateIndex++;
            if (!(index in states)) states[index] = value;
            return [states[index], next => { states[index] = next; }];
        },
        useEffect(run, deps) {
            const index = effectIndex++;
            if (effects[index]?.key === deps[0]) return;
            effects[index]?.cleanup?.();
            effects[index] = { key: deps[0], run };
        },
    };
    vm.runInNewContext(await readFile(new URL('../client.js', import.meta.url), 'utf8'), {
        window: { __ModuleLoader__: { load: entry => entry.factory(() => react).apply({
            effect: fn => fn(), betterSidebar: { registerFileViewer: entry => { component = entry.component; } },
        }) } },
        URLSearchParams, AbortController,
        fetch: (url, init) => new Promise(resolve => requests.push({ url, signal: init.signal,
            finish: etag => resolve(new Response(null, { headers: { etag } })) })),
        setTimeout: run => { const id = Symbol(); timers.set(id, run); return id; },
        clearTimeout: id => timers.delete(id),
    });
    return {
        requests, get video() { return video; },
        draw(path) {
            refIndex = stateIndex = effectIndex = 0;
            const tree = component({ path, title: path, scope: { sessionId: 'fixture' } });
            const [node, notice, controls] = [tree.children[1], tree.children[2], tree.children[4]];
            if (renderedUrl !== node.props.key) { video = media(); renderedUrl = node.props.key; }
            node.props.ref.current = video;
            for (const effect of effects) if (effect.run) { effect.cleanup = effect.run(); delete effect.run; }
            return { notice: notice.children, controls: controls.children };
        },
        expire() { for (const [id, run] of [...timers]) { timers.delete(id); run(); } },
        dispose() { for (const effect of effects) effect.cleanup?.(); },
    };
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('stalled-head-then-switch', async () => {
    const player = await playerFixture();
    try {
        player.draw('first.mp4');
        assert.equal(player.requests.length, 1);
        const first = player.requests[0];
        player.expire();
        await flush();
        assert.equal(first.signal.aborted, true);
        const failed = player.draw('first.mp4');
        assert.match(failed.notice, /超时/);
        const retry = failed.controls.find(control => control.props.key === 'retry');
        assert.equal(retry.props['aria-label'], '重试');
        retry.props.onClick();
        assert.equal(player.requests.length, 2);
        const retried = player.requests[1];
        player.draw('second.mp4');
        assert.equal(retried.signal.aborted, true);
        assert.equal(player.requests.length, 3);
        player.requests[2].finish('second-edition');
        await flush();
        assert.match(player.video.src, /second\.mp4&version=second-edition$/);
        first.finish('stale-first-edition');
        retried.finish('stale-retry-edition');
        await flush();
        assert.match(player.video.src, /second\.mp4&version=second-edition$/);
        assert.equal(player.draw('second.mp4').notice, '正在加载视频…');
    } finally {
        player.dispose();
    }
});

test('unmute-restores-last-volume', async () => {
    const player = await playerFixture();
    const controls = path => Object.fromEntries(player.draw(path).controls.map(node => [node.props.key, node.props]));
    const change = (path, value) => controls(path).volume.onChange({ currentTarget: { value } });
    const toggle = path => controls(path).mute.onClick();
    try {
        controls('first.mp4');
        player.requests[0].finish('first');
        await flush();
        change('first.mp4', '0');
        toggle('first.mp4');
        assert.equal(player.video.volume, 0, 'no previous nonzero setting must not jump to 100%');
        change('first.mp4', '0.4');
        toggle('first.mp4');
        assert.equal(player.video.volume, 0.4);
        assert.equal(player.video.muted, true);
        toggle('first.mp4');
        assert.equal(player.video.volume, 0.4);
        assert.equal(player.video.muted, false);
        change('first.mp4', '0');
        controls('second.mp4');
        player.requests[1].finish('second');
        await flush();
        assert.equal(player.video.volume, 0);
        toggle('second.mp4');
        assert.equal(player.video.volume, 0.4);
        assert.equal(player.video.muted, false);
    } finally {
        player.dispose();
    }
});
