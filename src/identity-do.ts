import { DurableObject, env, exports } from "cloudflare:workers";
import { isBlueskyHost } from "./classifier/classify.ts";
import { isValidHostname } from "./classifier/probe.ts";
import { parseStreamMessage, resolvePdsHost, type PlcMove } from "./identity/plc.ts";
import type { Move } from "./labeler-do.ts";

/** Reconnect if the PLC stream has been silent this long. It normally carries ~20 ops/s. */
const STREAM_STALE_MS = 2 * 60 * 1000;
/** Persist the stream cursor at least this often (messages). */
const CURSOR_FLUSH_EVERY = 200;
const ALARM_IDLE_MS = 30 * 1000;
const ALARM_BUSY_MS = 1000;
const OUTBOX_BATCH = 500;
/** listRepos page size. Each page can mean up to this many DID resolutions. */
const LIST_REPOS_PAGE = 100;
const RESOLVE_CONCURRENCY = 8;
const USER_AGENT = "pds-labeler (+https://github.com/ascorbic/pds-labeler)";

export interface IdentityStats {
	running: boolean;
	connected: boolean;
	cursor: number | null;
	lastMessageAt: number | null;
	members: number;
	outbox: number;
	syncJobs: string[];
}

/**
 * Owns where accounts are: which DIDs live on which non-Bluesky PDS host.
 *
 * Tails `plc.directory/export/stream` over an outbound WebSocket (which keeps
 * this object awake), bootstraps hosts with `listRepos`, and hands changes to
 * LabelerDO through a transactional outbox.
 */
export class IdentityDO extends DurableObject<Cloudflare.Env> {
	#sql: SqlStorage;
	#ws: WebSocket | null = null;
	#connecting = false;
	#seq: number | null = null;
	#unflushed = 0;
	#lastMessageAt: number | null = null;
	#draining = false;
	#drainTimer: ReturnType<typeof setTimeout> | null = null;

	constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
		super(ctx, env);
		this.#sql = ctx.storage.sql;
		this.#sql.exec(`
			CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE IF NOT EXISTS members (
				did TEXT PRIMARY KEY,
				host TEXT NOT NULL,
				seq INTEGER NOT NULL DEFAULT 0
			);
			CREATE INDEX IF NOT EXISTS members_host ON members (host, did);
			CREATE TABLE IF NOT EXISTS outbox (
				id INTEGER PRIMARY KEY AUTOINCREMENT,
				did TEXT NOT NULL,
				host TEXT,
				seq INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS sync_jobs (
				host TEXT PRIMARY KEY,
				cursor TEXT NOT NULL DEFAULT ''
			);
		`);
		this.#seq = this.#storedCursor();
	}

	// --- meta ------------------------------------------------------------

	#meta(key: string): string | null {
		return (
			this.#sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]
				?.value ?? null
		);
	}

	#setMeta(key: string, value: string) {
		this.#sql.exec(
			"INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
			key,
			value,
		);
	}

	#storedCursor(): number | null {
		const v = this.#meta("plc_cursor");
		return v === null ? null : Number(v);
	}

	#flushCursor() {
		if (this.#seq !== null) this.#setMeta("plc_cursor", String(this.#seq));
		this.#unflushed = 0;
	}

	// --- PLC stream ------------------------------------------------------

	/** Start (or check) the PLC stream consumer. Safe to call repeatedly. */
	async ensureRunning(): Promise<void> {
		this.#setMeta("running", "1");
		await this.#ensureConnected();
		await this.#ensureAlarm(ALARM_BUSY_MS);
	}

	/** Stop consuming the PLC stream. Membership data is kept. */
	async stop(): Promise<void> {
		this.#setMeta("running", "0");
		this.#ws?.close(1000, "stopping");
		this.#ws = null;
		this.#flushCursor();
	}

	async #ensureConnected() {
		if (this.#meta("running") !== "1" || this.#connecting) return;
		const stale =
			this.#lastMessageAt !== null && Date.now() - this.#lastMessageAt > STREAM_STALE_MS;
		if (this.#ws && !stale) return;
		if (this.#ws) {
			try {
				this.#ws.close(1000, "stale");
			} catch {
				// Already closed.
			}
			this.#ws = null;
		}
		this.#connecting = true;
		try {
			const url = new URL("/export/stream", env.PLC_URL);
			if (this.#seq !== null) url.searchParams.set("cursor", String(this.#seq));
			const res = await fetch(url, { headers: { upgrade: "websocket", "user-agent": USER_AGENT } });
			const ws = res.webSocket;
			if (!ws) throw new Error(`PLC stream upgrade failed: ${res.status}`);
			ws.accept();
			ws.addEventListener("message", (event) => this.#onMessage(event.data));
			const onEnd = () => {
				if (this.#ws === ws) this.#ws = null;
				this.#flushCursor();
			};
			ws.addEventListener("close", onEnd);
			ws.addEventListener("error", onEnd);
			this.#ws = ws;
			this.#lastMessageAt = Date.now();
		} catch (err) {
			console.error("PLC stream connect failed", err);
		} finally {
			this.#connecting = false;
		}
	}

	#onMessage(data: string | ArrayBuffer | Blob) {
		this.#lastMessageAt = Date.now();
		if (data instanceof Blob) {
			// PLC sends text frames; handle binary ones anyway.
			this.ctx.waitUntil(data.text().then((text) => this.#onMessage(text)));
			return;
		}
		const text = typeof data === "string" ? data : new TextDecoder().decode(data);
		const move = parseStreamMessage(text);
		if (!move) return;
		this.#seq = move.seq;
		this.#unflushed++;
		// Membership, outbox row and cursor commit together.
		const changed = this.ctx.storage.transactionSync(() => {
			const changed = this.#applyPlcMove(move);
			if (changed || this.#unflushed >= CURSOR_FLUSH_EVERY) this.#flushCursor();
			return changed;
		});
		if (changed) this.#scheduleDrain();
	}

	/** Apply one PLC operation. Returns true if membership changed. */
	#applyPlcMove(move: PlcMove): boolean {
		const host =
			move.host && !isBlueskyHost(move.host) && isValidHostname(move.host) ? move.host : null;
		const row = this.#sql
			.exec<{ host: string; seq: number }>("SELECT host, seq FROM members WHERE did = ?", move.did)
			.toArray()[0];
		if (!row && host === null) return false;
		if (row && move.seq < row.seq) return false;
		if (row?.host === host) {
			this.#sql.exec("UPDATE members SET seq = ? WHERE did = ?", move.seq, move.did);
			return false;
		}
		this.#setMember(move.did, host, move.seq);
		return true;
	}

	#setMember(did: string, host: string | null, seq: number) {
		if (host === null) {
			this.#sql.exec("DELETE FROM members WHERE did = ?", did);
		} else {
			this.#sql.exec(
				"INSERT INTO members (did, host, seq) VALUES (?, ?, ?) ON CONFLICT (did) DO UPDATE SET host = excluded.host, seq = excluded.seq",
				did,
				host,
				seq,
			);
		}
		this.#sql.exec("INSERT INTO outbox (did, host, seq) VALUES (?, ?, ?)", did, host, seq);
	}

	/** Apply PLC operations directly (used by tests and replays). */
	async applyPlcMoves(moves: PlcMove[]): Promise<number> {
		let changed = 0;
		this.ctx.storage.transactionSync(() => {
			for (const move of moves) if (this.#applyPlcMove(move)) changed++;
		});
		return changed;
	}

	// --- Outbox → LabelerDO ----------------------------------------------

	#scheduleDrain() {
		if (this.#drainTimer) return;
		this.#drainTimer = setTimeout(() => {
			this.#drainTimer = null;
			this.ctx.waitUntil(this.drainOutbox());
		}, 1000);
	}

	/** Deliver queued moves to LabelerDO. At-least-once; LabelerDO is idempotent. */
	async drainOutbox(): Promise<number> {
		if (this.#draining) return 0;
		this.#draining = true;
		let delivered = 0;
		try {
			for (;;) {
				const rows = this.#sql
					.exec<{ id: number; did: string; host: string | null; seq: number }>(
						"SELECT id, did, host, seq FROM outbox ORDER BY id LIMIT ?",
						OUTBOX_BATCH,
					)
					.toArray();
				if (rows.length === 0) break;
				const moves: Move[] = rows.map(({ did, host, seq }) => ({ did, host, seq }));
				await exports.LabelerDO.getByName("main").applyMoves(moves);
				this.#sql.exec("DELETE FROM outbox WHERE id <= ?", rows.at(-1)!.id);
				delivered += rows.length;
			}
		} catch (err) {
			// Rows stay in the outbox; the alarm retries.
			console.error("outbox drain failed", err);
		} finally {
			this.#draining = false;
		}
		return delivered;
	}

	// --- listRepos sync --------------------------------------------------

	/** Queue a listRepos sync for a host (bootstrap or reconciliation). */
	async syncHost(host: string): Promise<void> {
		await this.syncHosts([host]);
	}

	async syncHosts(hosts: string[]): Promise<void> {
		for (const host of hosts) {
			if (!isValidHostname(host) || isBlueskyHost(host)) continue;
			this.#sql.exec(
				"INSERT INTO sync_jobs (host, cursor) VALUES (?, '') ON CONFLICT (host) DO NOTHING",
				host,
			);
		}
		await this.#ensureAlarm(ALARM_BUSY_MS);
	}

	/** Process one listRepos page for the oldest sync job. */
	async #syncStep(fetcher: typeof fetch = fetch): Promise<void> {
		const job = this.#sql
			.exec<{ host: string; cursor: string }>("SELECT host, cursor FROM sync_jobs LIMIT 1")
			.toArray()[0];
		if (!job) return;
		const url = new URL(`https://${job.host}/xrpc/com.atproto.sync.listRepos`);
		url.searchParams.set("limit", String(LIST_REPOS_PAGE));
		if (job.cursor) url.searchParams.set("cursor", job.cursor);

		let page: { cursor?: string; repos?: { did?: unknown; active?: unknown }[] };
		try {
			const res = await fetcher(url, {
				headers: { "user-agent": USER_AGENT },
				signal: AbortSignal.timeout(15_000),
			});
			if (!res.ok) throw new Error(`listRepos ${res.status}`);
			page = await res.json();
		} catch (err) {
			console.warn(`listRepos failed for ${job.host}`, err);
			this.#sql.exec("DELETE FROM sync_jobs WHERE host = ?", job.host);
			return;
		}

		const candidates = (page.repos ?? [])
			.filter((r) => typeof r.did === "string" && r.active !== false)
			.map((r) => r.did as string)
			.filter((did) => {
				const row = this.#sql
					.exec<{ host: string }>("SELECT host FROM members WHERE did = ?", did)
					.toArray()[0];
				return row?.host !== job.host;
			});

		// Only trust the host's claim if the DID document agrees.
		const verified: string[] = [];
		for (let i = 0; i < candidates.length; i += RESOLVE_CONCURRENCY) {
			const batch = candidates.slice(i, i + RESOLVE_CONCURRENCY);
			const results = await Promise.all(
				batch.map((did) => resolvePdsHost(did, env.PLC_URL, fetcher)),
			);
			batch.forEach((did, j) => {
				if (results[j] === job.host) verified.push(did);
			});
		}

		const seq = this.#seq ?? 0;
		this.ctx.storage.transactionSync(() => {
			for (const did of verified) this.#setMember(did, job.host, seq);
			const next =
				typeof page.cursor === "string" && (page.repos?.length ?? 0) > 0 ? page.cursor : null;
			if (next && next !== job.cursor) {
				this.#sql.exec("UPDATE sync_jobs SET cursor = ? WHERE host = ?", next, job.host);
			} else {
				this.#sql.exec("DELETE FROM sync_jobs WHERE host = ?", job.host);
			}
		});
		if (verified.length > 0) this.#scheduleDrain();
	}

	/** Run one sync step now (for tests and admin use). */
	async runSyncStep(fetcher?: typeof fetch): Promise<void> {
		await this.#syncStep(fetcher);
	}

	// --- Alarm -----------------------------------------------------------

	async #ensureAlarm(delayMs: number) {
		const current = await this.ctx.storage.getAlarm();
		const at = Date.now() + delayMs;
		if (current === null || current > at) await this.ctx.storage.setAlarm(at);
	}

	override async alarm(): Promise<void> {
		this.#flushCursor();
		await this.#ensureConnected();
		await this.drainOutbox();
		await this.#syncStep();
		const busy =
			this.#sql
				.exec<{ n: number }>(
					"SELECT (SELECT count(*) FROM sync_jobs) + (SELECT count(*) FROM outbox) AS n",
				)
				.one().n > 0;
		if (busy || this.#meta("running") === "1") {
			await this.ctx.storage.setAlarm(Date.now() + (busy ? ALARM_BUSY_MS : ALARM_IDLE_MS));
		}
	}

	// --- Queries ---------------------------------------------------------

	/** DIDs on a host, in pages. */
	listMembers(host: string, after = "", limit = 1000): { dids: string[]; cursor?: string } {
		const dids = this.#sql
			.exec<{ did: string }>(
				"SELECT did FROM members WHERE host = ? AND did > ? ORDER BY did LIMIT ?",
				host,
				after,
				Math.min(limit, 5000),
			)
			.toArray()
			.map((r) => r.did);
		return dids.length === limit ? { dids, cursor: dids.at(-1)! } : { dids };
	}

	getHost(did: string): string | null {
		return (
			this.#sql.exec<{ host: string }>("SELECT host FROM members WHERE did = ?", did).toArray()[0]
				?.host ?? null
		);
	}

	stats(): IdentityStats {
		return {
			running: this.#meta("running") === "1",
			connected: this.#ws !== null,
			cursor: this.#seq,
			lastMessageAt: this.#lastMessageAt,
			members: this.#sql.exec<{ n: number }>("SELECT count(*) AS n FROM members").one().n,
			outbox: this.#sql.exec<{ n: number }>("SELECT count(*) AS n FROM outbox").one().n,
			syncJobs: this.#sql
				.exec<{ host: string }>("SELECT host FROM sync_jobs")
				.toArray()
				.map((r) => r.host),
		};
	}
}
