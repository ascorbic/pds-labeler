import { DurableObject, env, exports } from "cloudflare:workers";
import { BytesWrapper } from "@atcute/cbor";
import type { Verdict } from "./classifier/classify.ts";
import { errorFrame, labelsFrame } from "./labels/frames.ts";
import { createSigner, type SignedLabel, type Signer } from "./labels/sign.ts";

/** A host's verdict, as sent by the fingerprinter. */
export interface HostVerdict {
	host: string;
	verdict: Verdict;
}

/** An account's PDS host changed (host null = no non-Bluesky PDS). */
export interface Move {
	did: string;
	host: string | null;
	/** PLC sequence number, for ordering. 0 when unknown (did:web, listRepos). */
	seq: number;
}

/** A signed label in lex-json form. */
export type LabelJson = Omit<SignedLabel, "sig"> & { sig: { $bytes: string } };

export interface HostRow {
	host: string;
	label: string | null;
	software: string | null;
	method: string | null;
	evidence: string | null;
	lastOk: number | null;
	checkedAt: number | null;
	accounts: number;
}

/** Verdicts needed in a row before a host's label changes. */
const CHANGE_CONFIRMATIONS = 2;
/** How long an unreachable host keeps its label. */
const STALE_AFTER_MS = 14 * 24 * 60 * 60 * 1000;
/** Subjects relabelled per alarm run. */
const RELABEL_CHUNK = 500;
/** Labels sent per backfill step on subscribeLabels. */
const BACKFILL_CHUNK = 500;

interface SocketState {
	/** Last seq sent to this socket. */
	cursor: number;
	/** True once backfill has caught up and the socket gets live labels. */
	live: boolean;
	/** Client user agent and connect time, for operator stats. */
	ua?: string;
	since?: string;
}

export interface SubscriberStats {
	ua: string | null;
	since: string | null;
	cursor: number;
	live: boolean;
}

interface LabelRow extends Record<string, SqlStorageValue> {
	seq: number;
	uri: string;
	val: string;
	neg: number;
	cts: string;
	sig: ArrayBuffer;
}

/**
 * Owns what has been said about accounts: host verdicts, the label each
 * account currently carries, and the signed, sequenced label log served on
 * `subscribeLabels`. Hibernates between events.
 */
export class LabelerDO extends DurableObject<Cloudflare.Env> {
	#sql: SqlStorage;
	#signer: Signer | undefined;

	constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
		super(ctx, env);
		this.#sql = ctx.storage.sql;
		this.#migrate();
		// Resume backfills interrupted by eviction.
		for (const ws of ctx.getWebSockets()) {
			const state = ws.deserializeAttachment() as SocketState | null;
			if (state && !state.live) ctx.waitUntil(this.#backfill(ws));
		}
	}

	#migrate() {
		this.#sql.exec(`
			CREATE TABLE IF NOT EXISTS hosts (
				host TEXT PRIMARY KEY,
				label TEXT,
				software TEXT,
				method TEXT,
				evidence TEXT,
				pending_label TEXT,
				pending_count INTEGER NOT NULL DEFAULT 0,
				last_ok INTEGER,
				checked_at INTEGER
			);
			CREATE TABLE IF NOT EXISTS subjects (
				did TEXT PRIMARY KEY,
				host TEXT,
				seq INTEGER NOT NULL DEFAULT 0,
				val TEXT
			);
			CREATE INDEX IF NOT EXISTS subjects_host ON subjects (host, did);
			CREATE TABLE IF NOT EXISTS labels (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				uri TEXT NOT NULL,
				val TEXT NOT NULL,
				neg INTEGER NOT NULL,
				cts TEXT NOT NULL,
				sig BLOB NOT NULL
			);
			CREATE INDEX IF NOT EXISTS labels_uri ON labels (uri, val, seq);
			CREATE TABLE IF NOT EXISTS relabel_jobs (
				host TEXT PRIMARY KEY,
				cursor TEXT NOT NULL DEFAULT ''
			);
		`);
	}

	get #sign(): Signer {
		if (!this.#signer) {
			if (!env.LABELER_SIGNING_KEY) throw new Error("LABELER_SIGNING_KEY is not set");
			this.#signer = createSigner(env.LABELER_DID, env.LABELER_SIGNING_KEY);
		}
		return this.#signer;
	}

	// --- Host verdicts ---------------------------------------------------

	/** Record fingerprint verdicts. A changed label needs two matching verdicts in a row. */
	async applyVerdicts(verdicts: HostVerdict[], now = Date.now()): Promise<void> {
		const newlyLabelled: string[] = [];
		this.ctx.storage.transactionSync(() => {
			for (const { host, verdict } of verdicts) {
				const row = this.#sql
					.exec<{
						label: string | null;
						pending_label: string | null;
						pending_count: number;
						last_ok: number | null;
					}>("SELECT label, pending_label, pending_count, last_ok FROM hosts WHERE host = ?", host)
					.toArray()[0];

				if (!verdict.reachable) {
					if (row) {
						this.#sql.exec("UPDATE hosts SET checked_at = ? WHERE host = ?", now, host);
						if (row.label && (row.last_ok ?? 0) < now - STALE_AFTER_MS) this.#commit(host, null);
					}
					continue;
				}

				const label = verdict.label ?? null;
				if (!row) {
					this.#sql.exec(
						"INSERT INTO hosts (host, label, software, method, evidence, last_ok, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
						host,
						label,
						verdict.software,
						verdict.method,
						verdict.evidence,
						now,
						now,
					);
					if (label) {
						this.#queueRelabel(host);
						newlyLabelled.push(host);
					}
					continue;
				}

				this.#sql.exec(
					"UPDATE hosts SET software = ?, method = ?, evidence = ?, last_ok = ?, checked_at = ? WHERE host = ?",
					verdict.software,
					verdict.method,
					verdict.evidence,
					now,
					now,
					host,
				);
				if (label === row.label) {
					this.#sql.exec(
						"UPDATE hosts SET pending_label = NULL, pending_count = 0 WHERE host = ?",
						host,
					);
					continue;
				}
				const candidate = label ?? "";
				const count = row.pending_label === candidate ? row.pending_count + 1 : 1;
				if (count >= CHANGE_CONFIRMATIONS) {
					this.#commit(host, label);
					if (label && !row.label) newlyLabelled.push(host);
				} else {
					this.#sql.exec(
						"UPDATE hosts SET pending_label = ?, pending_count = ? WHERE host = ?",
						candidate,
						count,
						host,
					);
				}
			}
		});
		await this.#scheduleWork();
		// Fill in members for hosts we haven't labelled before.
		for (const host of newlyLabelled) {
			await exports.IdentityDO.getByName("main").syncHost(host);
		}
	}

	/** Drop labels from hosts that haven't answered for too long, or dropped out of the relay's list. */
	async expireStale(now = Date.now()): Promise<string[]> {
		const stale = this.#sql
			.exec<{ host: string }>(
				"SELECT host FROM hosts WHERE label IS NOT NULL AND COALESCE(last_ok, 0) < ?",
				now - STALE_AFTER_MS,
			)
			.toArray()
			.map((r) => r.host);
		this.ctx.storage.transactionSync(() => {
			for (const host of stale) this.#commit(host, null);
		});
		await this.#scheduleWork();
		return stale;
	}

	#commit(host: string, label: string | null) {
		this.#sql.exec(
			"UPDATE hosts SET label = ?, pending_label = NULL, pending_count = 0 WHERE host = ?",
			label,
			host,
		);
		this.#queueRelabel(host);
	}

	#queueRelabel(host: string) {
		this.#sql.exec(
			"INSERT INTO relabel_jobs (host, cursor) VALUES (?, '') ON CONFLICT (host) DO UPDATE SET cursor = ''",
			host,
		);
	}

	async #scheduleWork() {
		const pending = this.#sql.exec<{ n: number }>("SELECT count(*) AS n FROM relabel_jobs").one().n;
		if (pending > 0 && (await this.ctx.storage.getAlarm()) === null) {
			await this.ctx.storage.setAlarm(Date.now() + 100);
		}
	}

	/** Relabel subjects on hosts whose verdict changed, a chunk at a time. */
	override async alarm(): Promise<void> {
		let budget = RELABEL_CHUNK;
		const sent: SignedLabel[] = [];
		const seqs: number[] = [];
		this.ctx.storage.transactionSync(() => {
			const jobs = this.#sql
				.exec<{ host: string; cursor: string }>("SELECT host, cursor FROM relabel_jobs")
				.toArray();
			for (const job of jobs) {
				if (budget <= 0) break;
				const label = this.#hostLabel(job.host);
				const requested = budget;
				const rows = this.#sql
					.exec<{ did: string; val: string | null }>(
						"SELECT did, val FROM subjects WHERE host = ? AND did > ? ORDER BY did LIMIT ?",
						job.host,
						job.cursor,
						requested,
					)
					.toArray();
				for (const row of rows) this.#setLabel(row.did, row.val, label, sent, seqs);
				budget -= rows.length;
				const last = rows.at(-1);
				// A full page means there may be more; keep the job and its cursor.
				if (last && rows.length === requested) {
					this.#sql.exec("UPDATE relabel_jobs SET cursor = ? WHERE host = ?", last.did, job.host);
				} else {
					this.#sql.exec("DELETE FROM relabel_jobs WHERE host = ?", job.host);
				}
			}
		});
		this.#broadcast(sent, seqs);
		await this.#scheduleWork();
	}

	#hostLabel(host: string | null): string | null {
		if (!host) return null;
		return (
			this.#sql
				.exec<{ label: string | null }>("SELECT label FROM hosts WHERE host = ?", host)
				.toArray()[0]?.label ?? null
		);
	}

	// --- Subjects --------------------------------------------------------

	/** Apply account moves from IdentityDO. Idempotent; older seqs are ignored. */
	async applyMoves(moves: Move[]): Promise<void> {
		const sent: SignedLabel[] = [];
		const seqs: number[] = [];
		this.ctx.storage.transactionSync(() => {
			for (const move of moves) {
				const row = this.#sql
					.exec<{ seq: number; val: string | null }>(
						"SELECT seq, val FROM subjects WHERE did = ?",
						move.did,
					)
					.toArray()[0];
				if (row && move.seq < row.seq) continue;
				const desired = this.#hostLabel(move.host);
				if (move.host === null && !row?.val) {
					this.#sql.exec("DELETE FROM subjects WHERE did = ?", move.did);
					continue;
				}
				this.#sql.exec(
					`INSERT INTO subjects (did, host, seq, val) VALUES (?, ?, ?, ?)
					 ON CONFLICT (did) DO UPDATE SET host = excluded.host, seq = MAX(subjects.seq, excluded.seq)`,
					move.did,
					move.host,
					move.seq,
					row?.val ?? null,
				);
				this.#setLabel(move.did, row?.val ?? null, desired, sent, seqs);
			}
		});
		this.#broadcast(sent, seqs);
	}

	/** Emit the labels needed to move a subject from `current` to `desired`. */
	#setLabel(
		did: string,
		current: string | null,
		desired: string | null,
		sent: SignedLabel[],
		seqs: number[],
	) {
		if (current === desired) return;
		const cts = new Date().toISOString();
		if (current)
			this.#emit(
				{ ver: 1, src: this.#sign.did, uri: did, val: current, neg: true, cts },
				sent,
				seqs,
			);
		if (desired)
			this.#emit({ ver: 1, src: this.#sign.did, uri: did, val: desired, cts }, sent, seqs);
		this.#sql.exec("UPDATE subjects SET val = ? WHERE did = ?", desired, did);
	}

	#emit(label: Parameters<Signer["sign"]>[0], sent: SignedLabel[], seqs: number[]) {
		const signed = this.#sign.sign(label);
		const { seq } = this.#sql
			.exec<{ seq: number }>(
				"INSERT INTO labels (uri, val, neg, cts, sig) VALUES (?, ?, ?, ?, ?) RETURNING seq",
				signed.uri,
				signed.val,
				signed.neg ? 1 : 0,
				signed.cts,
				signed.sig.buf,
			)
			.one();
		sent.push(signed);
		seqs.push(seq);
	}

	// --- subscribeLabels -------------------------------------------------

	override async fetch(request: Request): Promise<Response> {
		if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
			return Response.json(
				{ error: "InvalidRequest", message: "Expected a WebSocket upgrade" },
				{ status: 426 },
			);
		}
		const cursorParam = new URL(request.url).searchParams.get("cursor");
		const { 0: client, 1: server } = new WebSocketPair();
		this.ctx.acceptWebSocket(server);
		const who = {
			ua: request.headers.get("user-agent")?.slice(0, 200) ?? undefined,
			since: new Date().toISOString(),
		};

		const head = this.#headSeq();
		if (cursorParam === null) {
			server.serializeAttachment({ cursor: head, live: true, ...who } satisfies SocketState);
		} else {
			const cursor = Number(cursorParam);
			if (!Number.isSafeInteger(cursor) || cursor < 0) {
				server.send(errorFrame("InvalidRequest", "cursor must be a non-negative integer"));
				server.close(1008, "InvalidRequest");
			} else if (cursor > head) {
				server.send(errorFrame("FutureCursor", "Cursor is ahead of the latest label"));
				server.close(1008, "FutureCursor");
			} else {
				server.serializeAttachment({ cursor, live: false, ...who } satisfies SocketState);
				this.ctx.waitUntil(this.#backfill(server));
			}
		}
		return new Response(null, { status: 101, webSocket: client });
	}

	#headSeq(): number {
		return (
			this.#sql.exec<{ seq: number | null }>("SELECT MAX(seq) AS seq FROM labels").one().seq ?? 0
		);
	}

	async #backfill(ws: WebSocket) {
		for (;;) {
			const state = ws.deserializeAttachment() as SocketState | null;
			if (!state || ws.readyState !== WebSocket.OPEN) return;
			const rows = this.#sql
				.exec<LabelRow>(
					"SELECT seq, uri, val, neg, cts, sig FROM labels WHERE seq > ? ORDER BY seq LIMIT ?",
					state.cursor,
					BACKFILL_CHUNK,
				)
				.toArray();
			if (rows.length === 0) {
				// Caught up. Nothing can be emitted between this read and the
				// flag flip, so no label is missed or sent twice.
				ws.serializeAttachment({ ...state, live: true } satisfies SocketState);
				return;
			}
			for (const row of rows) ws.send(labelsFrame(row.seq, [this.#rowToLabel(row)]));
			ws.serializeAttachment({ ...state, cursor: rows.at(-1)!.seq } satisfies SocketState);
			// Yield so live work isn't starved during long backfills.
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
	}

	#broadcast(labels: SignedLabel[], seqs: number[]) {
		if (labels.length === 0) return;
		for (const ws of this.ctx.getWebSockets()) {
			const state = ws.deserializeAttachment() as SocketState | null;
			if (!state?.live) continue;
			try {
				labels.forEach((label, i) => {
					const seq = seqs[i]!;
					if (seq > state.cursor) ws.send(labelsFrame(seq, [label]));
				});
				ws.serializeAttachment({ ...state, cursor: seqs.at(-1)! } satisfies SocketState);
			} catch {
				// Closed socket; the runtime cleans it up.
			}
		}
	}

	override webSocketMessage(): void {
		// Clients don't send anything meaningful on this stream.
	}

	override webSocketClose(ws: WebSocket, code: number): void {
		try {
			ws.close(code === 1005 ? 1000 : code);
		} catch {
			// Already closed.
		}
	}

	// --- queryLabels -----------------------------------------------------

	#rowToLabel(row: LabelRow): SignedLabel {
		return {
			ver: 1,
			src: this.#sign.did,
			uri: row.uri,
			val: row.val,
			...(row.neg ? { neg: true as const } : {}),
			cts: row.cts,
			sig: new BytesWrapper(new Uint8Array(row.sig)),
		};
	}

	/**
	 * Current (non-negated) labels for subjects matching the patterns. A
	 * trailing `*` is a prefix match. Returned in lex-json form (`sig` as
	 * `{ $bytes }`), since class instances don't survive RPC.
	 */
	queryLabels(
		uriPatterns: string[],
		limit = 50,
		cursor = 0,
	): { cursor?: string; labels: LabelJson[] } {
		const clauses: string[] = [];
		const params: (string | number)[] = [];
		for (const pattern of uriPatterns) {
			if (pattern.endsWith("*")) {
				const prefix = pattern.slice(0, -1);
				// Bare "*" would dump everything.
				if (prefix.length === 0) continue;
				clauses.push("(uri >= ? AND uri < ?)");
				params.push(prefix, `${prefix}￿`);
			} else {
				clauses.push("uri = ?");
				params.push(pattern);
			}
		}
		if (clauses.length === 0) return { labels: [] };
		const where = clauses.join(" OR ");
		const rows = this.#sql
			.exec<LabelRow>(
				`SELECT l.seq, l.uri, l.val, l.neg, l.cts, l.sig FROM labels l
				 JOIN (SELECT MAX(seq) AS seq FROM labels WHERE ${where} GROUP BY uri, val) latest ON latest.seq = l.seq
				 WHERE l.neg = 0 AND l.seq > ?
				 ORDER BY l.seq LIMIT ?`,
				...params,
				cursor,
				limit,
			)
			.toArray();
		const labels = rows.map((row) => {
			const label = this.#rowToLabel(row);
			return { ...label, sig: label.sig.toJSON() };
		});
		return rows.length === limit ? { cursor: String(rows.at(-1)!.seq), labels } : { labels };
	}

	// --- Introspection ---------------------------------------------------

	listHosts(): HostRow[] {
		const counts = new Map(
			this.#sql
				.exec<{ host: string; n: number }>(
					"SELECT host, count(*) AS n FROM subjects WHERE val IS NOT NULL GROUP BY host",
				)
				.toArray()
				.map((r) => [r.host, r.n]),
		);
		return this.#sql
			.exec<{
				host: string;
				label: string | null;
				software: string | null;
				method: string | null;
				evidence: string | null;
				last_ok: number | null;
				checked_at: number | null;
			}>(
				"SELECT host, label, software, method, evidence, last_ok, checked_at FROM hosts ORDER BY host",
			)
			.toArray()
			.map((r) => ({
				host: r.host,
				label: r.label,
				software: r.software,
				method: r.method,
				evidence: r.evidence,
				lastOk: r.last_ok,
				checkedAt: r.checked_at,
				accounts: counts.get(r.host) ?? 0,
			}));
	}

	labelledHosts(): string[] {
		return this.#sql
			.exec<{ host: string }>("SELECT host FROM hosts WHERE label IS NOT NULL")
			.toArray()
			.map((r) => r.host);
	}

	/**
	 * Re-emit the current labels of a host's accounts with new seqs, for
	 * subscribers that missed them (one that joined without a cursor after
	 * they were issued only sees later labels). Pages by DID; pass the
	 * returned `next` back as `after` to continue.
	 */
	reissueHost(host: string, after = "", limit = 1000): { reissued: number; next?: string } {
		const sent: SignedLabel[] = [];
		const seqs: number[] = [];
		let last: string | undefined;
		this.ctx.storage.transactionSync(() => {
			const rows = this.#sql
				.exec<{ did: string; val: string }>(
					"SELECT did, val FROM subjects WHERE host = ? AND did > ? AND val IS NOT NULL ORDER BY did LIMIT ?",
					host,
					after,
					limit,
				)
				.toArray();
			const cts = new Date().toISOString();
			for (const row of rows) {
				this.#emit({ ver: 1, src: this.#sign.did, uri: row.did, val: row.val, cts }, sent, seqs);
			}
			if (rows.length === limit) last = rows.at(-1)!.did;
		});
		this.#broadcast(sent, seqs);
		return last ? { reissued: sent.length, next: last } : { reissued: sent.length };
	}

	subscribers(): SubscriberStats[] {
		return this.ctx.getWebSockets().map((ws) => {
			const state = ws.deserializeAttachment() as SocketState | null;
			return {
				ua: state?.ua ?? null,
				since: state?.since ?? null,
				cursor: state?.cursor ?? 0,
				live: state?.live ?? false,
			};
		});
	}

	stats(): {
		hosts: number;
		labelledHosts: number;
		subjects: number;
		labelled: number;
		seq: number;
		subscribers: SubscriberStats[];
	} {
		const q = (sql: string) => this.#sql.exec<{ n: number }>(sql).one().n;
		return {
			hosts: q("SELECT count(*) AS n FROM hosts"),
			labelledHosts: q("SELECT count(*) AS n FROM hosts WHERE label IS NOT NULL"),
			subjects: q("SELECT count(*) AS n FROM subjects"),
			labelled: q("SELECT count(*) AS n FROM subjects WHERE val IS NOT NULL"),
			seq: this.#headSeq(),
			subscribers: this.subscribers(),
		};
	}
}
