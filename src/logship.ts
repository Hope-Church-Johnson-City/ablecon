// Sends Ablecon's log lines to a Loki log server (Grafana Loki's push API, POST /loki/api/v1/push), so a
// problem at a service can be looked into afterwards. What is logged is in src/logevents.ts.
//
// Nothing here may ever hold up Live: log() only puts a line in a list and never throws; one request at a
// time sends them in the background, with a short timeout; when the server is away the lines wait (the
// oldest are dropped past a limit) and it tries less and less often. Its own problems are only shown in
// Settings, never logged, so a failed send can't feed itself.
//
// Off until an address is given in Settings (loki.json next to the setlist, or ABLECON_LOKI_URL). The
// address isn't in the code: this repo is public.

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { APP_VERSION } from './version.ts';

export type LogLevel = 'info' | 'warn' | 'error';
export type LogFields = Record<string, string | number | boolean | null | undefined>;
export type Log = (level: LogLevel, event: string, msg: string, fields?: LogFields) => void;

interface Entry {
  ts: string; // nanoseconds since 1970, as Loki wants it
  level: LogLevel;
  line: string; // JSON, with the version of the Ablecon that wrote it
}

export interface LogStatus {
  url: string | null;
  state: 'off' | 'trying' | 'ok' | 'waiting';
  message: string | null; // why lines are waiting
}

const MAX_TEXT = 6000; // one text in a line (a stack trace)
// Loki takes lines up to 256 KB and 30 days old. Past that they're left out, so they can't hold up the others.
const MAX_LINE = 64 * 1024;
const MAX_AGE_MS = 29 * 24 * 60 * 60_000;

// ---- what never leaves this Mac -------------------------------------------------------------------

const HOME = os.homedir();

/** Text with keys, sign-ins and email addresses taken out, and home folders shortened to ~. */
export function redact(text: string): string {
  let t = text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text;
  if (HOME.length > 1) t = t.split(HOME).join('~');
  return t
    .replace(/\/Users\/(?!Shared\b)[^/\s"'`):]+/g, '~')
    .replace(/\b(?:shp_|sk-|gh[pousr]_|github_pat_|xox[a-z]-)[\w-]+/g, '[key]')
    .replace(/\b(authorization|x-api-key|cookie)(["']?\s*[:=]\s*["']?)[^\r\n"']+/gi, '$1$2[key]')
    .replace(/\bbearer\s+[\w.~+/=-]{6,}/gi, 'Bearer [key]')
    .replace(/\b(api[-_]?key|access[-_]?token|token|password|passwd|secret)(["']?\s*[:=]\s*["']?)[^\s"'&,;]+/gi, '$1$2[key]')
    .replace(/(\/\/)[^/\s@]+@/g, '$1[key]@')
    .replace(/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+/g, '[email]');
}

// ---- the address -----------------------------------------------------------------------------------

export const lokiFile = (setlistPath: string) => path.join(path.dirname(setlistPath), 'loki.json');

/** "10.0.0.5:3100" or a whole push address → "http://10.0.0.5:3100". */
export function lokiAddress(text: string): string {
  const said = text.trim();
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(said) ? said : `http://${said}`);
  } catch {
    throw new Error('That isn\'t an address. Write it like 192.168.1.20:3100');
  }
  if (!/^https?:$/.test(url.protocol)) throw new Error('The log server\'s address starts with http:// or https://');
  if (url.username || url.password) throw new Error('Leave the name and password out of the address');
  return `${url.origin}${url.pathname.replace(/\/loki\/api\/v1\/push\/?$/, '').replace(/\/+$/, '')}`;
}

async function loadAddress(file: string): Promise<string | null> {
  try {
    const { url } = JSON.parse(await readFile(file, 'utf8')) as { url?: unknown };
    return typeof url === 'string' && url.trim() ? lokiAddress(url) : null;
  } catch {
    return null;
  }
}

// ---- sending ---------------------------------------------------------------------------------------

export interface LogShipperOptions {
  file: string; // loki.json; lines not sent when Ablecon quits are kept next to it
  envUrl?: string | null; // ABLECON_LOKI_URL: used instead of the saved address
  onStatus?: () => void;
  fetchFn?: typeof fetch;
  // For the tests:
  flushMs?: number;
  timeoutMs?: number;
  retryMs?: number;
  maxRetryMs?: number;
  maxLines?: number;
  maxBytes?: number;
}

const size = (e: Entry) => Buffer.byteLength(e.line);

const BATCH_LINES = 250;
const BATCH_BYTES = 256 * 1024;
const REPEAT_MS = 30_000; // the same problem again within this time is counted, not sent again

export class LogShipper {
  private readonly opts: Required<Omit<LogShipperOptions, 'envUrl' | 'file'>> & { file: string; envUrl: string | null };
  private readonly host = os.hostname().split('.')[0]; // without the network's part, which changes with the network
  private url: string | null = null;
  private waiting: Entry[] = [];
  private bytes = 0;
  private lost = 0; // dropped because too many were waiting, or Loki didn't take them
  private lastTs = 0n;
  private timer: NodeJS.Timeout | null = null;
  private sending: Promise<void> | null = null;
  private failures = 0;
  private closed = false;
  private kept = false; // there are lines in loki-unsent.json
  private seen = new Map<string, { at: number; again: number }>();
  status: LogStatus = { url: null, state: 'off', message: null };

  constructor(opts: LogShipperOptions) {
    this.opts = {
      onStatus: () => {}, fetchFn: fetch, flushMs: 2000, timeoutMs: 5000, retryMs: 5000, maxRetryMs: 5 * 60_000,
      maxLines: 3000, maxBytes: 1024 * 1024, ...opts, envUrl: opts.envUrl ?? null,
    };
  }

  private get unsentFile(): string {
    return path.join(path.dirname(this.opts.file), 'loki-unsent.json');
  }

  /** Reads the saved address, and the lines that weren't sent when Ablecon last quit. */
  async start(): Promise<void> {
    let url: string | null = null;
    try {
      url = this.opts.envUrl ? lokiAddress(this.opts.envUrl) : null;
    } catch { /* a wrong ABLECON_LOKI_URL is the same as none */ }
    this.url = url ?? (await loadAddress(this.opts.file));
    if (!this.url) return;
    try {
      const kept = JSON.parse(readFileSync(this.unsentFile, 'utf8')) as Entry[];
      this.kept = true;
      for (const e of kept) if (/^\d+$/.test(e.ts) && typeof e.line === 'string' && ['info', 'warn', 'error'].includes(e.level)) this.add(e);
    } catch { /* none kept */ }
    this.setStatus('trying');
    this.schedule(this.opts.flushMs);
  }

  /** Use another address (checked by sending to it), or null to send nothing. */
  async setAddress(text: string | null): Promise<void> {
    let url: string | null;
    try {
      url = text?.trim() ? lokiAddress(text) : null;
    } catch (err) {
      this.opts.onStatus(); // the page shows the saved address's state again
      throw err;
    }
    await mkdir(path.dirname(this.opts.file), { recursive: true });
    await writeFile(this.opts.file, `${JSON.stringify(url ? { url } : {}, null, 2)}\n`, { mode: 0o600 });
    this.url = url;
    this.failures = 0;
    if (!url) {
      this.waiting = [];
      this.bytes = 0;
      this.lost = 0;
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      rmSync(this.unsentFile, { force: true });
      this.setStatus('off');
      return;
    }
    this.setStatus('trying');
    this.log('info', 'log.on', 'Ablecon sends its log to this server');
    this.schedule(0);
  }

  /** Adds a line. Only puts it in the list: safe to call from anywhere, at any moment. */
  log: Log = (level, event, msg, fields = {}) => {
    if (!this.url || this.closed) return;
    try {
      const text = redact(String(msg));
      const now = Date.now();
      let repeated = 0;
      if (level !== 'info') {
        // The same problem over and over (an error on every tick) is one line, then a count.
        const key = `${event}|${text}`;
        const before = this.seen.get(key);
        if (before && now - before.at < REPEAT_MS) {
          before.again++;
          return;
        }
        repeated = before?.again ?? 0;
        if (this.seen.size > 200) this.seen.clear();
        this.seen.set(key, { at: now, again: 0 });
      }
      const more: LogFields = {};
      for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null) more[k] = typeof v === 'string' ? redact(v) : v;
      this.push(level, JSON.stringify({ msg: text, event, version: APP_VERSION, ...more, ...(repeated ? { repeated } : {}) }));
      this.schedule(this.opts.flushMs);
    } catch { /* a line that can't be written is left out */ }
  };

  private push(level: LogLevel, line: string): void {
    // Each line gets its own nanosecond, so they stay in order.
    const ms = BigInt(Date.now()) * 1_000_000n;
    this.lastTs = ms > this.lastTs ? ms : this.lastTs + 1n;
    this.add({ ts: String(this.lastTs), level, line });
  }

  private add(e: Entry): void {
    if (size(e) > MAX_LINE) {
      this.lost++;
      return;
    }
    this.waiting.push(e);
    this.bytes += size(e);
    while (this.waiting.length > this.opts.maxLines || (this.bytes > this.opts.maxBytes && this.waiting.length > 1)) {
      this.bytes -= size(this.waiting.shift()!);
      this.lost++;
    }
  }

  /** Lines that waited so long that Loki wouldn't take them any more. */
  private dropOld(): void {
    const oldest = BigInt(Date.now() - MAX_AGE_MS) * 1_000_000n;
    const fresh = this.waiting.filter((e) => BigInt(e.ts) > oldest);
    if (fresh.length === this.waiting.length) return;
    this.lost += this.waiting.length - fresh.length;
    this.waiting = fresh;
    this.bytes = fresh.reduce((n, e) => n + size(e), 0);
  }

  private setStatus(state: LogStatus['state'], message: string | null = null): void {
    const was = this.status;
    this.status = { url: this.url, state, message };
    if (was.url !== this.url || was.state !== state || was.message !== message) this.opts.onStatus();
  }

  /** Send in `ms`, unless a send is already planned or under way. */
  private schedule(ms: number): void {
    if (this.closed || this.sending) return;
    if (this.timer) {
      if (ms > 0) return; // 0: now, e.g. after a new address
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.sending = this.sendBatch().catch(() => {}).finally(() => {
        this.sending = null;
        if (!this.url || !this.waiting.length) return;
        const { flushMs, retryMs, maxRetryMs } = this.opts;
        this.schedule(this.failures ? Math.min(maxRetryMs, retryMs * 2 ** Math.min(this.failures - 1, 20))
          : this.waiting.length >= BATCH_LINES ? Math.min(50, flushMs) : flushMs);
      });
    }, ms);
    this.timer.unref?.();
  }

  /** One request with the oldest lines. They leave the list only once Loki has them (or refuses them for good). */
  private async sendBatch(): Promise<void> {
    const url = this.url;
    this.dropOld();
    if (!url || !this.waiting.length) return;
    const batch: Entry[] = [];
    let total = 0;
    for (const e of this.waiting) {
      if (batch.length && (batch.length >= BATCH_LINES || total + size(e) > BATCH_BYTES)) break;
      batch.push(e);
      total += size(e);
    }
    const streams = new Map<string, { stream: Record<string, string>; values: Array<[string, string]> }>();
    for (const e of batch) {
      // Few labels with few values (Loki's own advice); versions, songs and everything else are in the line.
      if (!streams.has(e.level)) streams.set(e.level, { stream: { job: 'ablecon', service_name: 'ablecon', host: this.host, level: e.level }, values: [] });
      streams.get(e.level)!.values.push([e.ts, e.line]);
    }
    let status = 0;
    let problem = '';
    let page = false; // a web page, not Loki
    try {
      const res = await this.opts.fetchFn(`${url}/loki/api/v1/push`, {
        method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ streams: [...streams.values()] }), signal: AbortSignal.timeout(this.opts.timeoutMs),
      });
      status = res.status;
      page = /text\/html/.test(res.headers.get('content-type') ?? '');
      void res.body?.cancel().catch(() => {});
    } catch (err) {
      problem = whyNot(err as Error);
    }
    if (this.url !== url) return; // another address was given meanwhile: these lines go there
    const taken = status === 204 || (status === 200 && !page);
    const refused = [400, 413, 422].includes(status); // sending the same again wouldn't help
    if (taken || refused) {
      const gone = new Set(batch); // some may have been dropped from the list meanwhile
      this.waiting = this.waiting.filter((e) => !gone.has(e));
      this.bytes = this.waiting.reduce((n, e) => n + size(e), 0);
    }
    if (taken) {
      this.failures = 0;
      if (this.kept && !this.waiting.length) {
        this.kept = false;
        rmSync(this.unsentFile, { force: true });
      }
      if (this.lost && !this.closed) {
        this.push('warn', JSON.stringify({ msg: `${this.lost} older log lines were lost while the log server couldn't take them`, event: 'log.lost', version: APP_VERSION, lines: this.lost }));
        this.lost = 0;
      }
      this.setStatus('ok');
      return;
    }
    this.failures++;
    if (refused) this.lost += batch.length;
    this.setStatus('waiting', problem || explain(status));
  }

  /**
   * Ablecon is quitting. What isn't sent is written to disk at once, so it's sent next time whatever happens
   * now; then one try to send it, not waited for by the Mac app and for `ms` at most by others. (A line sent
   * twice shows once: Loki leaves out exact repeats.)
   */
  async close(ms = 500): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (!this.url || !this.waiting.length) return;
    try {
      writeFileSync(this.unsentFile, JSON.stringify(this.waiting), { mode: 0o600 });
      this.kept = true;
    } catch { /* then only the try below */ }
    if (this.failures) return; // the server is away: no use waiting for it
    const last = (async () => {
      await this.sending;
      await this.sendBatch();
    })().catch(() => {});
    await Promise.race([last, new Promise((r) => setTimeout(r, ms))]);
  }
}

/** Why a request got no answer, in plain words. */
function whyNot(err: Error): string {
  const code = (err.cause as { code?: string } | undefined)?.code ?? '';
  if (err.name === 'TimeoutError' || /TIMEOUT|TIMEDOUT/.test(code)) return 'The log server doesn\'t answer. Is this Mac on the church network?';
  if (code === 'ECONNREFUSED') return 'That computer answers, but no log server is running at this port.';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') {
    return 'This Mac can\'t reach the log server. Is it on the church network? If it is, allow Ablecon in System Settings → Privacy & Security → Local Network.';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'There\'s no computer with that name on this network.';
  return `Can't reach the log server (${code || 'no answer'}).`;
}

/** What an answer other than "taken" means, in plain words. */
function explain(status: number): string {
  if (status === 401 || status === 403) return `The log server wants a sign-in or a tenant ID (it answered ${status}).`;
  if (status === 200 || status === 404 || status === 405 || (status >= 300 && status < 400)) {
    return `Something answers at this address, but it doesn't take logs (it answered ${status}). It may be Grafana (often port 3000); Loki is often on port 3100.`;
  }
  return `The log server didn't take the lines (it answered ${status}).`;
}
