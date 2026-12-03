/**
 * Text to speech: a finished backend sentence in, carrier-ready μ-law 8 kHz bytes out.
 *
 * REST `text:synthesize` over `fetch`, not an SDK: finished strings need no streaming synthesis,
 * and the repo holds its runtime dependencies to three (`CLAUDE.md`). Chirp 3 HD, MULAW at 8000 Hz,
 * so the bytes go to the line with no resampling in between.
 *
 * Every sentence is cached by sha256 of voice and text, and the disclosure is rendered before the
 * first word (`prerender`), so the sentence that must be heard first never waits on the network.
 *
 * 🔴 IT REFUSES, LOCALLY, BEFORE ANY REQUEST:
 *   - an empty or blank sentence (CORE-A16's other half: silence handed to synthesis is a bug
 *     upstream, never something to paper over with a placeholder);
 *   - input over Google's 5,000-byte cap (CS-04). The refusal is a `TtsRefused` with a reason, so
 *     the caller ends the call cleanly instead of finding out from a 400 mid-sentence.
 */

import { createHash } from 'node:crypto';
import type { TokenSource } from '../google/adc.ts';
import { TTS } from '../tuning/cascadeDefaults.ts';

export const TTS_ENDPOINT = 'https://texttospeech.googleapis.com/v1/text:synthesize';
export const TTS_ORIGIN = 'https://texttospeech.googleapis.com/';

export type TtsRefusalReason = 'empty' | 'too_long';

export class TtsRefused extends Error {
    readonly reason: TtsRefusalReason;

    constructor(reason: TtsRefusalReason, detail: string) {
        super(`tts refused (${reason}): ${detail}`);
        this.name = 'TtsRefused';
        this.reason = reason;
    }
}

export class TtsUnavailable extends Error {
    /** The HTTP status Google answered with, when it answered. /ready reports it as `HTTP_<status>`. */
    readonly status: number | undefined;

    constructor(detail: string, status?: number) {
        super(`tts unavailable: ${detail}`);
        this.name = 'TtsUnavailable';
        this.status = status;
    }
}

export interface TtsOptions {
    tokens: Pick<TokenSource, 'token'>;
    fetchImpl?: typeof fetch;
    voice?: string;
    timeoutMs?: number;
    maxInputBytes?: number;
    cacheEntries?: number;
}

export interface Tts {
    /** μ-law 8 kHz mono bytes for one finished sentence. */
    synthesize(text: string): Promise<Buffer>;
    /** Render ahead of time, so the first sentence of a call is already in the cache. */
    prerender(texts: readonly string[]): Promise<void>;
    /** For tests and the soak: how many requests actually left the process. */
    readonly requests: number;
}

/** Throws `TtsRefused` for input Google would refuse. Exported for the guard's own test. */
export function checkSynthesisInput(text: string, maxInputBytes: number = TTS.maxInputBytes): void {
    if (typeof text !== 'string' || text.trim() === '') {
        throw new TtsRefused('empty', 'a blank sentence reached synthesis');
    }
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > maxInputBytes) {
        throw new TtsRefused('too_long', `${bytes} bytes is over the ${maxInputBytes}-byte request cap`);
    }
}

/**
 * Google returns MULAW wrapped in a WAV container. The line wants raw μ-law, and a 44-byte header
 * played as audio is an audible click before every sentence, so the `data` chunk is unwrapped.
 */
export function unwrapWav(audio: Buffer): Buffer {
    if (audio.length < 12 || audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 12) !== 'WAVE') {
        return audio;
    }
    let at = 12;
    while (at + 8 <= audio.length) {
        const id = audio.toString('ascii', at, at + 4);
        const size = audio.readUInt32LE(at + 4);
        if (id === 'data') return audio.subarray(at + 8, Math.min(audio.length, at + 8 + size));
        at += 8 + size + (size % 2);
    }
    throw new TtsUnavailable('a WAV response with no data chunk');
}

/**
 * How long one synthesis request may take, headers and body together: `TTS.timeoutMs` for a short
 * sentence, more for a long one (`TTS.timeoutPerCharMs`), and never more than `TTS.timeoutMaxMs`.
 * A long script under a flat ceiling never renders at all. An uncapped ceiling leaves a long
 * mid-call sentence silent for up to a minute before it fails.
 */
export function synthesisCeilingMs(text: string, floorMs: number = TTS.timeoutMs): number {
    const grown = Math.max(floorMs, Math.round(TTS.timeoutBaseMs + TTS.timeoutPerCharMs * text.length));
    return Math.min(TTS.timeoutMaxMs, grown);
}

export function createTts(options: TtsOptions): Tts {
    const voice = options.voice ?? TTS.voice;
    const doFetch = options.fetchImpl ?? fetch;
    const timeoutMs = options.timeoutMs ?? TTS.timeoutMs;
    const maxInputBytes = options.maxInputBytes ?? TTS.maxInputBytes;
    const cacheEntries = options.cacheEntries ?? TTS.cacheEntries;
    const cache = new Map<string, Promise<Buffer>>();
    let requests = 0;

    const keyOf = (text: string) => createHash('sha256').update(`${voice}\n${text}`).digest('hex');

    async function request(text: string): Promise<Buffer> {
        const ceiling = synthesisCeilingMs(text, timeoutMs);
        const token = await options.tokens.token();
        // One deadline covers the headers and the body. The abort also cancels a body still
        // streaming; the race ends the wait even when the body ignores the signal.
        const controller = new AbortController();
        const timedOut = new Promise<never>((_, reject) => {
            controller.signal.addEventListener('abort', () => reject(new TtsUnavailable(`no response in ${ceiling}ms`)), { once: true });
        });
        timedOut.catch(() => {});
        const timer = setTimeout(() => controller.abort(), ceiling);
        let payload: { audioContent?: unknown } | null;
        try {
            let response: Response;
            try {
                requests++;
                response = await doFetch(TTS_ENDPOINT, {
                    method: 'POST',
                    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        input: { text },
                        voice: { languageCode: TTS.languageCode, name: voice },
                        audioConfig: { audioEncoding: 'MULAW', sampleRateHertz: TTS.sampleRateHertz },
                    }),
                    signal: controller.signal,
                });
            } catch (error) {
                const detail = (error as Error)?.name === 'AbortError'
                    ? `no response in ${ceiling}ms`
                    : String((error as Error)?.message ?? error);
                throw new TtsUnavailable(detail);
            }
            if (!response.ok) throw new TtsUnavailable(`HTTP ${response.status}`, response.status);
            const body = response.json().catch(() => null) as Promise<{ audioContent?: unknown } | null>;
            payload = await Promise.race([body, timedOut]);
        } finally {
            clearTimeout(timer);
        }
        if (typeof payload?.audioContent !== 'string' || payload.audioContent === '') {
            throw new TtsUnavailable('a response with no audio');
        }
        const audio = unwrapWav(Buffer.from(payload.audioContent, 'base64'));
        if (audio.length === 0) throw new TtsUnavailable('a response with empty audio');
        return audio;
    }

    async function synthesize(text: string): Promise<Buffer> {
        checkSynthesisInput(text, maxInputBytes);
        const key = keyOf(text);
        const hit = cache.get(key);
        if (hit) return hit;
        const pending = request(text);
        cache.set(key, pending);
        // A failure is not cached: the next call for the same sentence tries again.
        pending.catch(() => cache.delete(key));
        while (cache.size > cacheEntries) {
            const oldest = cache.keys().next().value;
            if (oldest === undefined) break;
            cache.delete(oldest);
        }
        return pending;
    }

    return {
        synthesize,
        async prerender(texts: readonly string[]): Promise<void> {
            await Promise.all(texts.map((t) => synthesize(t)));
        },
        get requests() {
            return requests;
        },
    };
}

export const TTS_VOICES_ENDPOINT = 'https://texttospeech.googleapis.com/v1/voices';

/**
 * /ready's synthesis check: one authenticated `voices.list` for the pinned language, with the same
 * ADC token synthesis uses. Google does not charge for it, it synthesises nothing, and it fails
 * the way synthesis would when the runtime identity cannot use the API (no token, the API off,
 * a refused project). The body is discarded unread. Throws `TtsUnavailable` with the status.
 */
export async function probeTts(options: {
    tokens: Pick<TokenSource, 'token'>;
    fetchImpl?: typeof fetch;
    timeoutMs: number;
    languageCode?: string;
}): Promise<void> {
    const doFetch = options.fetchImpl ?? fetch;
    const token = await options.tokens.token();
    const url = `${TTS_VOICES_ENDPOINT}?languageCode=${encodeURIComponent(options.languageCode ?? TTS.languageCode)}`;
    const response = await doFetch(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(options.timeoutMs),
    });
    await response.body?.cancel().catch(() => {});
    if (!response.ok) throw new TtsUnavailable(`HTTP ${response.status}`, response.status);
}

/** How long a preconnect may take before it is given up: it is an optimisation, never a gate. */
export const PRECONNECT_TIMEOUT_MS = 3000;

/**
 * One unauthenticated HEAD per Google origin, status ignored (PERF-A): the TLS session it leaves
 * in the fetch pool is the point, and the next request to that origin reuses it, so the first
 * call's disclosure and first intent do not pay the handshake. No token is sent. Never throws.
 */
export async function preconnect(
    origins: readonly string[],
    fetchImpl?: typeof fetch,
    timeoutMs: number = PRECONNECT_TIMEOUT_MS,
): Promise<void> {
    const doFetch = fetchImpl ?? fetch;
    await Promise.all(origins.map(async (origin) => {
        if (!/^https:\/\/[a-z0-9.-]+\.googleapis\.com\/$/.test(origin)) return;
        try {
            const response = await doFetch(origin, { method: 'HEAD', signal: AbortSignal.timeout(timeoutMs) });
            await response.body?.cancel();
        } catch {
            // A failed handshake here is paid again by the first real request, which reports it.
        }
    }));
}
