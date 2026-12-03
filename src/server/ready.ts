/**
 * READINESS: does the speech this process would use on a call start, proved without a call.
 *
 * /health answers 200 whether or not the speech clients can start (it must: Cloud Run's startup
 * check and the backend's warm ping read it). So a deploy whose runtime account lacks
 * `roles/speech.client` looked healthy while every call would end with `internal_error`. `GET
 * /ready` runs one cheap, authenticated, no-charge request per speech client and answers 200 only
 * when every one of them succeeds (master2-new ruling, 2026-12-03, TASK-3752).
 *
 * 🔴 WHAT A PROBE MAY DO. Each check is a read the Google bill does not charge for (synthesis:
 * `voices.list`; recognition: `listRecognizers`, one page of one). No call session, no caller
 * audio, no synthesis, no recognition stream, no secret. Each check is bounded by
 * `READY_CHECK_TIMEOUT_MS`, and a check that does not finish in time fails as `ReadyTimeout`.
 *
 * 🔴 ONE RUN PER MINUTE. A result, pass or fail, is kept `READY_CACHE_MS`, and probes that arrive
 * while a run is in flight share it. A probe loop therefore costs one run a minute per instance.
 *
 * 🔴 CLASSES, NEVER MESSAGES. A failed check reports and logs an error CLASS: a gRPC status name
 * (`PERMISSION_DENIED`), an HTTP status (`HTTP_403`) or the error's class name. Never the message,
 * which can carry a project id, a URL or a token fragment, and never a stack.
 */

import { READY_CACHE_MS, READY_CHECK_TIMEOUT_MS } from '../tuning/liveDefaults.ts';

/** One readiness check. `timeoutMs` is handed down so the request under it can be cut too. */
export type ReadyCheck = (timeoutMs: number) => Promise<void>;

export interface ReadyReport {
    ready: boolean;
    /** Each check's name: `'ok'`, or the class of the error that failed it. */
    checks: Record<string, string>;
}

export interface Readiness {
    /** The cached report if it is under `READY_CACHE_MS` old, else a fresh run. Never rejects. */
    check(): Promise<ReadyReport>;
}

export interface ReadinessOptions {
    log?: (line: string) => void;
    timeoutMs?: number;
    cacheMs?: number;
    /** Milliseconds. Injected so the cache window is testable. */
    now?: () => number;
}

/** The bound and the cache window live with every other timing (test/hardening.test.ts CORE-A7). */
export { READY_CACHE_MS, READY_CHECK_TIMEOUT_MS };

export class ReadyTimeout extends Error {
    constructor() {
        super('readiness check timed out');
        this.name = 'ReadyTimeout';
    }
}

/** gRPC status codes by number (grpc/status.h). `@google-cloud/speech` errors carry `code`. */
const GRPC_CODES: readonly string[] = [
    'OK', 'CANCELLED', 'UNKNOWN', 'INVALID_ARGUMENT', 'DEADLINE_EXCEEDED', 'NOT_FOUND',
    'ALREADY_EXISTS', 'PERMISSION_DENIED', 'RESOURCE_EXHAUSTED', 'FAILED_PRECONDITION', 'ABORTED',
    'OUT_OF_RANGE', 'UNIMPLEMENTED', 'INTERNAL', 'UNAVAILABLE', 'DATA_LOSS', 'UNAUTHENTICATED',
];

/** The class of a failure, safe to log and to return: never the message. */
export function readyErrorClass(error: unknown): string {
    const status = (error as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599) return `HTTP_${status}`;
    const code = (error as { code?: unknown } | null)?.code;
    if (typeof code === 'number' && Number.isInteger(code) && GRPC_CODES[code]) return GRPC_CODES[code]!;
    if (error instanceof Error) return /^[A-Za-z_$][\w$]*$/.test(error.name) ? error.name : 'Error';
    return typeof error;
}

export function createReadiness(checks: Readonly<Record<string, ReadyCheck>>, options: ReadinessOptions = {}): Readiness {
    const log = options.log ?? ((line: string) => { process.stderr.write(`${line}\n`); });
    const timeoutMs = options.timeoutMs ?? READY_CHECK_TIMEOUT_MS;
    const cacheMs = options.cacheMs ?? READY_CACHE_MS;
    const now = options.now ?? (() => Date.now());
    let cached: { report: ReadyReport; at: number } | null = null;
    let running: Promise<ReadyReport> | null = null;

    async function runOne(name: string, check: ReadyCheck): Promise<[string, string]> {
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ReadyTimeout()), timeoutMs); });
        late.catch(() => {});
        try {
            await Promise.race([Promise.resolve().then(() => check(timeoutMs)), late]);
            return [name, 'ok'];
        } catch (error) {
            const cls = readyErrorClass(error);
            log(`ready_check_failed ${name} ${cls}`);
            return [name, cls];
        } finally {
            clearTimeout(timer);
        }
    }

    async function run(): Promise<ReadyReport> {
        const results = await Promise.all(Object.entries(checks).map(([name, check]) => runOne(name, check)));
        const report: ReadyReport = {
            ready: results.length > 0 && results.every(([, outcome]) => outcome === 'ok'),
            checks: Object.fromEntries(results),
        };
        cached = { report, at: now() };
        return report;
    }

    return {
        check(): Promise<ReadyReport> {
            if (cached && now() - cached.at < cacheMs) return Promise.resolve(cached.report);
            running ??= run().finally(() => { running = null; });
            return running;
        },
    };
}
