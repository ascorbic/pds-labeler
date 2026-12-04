import { describe, expect, it } from "vite-plus/test";
import {
	classify,
	isBlueskyHost,
	nameFromVersion,
	type ProbeResponse,
} from "../src/classifier/classify.ts";
import { isValidHostname } from "../src/classifier/probe.ts";
import fixtures from "./fixtures/hosts.json";

interface Fixture {
	case: string;
	host: string;
	responses: Record<string, ProbeResponse | null>;
}

/**
 * Real responses captured in the December 2026 survey of non-Bluesky PDS
 * hosts, with the label each host should get.
 */
const expected: Record<string, { label: string | null; software?: string; method?: string }> = {
	cirrus: { label: "pds-cirrus", software: "cirrus", method: "health-name" },
	tranquil: { label: "pds-tranquil", software: "tranquil", method: "health-name" },
	knot: { label: "pds-knot", software: "knot", method: "health-name" },
	cocoon: { label: "pds-cocoon", software: "cocoon", method: "health-name" },
	"ref-express": { label: null, software: "reference", method: "health-express" },
	"ref-npm": { label: null, software: "reference", method: "health-express" },
	"ref-noexpress": { label: null, software: "reference", method: "fallback" },
	rsky: { label: "pds-rsky", software: "rsky", method: "banner" },
	vlpds: { label: "pds-vlpds", software: "vlpds", method: "describe-key" },
	"clojure-unnamed": { label: "pds-clojure", software: "clojure-pds", method: "describe-key" },
	"clojure-named": { label: "pds-clojure", software: "clojure-pds", method: "health-name" },
	custos: { label: "pds-custos", software: "custos", method: "health-name" },
	// A renamed reference PDS: Express wins over the name it reports.
	krisware: { label: null, software: "reference", method: "health-express" },
	// ATCR hold servers fake a reference version.
	atcr: { label: null, software: "unknown", method: "fallback" },
	"rx-sns": { label: null, software: "unknown", method: "fallback" },
	tidepool: { label: "pds-tidepool", software: "tidepool" },
	streamplace: { label: "pds-streamplace", software: "streamplace" },
	socialweb: { label: "pds-socialweb", software: "socialweb-pds" },
	gsv: { label: "pds-other", software: "gsv-pds" },
	didbot: { label: null, software: "unknown" },
	concrnt: { label: "pds-concrnt", software: "concrnt-atproto-bridge" },
	pegasus: { label: "pds-pegasus", software: "pegasus" },
	robby: { label: "pds-other", software: "robby" },
	pdsjs: { label: null, software: "unknown" },
	"empty-health-ref": { label: null },
};

function fixtureProber(fixture: Fixture) {
	const calls: string[] = [];
	const prober = async (path: string) => {
		calls.push(path);
		return fixture.responses[path] ?? null;
	};
	return { prober, calls };
}

describe("classify (survey fixtures)", () => {
	for (const fixture of fixtures as Fixture[]) {
		const want = expected[fixture.case];
		if (fixture.case === "unreachable") continue;
		it(`${fixture.case} (${fixture.host})`, async () => {
			expect(want, `no expectation for ${fixture.case}`).toBeDefined();
			const { prober } = fixtureProber(fixture);
			const verdict = await classify(fixture.host, prober);
			expect(verdict.reachable).toBe(true);
			if (!verdict.reachable || !want) return;
			expect(verdict.label).toBe(want.label);
			if (want.software) expect(verdict.software).toBe(want.software);
			if (want.method) expect(verdict.method).toBe(want.method);
		});
	}

	it("marks hosts with no _health response as unreachable after one probe", async () => {
		const fixture = (fixtures as Fixture[]).find((f) => f.case === "unreachable");
		expect(fixture).toBeDefined();
		const { prober, calls } = fixtureProber(fixture!);
		const verdict = await classify(fixture!.host, prober);
		expect(verdict.reachable).toBe(false);
		expect(calls).toEqual(["/xrpc/_health"]);
	});

	it("stops after _health when the name is there", async () => {
		const fixture = (fixtures as Fixture[]).find((f) => f.case === "tranquil")!;
		const { prober, calls } = fixtureProber(fixture);
		await classify(fixture.host, prober);
		expect(calls).toEqual(["/xrpc/_health"]);
	});

	it("uses host rules without probing", async () => {
		const prober = async () => {
			throw new Error("should not probe");
		};
		const bridgy = await classify("atproto.brid.gy", prober);
		expect(bridgy).toMatchObject({ label: "bridged", method: "hostname", probes: 0 });
		const blacksky = await classify("blacksky.app", prober);
		expect(blacksky).toMatchObject({ label: "pds-rsky", method: "hostname" });
	});

	it("reads x-pds-backend headers", async () => {
		const verdict = await classify("pds.example.com", async (path) =>
			path === "/xrpc/_health"
				? { status: 200, headers: { "x-pds-backend": "rsky" }, body: '{"version":"1.15.3"}' }
				: null,
		);
		expect(verdict).toMatchObject({ label: "pds-rsky", method: "header" });
	});
});

describe("nameFromVersion", () => {
	it.each([
		["tranquil 0.9.1", "tranquil"],
		["cocoon v0.15-0-gec9eb18", "cocoon"],
		["robby/v0.4.0", "robby"],
		["gsv-pds", "gsv-pds"],
		["perohub-mongodb-1", "perohub-mongodb-1"],
		["sqrk!", "sqrk"],
		["pdsd 0.1.0 (78b57db18, built 2026-11-24)", "pdsd"],
		["0.4.6000", null],
		["v0.25.8", null],
		["38ba015527bc", null],
		["abcdef1", null],
		["PDS1.1-ACCT.23", null],
		["SR2-b", null],
		["1.5.1+0f57955", null],
	])("%s → %s", (version, name) => {
		expect(nameFromVersion(version)).toBe(name);
	});
});

describe("hosts", () => {
	it("recognises Bluesky-operated hosts", () => {
		expect(isBlueskyHost("amanita.us-east.host.bsky.network")).toBe(true);
		expect(isBlueskyHost("bsky.social")).toBe(false);
		expect(isBlueskyHost("notbsky.network.example.com")).toBe(false);
	});

	it("rejects hostnames that aren't plain DNS names", () => {
		expect(isValidHostname("pds.mk.gg")).toBe(true);
		expect(isValidHostname("localhost")).toBe(false);
		expect(isValidHostname("10.0.0.1")).toBe(false);
		expect(isValidHostname("evil.com/path")).toBe(false);
		expect(isValidHostname("user@evil.com")).toBe(false);
	});
});
