/**
 * /ready proves the speech clients start, without a call (TASK-3752, master2-new 2026-12-03).
 *
 * /health answers 200 even when the runtime identity cannot use speech, so a deploy could look
 * healthy while every call ended with `internal_error`. /ready runs one free, authenticated request
 * per speech client and answers 503 naming the failed check's error class.
 *
 *   1. Every check passes: 200 `{ready:true, checks:{tts:'ok', stt:'ok'}}`.
 *   2. One check fails: 503, that check named with its CLASS (gRPC name, HTTP status or class
 *      name), never the error's message; one log line per failed check.
 *   3. Cached 60 s, pass and fail: a second probe inside the window runs no check; after it, one
 *      run again. Concurrent probes share one run.
 *   4. A check that does not finish within its bound fails as `ReadyTimeout`, and /ready answers.
 *   5. /health is unchanged: 200, empty body, even when /ready would say 503.
 *   6. Through `selectSession`: the real wiring waits for the cascade, calls its `readyChecks`, and
 *      reports a cascade that failed to start as `CascadeUnavailable`; no backend named is 503.
 *   7. The probes themselves: synthesis is one GET `voices.list` with the ADC bearer and nothing
 *      synthesised; recognition is one `listRecognizers` page of one on the call's location.
 *
 * CONTROL: without `onReady` /ready is the 404 every unknown path gets, so case 1 is not passing on
 * a route that was always there.
 */

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';

import { createStreamServer } from '../src/server/streamServer.ts';
import type { StreamServer, StreamServerOptions } from '../src/server/streamServer.ts';
import { createReadiness, readyErrorClass, READY_CACHE_MS, ReadyTimeout } from '../src/server/ready.ts';
import type { ReadyCheck } from '../src/server/ready.ts';
import { noAgentSession, selectSession, SPEECH_DISABLED_REPORT } from '../src/server/main.ts';
import type { CascadeRuntime } from '../src/agent/cascade.ts';
import { probeTts, TtsUnavailable, TTS_VOICES_ENDPOINT } from '../src/speech/tts.ts';
import { speechStreamFactory } from '../src/speech/stt.ts';
import type { SpeechClientLike } from '../src/speech/stt.ts';

const servers: StreamServer[] = [];
after(async () => { for (const s of servers) await s.drain(0, 0); });

async function serve(overrides: Partial<StreamServerOptions>): Promise<number> {
    const stream = createStreamServer({
        apiBaseUrl: 'http://127.0.0.1:9',
        startCall: noAgentSession,
        log: () => {},
        ...overrides,
    });
    servers.push(stream);
    return stream.listen(0, '127.0.0.1');
}

/** A check that counts its runs and does what it is told. */
function counted(behaviour: () => Promise<void> = async () => {}): ReadyCheck & { runs: number } {
    const check = (async () => { check.runs += 1; await behaviour(); }) as unknown as ReadyCheck & { runs: number };
    check.runs = 0;
    return check;
}

class PermissionDeniedLike extends Error {
    readonly code = 7;
    constructor() {
        super('7 PERMISSION_DENIED: Permission speech.recognizers.list denied on projects/secret-project ya29.TOKEN');
    }
}

describe('/ready over HTTP', () => {
    it('every check passes: 200 {ready:true, checks}', async () => {
        const readiness = createReadiness({ tts: counted(), stt: counted() }, { log: () => {} });
        const port = await serve({ onReady: () => readiness.check() });
        const res = await fetch(`http://127.0.0.1:${port}/ready`);
        assert.equal(res.status, 200);
        assert.match(res.headers.get('content-type') ?? '', /application\/json/);
        assert.deepEqual(await res.json(), { ready: true, checks: { tts: 'ok', stt: 'ok' } });
    });

    it('one check fails: 503, that check named by class, no message text', async () => {
        const lines: string[] = [];
        const readiness = createReadiness({
            tts: counted(),
            stt: counted(async () => { throw new PermissionDeniedLike(); }),
        }, { log: (l) => lines.push(l) });
        const port = await serve({ onReady: () => readiness.check() });
        const res = await fetch(`http://127.0.0.1:${port}/ready`);
        assert.equal(res.status, 503);
        const text = await res.text();
        assert.deepEqual(JSON.parse(text), { ready: false, checks: { tts: 'ok', stt: 'PERMISSION_DENIED' } });
        assert.doesNotMatch(text, /secret-project|ya29|denied on/);
        assert.deepEqual(lines, ['ready_check_failed stt PERMISSION_DENIED']);
    });

    it('HEAD /ready carries the status and no body', async () => {
        const readiness = createReadiness({ tts: counted(async () => { throw new TtsUnavailable('HTTP 403', 403); }) }, { log: () => {} });
        const port = await serve({ onReady: () => readiness.check() });
        const res = await fetch(`http://127.0.0.1:${port}/ready`, { method: 'HEAD' });
        assert.equal(res.status, 503);
        assert.equal(await res.text(), '');
    });

    it('an onReady that rejects is a 503, never a hang', async () => {
        const port = await serve({ onReady: () => Promise.reject(new TypeError('boom')) });
        const res = await fetch(`http://127.0.0.1:${port}/ready`);
        assert.equal(res.status, 503);
        assert.deepEqual(await res.json(), { ready: false, checks: { ready: 'TypeError' } });
    });

    it('/health is unchanged: 200 with no body while /ready says 503', async () => {
        const readiness = createReadiness({ stt: counted(async () => { throw new PermissionDeniedLike(); }) }, { log: () => {} });
        const port = await serve({ onReady: () => readiness.check() });
        assert.equal((await fetch(`http://127.0.0.1:${port}/ready`)).status, 503);
        for (const path of ['/health', '/healthz']) {
            const res = await fetch(`http://127.0.0.1:${port}${path}`);
            assert.equal(res.status, 200, path);
            assert.equal(await res.text(), '', path);
        }
    });

    it('CONTROL: without onReady, /ready is the plain 404', async () => {
        const port = await serve({});
        const res = await fetch(`http://127.0.0.1:${port}/ready`);
        assert.equal(res.status, 404);
        assert.equal(await res.text(), '');
    });
});

describe('the readiness cache and bound', () => {
    it('a pass is reused for 60 s: the second probe runs no check', async () => {
        let t = 1_000;
        const tts = counted();
        const stt = counted();
        const readiness = createReadiness({ tts, stt }, { log: () => {}, now: () => t });
        assert.equal((await readiness.check()).ready, true);
        t += READY_CACHE_MS - 1;
        assert.equal((await readiness.check()).ready, true);
        assert.equal(tts.runs, 1);
        assert.equal(stt.runs, 1);
        t += 1;
        await readiness.check();
        assert.equal(tts.runs, 2, 'a result 60 s old is run again');
    });

    it('a failure is reused for 60 s too, and logged once', async () => {
        let t = 0;
        const lines: string[] = [];
        const stt = counted(async () => { throw new PermissionDeniedLike(); });
        const readiness = createReadiness({ stt }, { log: (l) => lines.push(l), now: () => t });
        await readiness.check();
        t += 30_000;
        const second = await readiness.check();
        assert.equal(second.ready, false);
        assert.equal(stt.runs, 1);
        assert.equal(lines.length, 1);
    });

    it('concurrent probes share one run', async () => {
        let release!: () => void;
        const gate = new Promise<void>((r) => { release = r; });
        const tts = counted(() => gate);
        const readiness = createReadiness({ tts }, { log: () => {} });
        const a = readiness.check();
        const b = readiness.check();
        release();
        assert.deepEqual(await a, await b);
        assert.equal(tts.runs, 1);
    });

    it('a check that outruns its bound fails as ReadyTimeout, and the answer comes', async () => {
        const lines: string[] = [];
        const readiness = createReadiness({
            tts: counted(),
            stt: counted(() => new Promise<void>(() => {})),
        }, { log: (l) => lines.push(l), timeoutMs: 50 });
        const port = await serve({ onReady: () => readiness.check() });
        const startedAt = Date.now();
        const res = await fetch(`http://127.0.0.1:${port}/ready`);
        assert.ok(Date.now() - startedAt < 2000, 'answered within the bound');
        assert.equal(res.status, 503);
        assert.deepEqual(await res.json(), { ready: false, checks: { tts: 'ok', stt: 'ReadyTimeout' } });
        assert.deepEqual(lines, ['ready_check_failed stt ReadyTimeout']);
    });

    it('no checks at all is not ready', async () => {
        assert.equal((await createReadiness({}, { log: () => {} }).check()).ready, false);
    });

    it('error classes: HTTP status, gRPC name, class name; never the message', () => {
        assert.equal(readyErrorClass(new TtsUnavailable('HTTP 403', 403)), 'HTTP_403');
        assert.equal(readyErrorClass(new PermissionDeniedLike()), 'PERMISSION_DENIED');
        assert.equal(readyErrorClass(Object.assign(new Error('x'), { code: 16 })), 'UNAUTHENTICATED');
        assert.equal(readyErrorClass(new ReadyTimeout()), 'ReadyTimeout');
        assert.equal(readyErrorClass(new TtsUnavailable('no response in 3000ms')), 'TtsUnavailable');
        assert.equal(readyErrorClass('a string with ya29.TOKEN'), 'string');
    });
});

/** A cascade runtime whose only real part is `readyChecks`. */
function fakeRuntime(readyChecks?: CascadeRuntime['readyChecks']): CascadeRuntime {
    const unused = () => { throw new Error('not used by /ready'); };
    return {
        tts: { synthesize: async () => Buffer.alloc(1), prerender: async () => {}, requests: 0 },
        speech: { recognizer: 'projects/p/locations/us/recognizers/_', open: unused },
        intents: { classify: unused } as unknown as CascadeRuntime['intents'],
        agentFor: unused,
        ...(readyChecks ? { readyChecks } : {}),
    };
}

const LIVE_ENV = { CREATORAIN_API_BASE_URL: 'http://127.0.0.1:9' } as NodeJS.ProcessEnv;

describe('/ready through selectSession', () => {
    it('runs the cascade\'s own checks and names the failed one', async () => {
        const calls: string[] = [];
        const session = selectSession(LIVE_ENV, {
            log: () => {},
            cascade: async () => fakeRuntime({
                tts: async () => { calls.push('tts'); throw new TtsUnavailable('HTTP 403', 403); },
                stt: async () => { calls.push('stt'); },
            }),
        });
        const report = await session.onReady!();
        assert.deepEqual(report, { ready: false, checks: { tts: 'HTTP_403', stt: 'ok' } });
        assert.deepEqual(calls.sort(), ['stt', 'tts']);
    });

    it('a cascade that failed to start is CascadeUnavailable on both checks', async () => {
        const session = selectSession(LIVE_ENV, { log: () => {}, cascade: () => Promise.reject(new Error('no ADC')) });
        assert.deepEqual(await session.onReady!(), { ready: false, checks: { tts: 'CascadeUnavailable', stt: 'CascadeUnavailable' } });
    });

    it('a runtime without readyChecks cannot pass', async () => {
        const session = selectSession(LIVE_ENV, { log: () => {}, cascade: async () => fakeRuntime() });
        assert.deepEqual(await session.onReady!(), { ready: false, checks: { tts: 'ReadyCheckMissing', stt: 'ReadyCheckMissing' } });
    });

    it('all passing is ready', async () => {
        const session = selectSession(LIVE_ENV, {
            log: () => {},
            cascade: async () => fakeRuntime({ tts: async () => {}, stt: async () => {} }),
        });
        assert.deepEqual(await session.onReady!(), { ready: true, checks: { tts: 'ok', stt: 'ok' } });
    });

    it('no backend named: no cascade, never ready', async () => {
        const session = selectSession({} as NodeJS.ProcessEnv);
        assert.deepEqual(await session.onReady!(), SPEECH_DISABLED_REPORT);
        assert.equal(SPEECH_DISABLED_REPORT.ready, false);
    });
});

describe('the probes', () => {
    it('synthesis: one GET voices.list with the ADC bearer, nothing synthesised', async () => {
        const seen: Array<{ url: string; init: RequestInit | undefined }> = [];
        const fetchImpl = (async (url: string, init?: RequestInit) => {
            seen.push({ url, init });
            return new Response('{"voices":[]}', { status: 200 });
        }) as unknown as typeof fetch;
        await probeTts({ tokens: { token: async () => 'tok' }, fetchImpl, timeoutMs: 1000 });
        assert.equal(seen.length, 1);
        assert.equal(seen[0]!.url, `${TTS_VOICES_ENDPOINT}?languageCode=en-US`);
        assert.equal(seen[0]!.init?.method, 'GET');
        assert.equal((seen[0]!.init?.headers as Record<string, string>).Authorization, 'Bearer tok');
        assert.equal(seen[0]!.init?.body, undefined);
    });

    it('synthesis: a refusal throws TtsUnavailable carrying the status', async () => {
        const fetchImpl = (async () => new Response('denied', { status: 403 })) as unknown as typeof fetch;
        await assert.rejects(
            probeTts({ tokens: { token: async () => 'tok' }, fetchImpl, timeoutMs: 1000 }),
            (error: unknown) => readyErrorClass(error) === 'HTTP_403',
        );
    });

    it('recognition: one listRecognizers, page of one, on the call\'s location; no stream', async () => {
        const seen: unknown[] = [];
        let streams = 0;
        const client: SpeechClientLike = {
            _streamingRecognize: () => { streams += 1; return {}; },
            listRecognizers: async (request, options) => { seen.push({ request, options }); return [[], null, {}]; },
        };
        const factory = speechStreamFactory(client, 'proj', 'us');
        assert.equal(factory.recognizer, 'projects/proj/locations/us/recognizers/_');
        await factory.probe!(1500);
        assert.deepEqual(seen, [{ request: { parent: 'projects/proj/locations/us', pageSize: 1 }, options: { autoPaginate: false, timeout: 1500 } }]);
        assert.equal(streams, 0, 'the probe opened a recognition stream');
    });

    it('recognition: a gRPC refusal surfaces as its status name', async () => {
        const client: SpeechClientLike = {
            _streamingRecognize: () => ({}),
            listRecognizers: async () => { throw new PermissionDeniedLike(); },
        };
        await assert.rejects(speechStreamFactory(client, 'proj').probe!(1000), (e: unknown) => readyErrorClass(e) === 'PERMISSION_DENIED');
    });
});
