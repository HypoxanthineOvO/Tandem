/** Adapted from zemul/dsh-video-preview (MIT), commit 3e51dc73fe4de33e65475fd457bc2608f5dce3bd. */
import { open, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, extname, isAbsolute, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
export const name = 'dsh-video-preview';
export const inject = ['webServer', 'connection', 'sessions', 'workingDirectory', 'sessionQuery'];
const VIDEO_TYPES = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.ogv': 'video/ogg',
    '.ogg': 'video/ogg',
    '.mov': 'video/quicktime',
    '.qt': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.avi': 'video/x-msvideo',
    '.wmv': 'video/x-ms-wmv',
    '.flv': 'video/x-flv',
    '.m2ts': 'video/mp2t',
    '.mpeg': 'video/mpeg',
    '.mpg': 'video/mpeg',
    '.3gp': 'video/3gpp',
    '.3g2': 'video/3gpp2',
};
class RouteError extends Error {
    constructor(status, code) { super(code); this.status = status; this.code = code; }
}
// Avoid precedence/platform ambiguities: containment is separator aware.
function contained(base, path) { const part = relative(base, path); return part === '' || (part !== '..' && !part.startsWith('../') && !part.startsWith('..\\') && !isAbsolute(part)); }
function header(req, key) { return typeof req.headers[key] === 'string' ? req.headers[key] : undefined; }
export function parseRange(raw, size) {
    if (raw === undefined)
        return null;
    // Multiple ranges and malformed syntax are deliberately ignored (200), never
    // silently return only the first range or construct negative stream offsets.
    const match = /^bytes=(\d*)-(\d*)$/i.exec(raw.trim());
    if (!match || (!match[1] && !match[2]))
        return null;
    const start = match[1] ? Number(match[1]) : null;
    const end = match[2] ? Number(match[2]) : null;
    if ((start !== null && !Number.isSafeInteger(start)) || (end !== null && !Number.isSafeInteger(end)))
        return null;
    if (size === 0 || (start === null && end === 0) || (start !== null && start >= size) || (start !== null && end !== null && end < start))
        return { unsatisfiable: true };
    return start === null ? { start: Math.max(0, size - end), end: size - 1 } : { start, end: end === null ? size - 1 : Math.min(end, size - 1) };
}
async function sessionDirectory(ctx, id, memo) {
    const live = ctx.sessions.get(id);
    if (live) {
        const cwd = ctx.get('workingDirectory')?.get(live) ?? live.header.cwd;
        if (typeof cwd === 'string' && isAbsolute(cwd))
            return cwd;
        throw new RouteError(403, 'workspace-unavailable');
    }
    const query = ctx.get('sessionQuery');
    if (!query)
        throw new RouteError(404, 'session-not-found');
    let observation;
    try {
        const persistence = ctx.get('sessionPersistence');
        const stored = await persistence?.stat(id);
        const attached = ctx.sessions.get(id);
        if (attached) {
            const cwd = ctx.get('workingDirectory')?.get(attached) ?? attached.header.cwd;
            if (typeof cwd === 'string' && isAbsolute(cwd))
                return cwd;
            throw new RouteError(403, 'workspace-unavailable');
        }
        const identity = ctx.get('sessionPersistence')?.identity === persistence?.identity ? persistence?.identity : undefined;
        if (stored && identity !== undefined && memo.cut?.id === id && memo.cut.identity === identity && memo.cut.revision === stored.revision)
            return memo.cut.cwd;
        if (stored?.eventCount !== undefined && stored.formatStatus !== 'migration-required' && identity !== undefined) {
            const cached = ctx.get('sessionProjectionCache')?.exactSnapshot?.(stored.header, identity, stored.revision, ['workingDirectory']);
            const cwd = stored.eventCount === 0 ? stored.header.cwd
                : cached?.asOfSeq === stored.eventCount - 1 ? cached.values.workingDirectory ?? stored.header.cwd : undefined;
            if (typeof cwd === 'string' && isAbsolute(cwd))
                return cwd;
        }
        observation = await query.observeSession(id, { projectionKeys: ['workingDirectory'], retainCache: false });
        const cwd = observation.projections?.values.workingDirectory ?? observation.header.cwd;
        if (typeof cwd !== 'string' || !isAbsolute(cwd))
            throw new RouteError(403, 'workspace-unavailable');
        if (identity !== undefined && ctx.get('sessionPersistence')?.identity === identity && stored !== undefined && stored.revision === observation.revision)
            memo.cut = { id, identity, revision: stored.revision, cwd };
        return cwd;
    }
    catch (error) {
        if (error instanceof RouteError)
            throw error;
        throw new RouteError(404, 'session-not-found');
    }
    finally {
        observation?.[Symbol.dispose]();
    }
}
async function permittedFile(ctx, id, raw, memo) {
    if (raw.includes('\0'))
        throw new RouteError(400, 'invalid-path');
    const cwd = await sessionDirectory(ctx, id, memo);
    const processPath = resolve(cwd, raw);
    if (!contained(cwd, processPath))
        throw new RouteError(403, 'outside-workspace');
    const base = await realpath(cwd), path = await realpath(processPath);
    if (!contained(base, path))
        throw new RouteError(403, 'outside-workspace');
    if (!VIDEO_TYPES[extname(path).toLowerCase()])
        throw new RouteError(415, 'unsupported-file-type');
    const before = await stat(path);
    // Open only a regular descriptor and compare identity after opening. Symlink
    // replacement at the final component fails; ancestor swaps are detected by
    // re-resolving and comparing inode/device against this descriptor.
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const info = await file.stat();
        const afterPath = await realpath(path), after = await stat(afterPath);
        if (!contained(base, afterPath) || !info.isFile() || before.dev !== info.dev || before.ino !== info.ino || after.dev !== info.dev || after.ino !== info.ino)
            throw new RouteError(409, 'file-changed');
        if (info.size === 0)
            throw new RouteError(422, 'empty-video');
        return { file, info, path };
    }
    catch (error) {
        await file.close();
        throw error;
    }
}
function failure(res, error) {
    if (res.headersSent) {
        res.destroy();
        return;
    }
    const status = error instanceof RouteError ? error.status : (error?.code === 'ENOENT' ? 404 : error?.code === 'EACCES' || error?.code === 'EPERM' || String(error?.code).includes('DENIED') ? 403 : 500);
    const code = error instanceof RouteError ? error.code : status === 404 ? 'file-unavailable' : status === 403 ? 'access-denied' : 'preview-unavailable';
    const body = JSON.stringify({ ok: false, error: { code, message: code } });
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }).end(body);
}
export function apply(ctx) {
    const cwdMemo = {};
    ctx.effect(() => ctx.webServer.register({ kind: 'exact', path: '/video', handler: async (req, res) => {
            const rejection = ctx.connection.requestRejection(req);
            if (rejection !== undefined) {
                res.writeHead(rejection).end();
                return;
            }
            if (req.method !== 'GET' && req.method !== 'HEAD') {
                res.writeHead(405, { allow: 'GET, HEAD' }).end();
                return;
            }
            let file, stream;
            const cancelled = () => {
                stream?.destroy();
                if (!stream)
                    void file?.close().catch(() => { });
            };
            req.once('aborted', cancelled);
            res.once('close', cancelled);
            try {
                const url = new URL(req.url ?? '/', 'http://internal');
                const id = url.searchParams.get('sessionId'), raw = url.searchParams.get('path');
                if (!id || !raw || id.length > 256 || raw.length > 16384)
                    throw new RouteError(400, 'invalid-request');
                const opened = await permittedFile(ctx, id, raw, cwdMemo);
                file = opened.file;
                if (req.aborted || res.destroyed)
                    return;
                const { info, path } = opened;
                const etag = '"' + info.dev.toString(16) + '-' + info.ino.toString(16) + '-' + info.size.toString(16) + '-' + Math.trunc(info.mtimeMs * 1000).toString(16) + '-' + Math.trunc(info.ctimeMs * 1000).toString(16) + '"';
                const version = url.searchParams.get('version');
                if (version !== null && version !== etag) throw new RouteError(409, 'video-version-changed');
                const lastModified = new Date(Math.floor(info.mtimeMs / 1000) * 1000).toUTCString();
                const headers = { 'content-type': VIDEO_TYPES[extname(path).toLowerCase()], 'accept-ranges': 'bytes', 'cache-control': version !== null && req.method === 'GET' ? 'private, max-age=3600' : 'private, no-store', vary: 'Cookie, Origin, Sec-Fetch-Site', 'cross-origin-resource-policy': 'same-origin', 'x-content-type-options': 'nosniff', etag, 'last-modified': lastModified };
                if (url.searchParams.get('download') === '1')
                    headers['content-disposition'] = "attachment; filename*=UTF-8''" + encodeURIComponent(basename(path)).replace(/'/g, '%27');
                const ifRange = header(req, 'if-range');
                const matches = ifRange === undefined || ifRange === etag || (!ifRange.startsWith('"') && !ifRange.startsWith('W/') && Number.isFinite(Date.parse(ifRange)) && Math.floor(info.mtimeMs / 1000) * 1000 <= Date.parse(ifRange));
                const range = req.method === 'GET' && matches ? parseRange(header(req, 'range'), info.size) : null;
                if (range?.unsatisfiable) {
                    res.writeHead(416, { ...headers, 'content-range': 'bytes */' + info.size, 'content-length': '0' }).end();
                    return;
                }
                const start = range?.start ?? 0, end = range?.end ?? info.size - 1;
                if (range)
                    headers['content-range'] = `bytes ${start}-${end}/${info.size}`;
                headers['content-length'] = String(end - start + 1);
                res.writeHead(range ? 206 : 200, headers);
                if (req.method === 'HEAD') {
                    res.end();
                    return;
                }
                stream = file.createReadStream({ start, end, autoClose: false });
                await pipeline(stream, res);
            }
            catch (error) {
                if (!res.destroyed)
                    failure(res, error);
            }
            finally {
                req.off('aborted', cancelled);
                res.off('close', cancelled);
                await file?.close().catch(() => { });
            }
        } }), 'dsh-video-preview: authenticated streaming route');
}
