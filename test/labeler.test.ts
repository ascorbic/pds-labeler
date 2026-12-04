import { decodeFirst, fromBytes } from "@atcute/cbor";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vite-plus/test";
import type { Verdict } from "../src/classifier/classify.ts";
import type { IdentityDO } from "../src/identity-do.ts";
import { publicKeyFromPrivateKey, verifyLabel } from "../src/labels/sign.ts";
import type { LabelJson } from "../src/labeler-do.ts";

const TEST_KEY = "1f1e8a7e5b0b4d6c2a3e9f8d7c6b5a4938271605f4e3d2c1b0a9988776655443";
const DAY = 24 * 60 * 60 * 1000;

const labeler = () => exports.LabelerDO.getByName("main");
const identity = () => exports.IdentityDO.getByName("main");

function named(label: string | null, software = "test"): Verdict {
	return {
		reachable: true,
		label: label as never,
		software,
		method: "health-name",
		evidence: "test",
		probes: 1,
	};
}

const unreachable: Verdict = { reachable: false, evidence: "down", probes: 1 };

async function current(did: string): Promise<string[]> {
	const { labels } = await labeler().queryLabels([did]);
	return labels.map((l) => l.val);
}

/** Binary WebSocket messages arrive as Blobs on this side of the socket. */
async function toBytes(data: unknown): Promise<Uint8Array> {
	if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	throw new Error(`unexpected message type ${typeof data}`);
}

function verifies(label: LabelJson): boolean {
	const { sig, ...rest } = label;
	return verifyLabel(
		{ ...rest, sig: { buf: fromBytes(sig) } as never },
		publicKeyFromPrivateKey(TEST_KEY),
	);
}

describe("LabelerDO", () => {
	it("labels accounts on a labelled host and signs the labels", async () => {
		await labeler().applyVerdicts([{ host: "a.example.invalid", verdict: named("pds-cirrus") }]);
		await labeler().applyMoves([{ did: "did:plc:aaa", host: "a.example.invalid", seq: 10 }]);
		const { labels } = await labeler().queryLabels(["did:plc:aaa"]);
		expect(labels).toHaveLength(1);
		expect(labels[0]).toMatchObject({
			ver: 1,
			src: "did:plc:testlabeler",
			uri: "did:plc:aaa",
			val: "pds-cirrus",
		});
		expect(verifies(labels[0]!)).toBe(true);
	});

	it("gives no label to accounts on unlabelled hosts", async () => {
		await labeler().applyVerdicts([
			{ host: "ref.example.invalid", verdict: named(null, "reference") },
		]);
		await labeler().applyMoves([{ did: "did:plc:ref", host: "ref.example.invalid", seq: 1 }]);
		expect(await current("did:plc:ref")).toEqual([]);
	});

	it("negates the old label when an account moves", async () => {
		await labeler().applyVerdicts([
			{ host: "b1.example.invalid", verdict: named("pds-tranquil") },
			{ host: "b2.example.invalid", verdict: named("pds-cocoon") },
		]);
		await labeler().applyMoves([{ did: "did:plc:bbb", host: "b1.example.invalid", seq: 10 }]);
		expect(await current("did:plc:bbb")).toEqual(["pds-tranquil"]);
		await labeler().applyMoves([{ did: "did:plc:bbb", host: "b2.example.invalid", seq: 11 }]);
		expect(await current("did:plc:bbb")).toEqual(["pds-cocoon"]);
		// Moving to Bluesky (or anywhere unlabelled) removes it.
		await labeler().applyMoves([{ did: "did:plc:bbb", host: null, seq: 12 }]);
		expect(await current("did:plc:bbb")).toEqual([]);
	});

	it("ignores moves older than the last applied one", async () => {
		await labeler().applyVerdicts([
			{ host: "c1.example.invalid", verdict: named("pds-knot") },
			{ host: "c2.example.invalid", verdict: named("pds-rsky") },
		]);
		await labeler().applyMoves([{ did: "did:plc:ccc", host: "c2.example.invalid", seq: 50 }]);
		await labeler().applyMoves([{ did: "did:plc:ccc", host: "c1.example.invalid", seq: 49 }]);
		expect(await current("did:plc:ccc")).toEqual(["pds-rsky"]);
	});

	it("is idempotent for repeated moves", async () => {
		await labeler().applyVerdicts([{ host: "d.example.invalid", verdict: named("pds-vlpds") }]);
		const before = (await labeler().stats()).seq;
		await labeler().applyMoves([{ did: "did:plc:ddd", host: "d.example.invalid", seq: 5 }]);
		await labeler().applyMoves([{ did: "did:plc:ddd", host: "d.example.invalid", seq: 5 }]);
		expect((await labeler().stats()).seq).toBe(before + 1);
	});

	it("needs two matching verdicts before changing a host's label, then relabels its accounts", async () => {
		const host = "e.example.invalid";
		await labeler().applyVerdicts([{ host, verdict: named("pds-tranquil") }]);
		await labeler().applyMoves([
			{ did: "did:plc:eee1", host, seq: 1 },
			{ did: "did:plc:eee2", host, seq: 1 },
		]);
		await runDurableObjectAlarm(labeler());

		await labeler().applyVerdicts([{ host, verdict: named("pds-other") }]);
		await runDurableObjectAlarm(labeler());
		expect(await current("did:plc:eee1")).toEqual(["pds-tranquil"]);

		await labeler().applyVerdicts([{ host, verdict: named("pds-other") }]);
		await runDurableObjectAlarm(labeler());
		expect(await current("did:plc:eee1")).toEqual(["pds-other"]);
		expect(await current("did:plc:eee2")).toEqual(["pds-other"]);
	});

	it("resets a pending change when the old verdict comes back", async () => {
		const host = "f.example.invalid";
		await labeler().applyVerdicts([{ host, verdict: named("pds-cirrus") }]);
		await labeler().applyVerdicts([{ host, verdict: named(null) }]);
		await labeler().applyVerdicts([{ host, verdict: named("pds-cirrus") }]);
		await labeler().applyVerdicts([{ host, verdict: named(null) }]);
		const row = (await labeler().listHosts()).find((h) => h.host === host);
		expect(row?.label).toBe("pds-cirrus");
	});

	it("keeps labels on unreachable hosts until they go stale", async () => {
		const host = "g.example.invalid";
		const t0 = Date.now();
		await labeler().applyVerdicts([{ host, verdict: named("pds-cocoon") }], t0);
		await labeler().applyMoves([{ did: "did:plc:ggg", host, seq: 1 }]);
		await labeler().applyVerdicts([{ host, verdict: unreachable }], t0 + 3 * DAY);
		await runDurableObjectAlarm(labeler());
		expect(await current("did:plc:ggg")).toEqual(["pds-cocoon"]);

		await labeler().applyVerdicts([{ host, verdict: unreachable }], t0 + 15 * DAY);
		await runDurableObjectAlarm(labeler());
		expect(await current("did:plc:ggg")).toEqual([]);
	});

	it("supports prefix queries", async () => {
		await labeler().applyVerdicts([{ host: "h.example.invalid", verdict: named("pds-pegasus") }]);
		await labeler().applyMoves([
			{ did: "did:plc:hhh1", host: "h.example.invalid", seq: 1 },
			{ did: "did:plc:hhh2", host: "h.example.invalid", seq: 1 },
		]);
		const { labels } = await labeler().queryLabels(["did:plc:hhh*"]);
		expect(labels.map((l) => l.uri).sort()).toEqual(["did:plc:hhh1", "did:plc:hhh2"]);
		expect((await labeler().queryLabels(["*"])).labels).toEqual([]);
	});

	it("reissues a host's current labels with new seqs, in pages", async () => {
		const host = "r.example.invalid";
		await labeler().applyVerdicts([{ host, verdict: named("pds-pegasus") }]);
		await labeler().applyMoves([
			{ did: "did:plc:rrr1", host, seq: 1 },
			{ did: "did:plc:rrr2", host, seq: 1 },
			{ did: "did:plc:rrr3", host, seq: 1 },
		]);
		const before = (await labeler().stats()).seq;

		const first = await labeler().reissueHost(host, "", 2);
		expect(first).toEqual({ reissued: 2, next: "did:plc:rrr2" });
		const rest = await labeler().reissueHost(host, first.next, 2);
		expect(rest).toEqual({ reissued: 1 });
		expect((await labeler().stats()).seq).toBe(before + 3);

		// Still one current label per account, now carrying the new seqs.
		const { labels } = await labeler().queryLabels(["did:plc:rrr*"]);
		expect(labels.map((l) => [l.uri, l.val])).toEqual([
			["did:plc:rrr1", "pds-pegasus"],
			["did:plc:rrr2", "pds-pegasus"],
			["did:plc:rrr3", "pds-pegasus"],
		]);
		expect(labels.every(verifies)).toBe(true);
	});
});

describe("IdentityDO → LabelerDO", () => {
	it("tracks PLC moves and delivers them through the outbox", async () => {
		await labeler().applyVerdicts([{ host: "i.example.invalid", verdict: named("pds-custos") }]);
		const changed = await identity().applyPlcMoves([
			{ seq: 100, did: "did:plc:iii", host: "i.example.invalid" },
			// Bluesky-hosted accounts aren't tracked.
			{ seq: 101, did: "did:plc:bskyuser", host: "amanita.us-east.host.bsky.network" },
		]);
		expect(changed).toBe(1);
		expect(await identity().getHost("did:plc:bskyuser")).toBeNull();
		await identity().drainOutbox();
		expect(await current("did:plc:iii")).toEqual(["pds-custos"]);
		expect((await identity().stats()).outbox).toBe(0);

		// Moving to Bluesky removes the member and the label.
		await identity().applyPlcMoves([
			{ seq: 102, did: "did:plc:iii", host: "porcini.us-east.host.bsky.network" },
		]);
		await identity().drainOutbox();
		expect(await identity().getHost("did:plc:iii")).toBeNull();
		expect(await current("did:plc:iii")).toEqual([]);
	});

	it("bootstraps a host from listRepos, keeping only DIDs whose documents agree", async () => {
		const host = "j.example.invalid";
		const fakeFetch = (async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.pathname === "/xrpc/com.atproto.sync.listRepos") {
				return Response.json({
					repos: [
						{ did: "did:plc:jjjgood", active: true },
						{ did: "did:plc:jjjliar", active: true },
						{ did: "did:plc:jjjinactive", active: false },
					],
				});
			}
			const did = url.pathname.slice(1);
			const endpoint =
				did === "did:plc:jjjgood" ? `https://${host}` : "https://elsewhere.example.invalid";
			return Response.json({
				id: did,
				service: [
					{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: endpoint },
				],
			});
		}) as typeof fetch;

		await identity().syncHost(host);
		// Earlier tests queued syncs for other hosts; run them all through the fake.
		await runInDurableObject(identity(), async (instance: IdentityDO) => {
			for (let i = 0; i < 50 && instance.stats().syncJobs.length > 0; i++)
				await instance.runSyncStep(fakeFetch);
		});
		await identity().drainOutbox();
		expect(await identity().getHost("did:plc:jjjgood")).toBe(host);
		expect(await identity().getHost("did:plc:jjjliar")).toBeNull();
		expect(await identity().getHost("did:plc:jjjinactive")).toBeNull();

		// Labelling the host afterwards relabels the members LabelerDO already knows.
		await labeler().applyVerdicts([{ host, verdict: named("pds-tidepool") }]);
		await runDurableObjectAlarm(labeler());
		expect(await current("did:plc:jjjgood")).toEqual(["pds-tidepool"]);
		expect((await identity().listMembers(host)).dids).toEqual(["did:plc:jjjgood"]);
	});

	it("takes turns between sync jobs so a large host doesn't block small ones", async () => {
		const big = "big.example.invalid";
		const small = "small.example.invalid";
		const fetched: string[] = [];
		const fakeFetch = (async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.pathname === "/xrpc/com.atproto.sync.listRepos") {
				fetched.push(url.hostname);
				if (url.hostname === small) {
					return Response.json({ repos: [{ did: "did:plc:smallone", active: true }] });
				}
				// The big host always has another page.
				const page = Number(url.searchParams.get("cursor") ?? 0) + 1;
				return Response.json({
					cursor: String(page),
					repos: [{ did: `did:plc:big${page}`, active: true }],
				});
			}
			const did = url.pathname.slice(1);
			const endpoint = `https://${did.startsWith("did:plc:big") ? big : small}`;
			return Response.json({
				id: did,
				service: [
					{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: endpoint },
				],
			});
		}) as typeof fetch;

		// Its own instance, so jobs queued by earlier tests don't interfere.
		const sync = exports.IdentityDO.getByName("sync-turns");
		await sync.syncHost(big);
		await runInDurableObject(sync, async (instance: IdentityDO) => {
			// Give the big host a head start.
			await instance.runSyncStep(fakeFetch);
			await instance.runSyncStep(fakeFetch);
		});
		await sync.syncHost(small);
		await runInDurableObject(sync, async (instance: IdentityDO) => {
			await instance.runSyncStep(fakeFetch);
			await instance.runSyncStep(fakeFetch);
			expect(instance.stats().syncJobs).toEqual([big]);
		});
		expect(fetched).toEqual([big, big, small, big]);
		expect(await sync.getHost("did:plc:smallone")).toBe(small);
	});

	it("retries a failed listRepos page from its cursor, then drops the host after repeated failures", async () => {
		const host = "flaky.example.invalid";
		let failing = false;
		const requested: (string | null)[] = [];
		const fakeFetch = (async (input: RequestInfo | URL) => {
			const url = new URL(input instanceof Request ? input.url : input);
			if (url.pathname === "/xrpc/com.atproto.sync.listRepos") {
				requested.push(url.searchParams.get("cursor"));
				if (failing) return new Response("nope", { status: 502 });
				const cursor = url.searchParams.get("cursor");
				return cursor
					? Response.json({ repos: [{ did: "did:plc:flakytwo", active: true }] })
					: Response.json({ cursor: "p2", repos: [{ did: "did:plc:flakyone", active: true }] });
			}
			const did = url.pathname.slice(1);
			return Response.json({
				id: did,
				service: [
					{
						id: "#atproto_pds",
						type: "AtprotoPersonalDataServer",
						serviceEndpoint: `https://${host}`,
					},
				],
			});
		}) as typeof fetch;

		const sync = exports.IdentityDO.getByName("sync-retry");
		await sync.syncHost(host);
		await runInDurableObject(sync, async (instance: IdentityDO) => {
			let now = Date.now();
			await instance.runSyncStep(fakeFetch, now); // page 1
			failing = true;
			await instance.runSyncStep(fakeFetch, now); // page 2 fails
			await instance.runSyncStep(fakeFetch, now); // backing off: no request
			expect(requested).toEqual([null, "p2"]);
			expect(instance.stats().syncJobs).toEqual([host]);

			failing = false;
			now += 60 * 60 * 1000;
			await instance.runSyncStep(fakeFetch, now); // resumes at page 2
			expect(requested).toEqual([null, "p2", "p2"]);
			expect(instance.stats().syncJobs).toEqual([]);

			// A host that keeps failing is dropped after five tries.
			failing = true;
			await instance.syncHost(host);
			for (let i = 0; i < 5; i++) {
				now += 60 * 60 * 1000;
				await instance.runSyncStep(fakeFetch, now);
			}
			expect(instance.stats().syncJobs).toEqual([]);
		});
		expect(await sync.getHost("did:plc:flakyone")).toBe(host);
		expect(await sync.getHost("did:plc:flakytwo")).toBe(host);
	});
});

describe("Worker routes", () => {
	it("serves queryLabels with sig as $bytes", async () => {
		await labeler().applyVerdicts([
			{ host: "k.example.invalid", verdict: named("pds-streamplace") },
		]);
		await labeler().applyMoves([{ did: "did:plc:kkk", host: "k.example.invalid", seq: 1 }]);
		const res = await exports.default.fetch(
			"https://labeler.test/xrpc/com.atproto.label.queryLabels?uriPatterns=did:plc:kkk",
		);
		expect(res.status).toBe(200);
		const body = (await res.json()) as { labels: LabelJson[] };
		expect(body.labels[0]?.val).toBe("pds-streamplace");
		expect(typeof body.labels[0]?.sig.$bytes).toBe("string");
		expect(verifies(body.labels[0]!)).toBe(true);
	});

	it("requires uriPatterns", async () => {
		const res = await exports.default.fetch(
			"https://labeler.test/xrpc/com.atproto.label.queryLabels",
		);
		expect(res.status).toBe(400);
	});

	it("protects admin routes", async () => {
		const res = await exports.default.fetch("https://labeler.test/admin/stats", { method: "POST" });
		expect(res.status).toBe(401);
		const ok = await exports.default.fetch("https://labeler.test/admin/stats", {
			method: "POST",
			headers: { authorization: "Bearer test-admin-token" },
		});
		expect(ok.status).toBe(200);
	});

	it("replays labels on subscribeLabels and then streams live ones", async () => {
		await labeler().applyVerdicts([{ host: "l.example.invalid", verdict: named("pds-millipds") }]);
		await labeler().applyMoves([{ did: "did:plc:lll1", host: "l.example.invalid", seq: 1 }]);

		const res = await exports.default.fetch(
			"https://labeler.test/xrpc/com.atproto.label.subscribeLabels?cursor=0",
			{
				headers: { upgrade: "websocket" },
			},
		);
		const ws = res.webSocket;
		expect(ws).toBeTruthy();
		ws!.accept();
		const frames: { seq: number; uri: string; val: string; neg?: boolean }[] = [];
		ws!.addEventListener("message", async (event) => {
			const bytes = await toBytes(event.data);
			const [header, rest] = decodeFirst(bytes);
			expect(header).toEqual({ op: 1, t: "#labels" });
			const [body] = decodeFirst(rest) as [
				{ seq: number; labels: { uri: string; val: string; neg?: boolean }[] },
				unknown,
			];
			for (const label of body.labels) frames.push({ seq: body.seq, ...label });
		});

		const head = (await labeler().stats()).seq;
		await expect.poll(() => frames.length, { timeout: 2000 }).toBe(head);
		await labeler().applyMoves([{ did: "did:plc:lll2", host: "l.example.invalid", seq: 1 }]);
		await expect.poll(() => frames.at(-1)?.uri, { timeout: 2000 }).toBe("did:plc:lll2");
		// Every seq exactly once, in order.
		expect(frames.map((f) => f.seq)).toEqual(Array.from({ length: head + 1 }, (_, i) => i + 1));
		ws!.close();
	});

	it("rejects future cursors", async () => {
		const res = await exports.default.fetch(
			"https://labeler.test/xrpc/com.atproto.label.subscribeLabels?cursor=999999",
			{
				headers: { upgrade: "websocket" },
			},
		);
		const ws = res.webSocket!;
		ws.accept();
		const errors: unknown[] = [];
		ws.addEventListener("message", async (event) => {
			const [header, rest] = decodeFirst(await toBytes(event.data));
			errors.push({ header, body: decodeFirst(rest)[0] });
		});
		await expect.poll(() => errors.length, { timeout: 2000 }).toBe(1);
		expect(errors[0]).toMatchObject({ header: { op: -1 }, body: { error: "FutureCursor" } });
	});
});
