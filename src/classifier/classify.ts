import { LABELS, labelForName, type LabelValue } from "./vocabulary.ts";

/** One HTTP response, reduced to what the classifier looks at. */
export interface ProbeResponse {
	status: number;
	/** Header names lowercased. */
	headers: Record<string, string>;
	/** Body text, possibly truncated. */
	body: string;
}

/**
 * Fetches a path on the host being classified. Returns `null` when the host
 * couldn't be reached at all (DNS, TLS, connection or timeout failure).
 */
export type Prober = (path: string) => Promise<ProbeResponse | null>;

export type Method =
	| "hostname"
	| "health-express"
	| "health-name"
	| "header"
	| "describe-key"
	| "banner"
	| "fallback";

export type Verdict =
	| {
			reachable: true;
			/** Label to apply to accounts on this host, or null for none. */
			label: LabelValue | null;
			/** What the host appears to run, for display. */
			software: string;
			method: Method;
			/** Short human-readable evidence for the verdict. */
			evidence: string;
			/** Number of HTTP requests made. */
			probes: number;
	  }
	| {
			reachable: false;
			evidence: string;
			probes: number;
	  };

/** Hosts identified by name alone. Checked before any request is made. */
const HOST_RULES: Record<string, { label: LabelValue; software: string }> = {
	"atproto.brid.gy": { label: LABELS.bridged.value, software: "bridgy-fed" },
	// Fronted by a gatekeeper sidecar that answers _health itself; XRPC
	// responses carry `x-pds-backend: rsky`.
	"blacksky.app": { label: LABELS.rsky.value, software: "rsky" },
};

/** Bluesky-operated PDS hosts. Never probed or labelled. */
export function isBlueskyHost(host: string): boolean {
	return host === "bsky.network" || host.endsWith(".bsky.network");
}

/**
 * Extract a software name from a `_health` version string, e.g.
 * `tranquil 0.9.1` → `tranquil`, `robby/v0.4.0` → `robby`, `gsv-pds` → `gsv-pds`.
 *
 * Returns null for bare versions (`0.4.6000`, `v0.25.8`), commit hashes
 * and other strings that don't start with a lowercase name.
 */
export function nameFromVersion(version: string): string | null {
	const match = /^([a-z][a-z0-9_.-]*[a-z0-9!]|[a-z])(?:[ /]|$)/.exec(version.trim());
	if (!match?.[1]) return null;
	const name = match[1];
	// v1.2.3 style versions.
	if (/^v\d/.test(name)) return null;
	// Commit hashes that happen to start with a letter.
	if (/^[0-9a-f]{7,40}$/.test(name)) return null;
	return name.replace(/[^a-z0-9-]/g, "") || null;
}

/** Keys in describeServer that identify an implementation. */
const DESCRIBE_KEYS: [key: string, label: LabelValue, software: string][] = [
	["vlpds", LABELS.vlpds.value, "vlpds"],
	["custos", LABELS.custos.value, "custos"],
	["turnstile", LABELS.clojure.value, "clojure-pds"],
	["availableCommsChannels", LABELS.tranquil.value, "tranquil"],
];

const RSKY_BANNER = "|R.--. ||S.--. ||K.--.";

/** Bare versions used by the reference PDS (npm package and distribution). */
const REFERENCE_VERSION = /^0\.[456]\.\d+$/;

function parseJson(body: string): unknown {
	try {
		return JSON.parse(body);
	} catch {
		return undefined;
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fromBackendHeader(res: ProbeResponse, probes: number): Verdict | null {
	const backend = res.headers["x-pds-backend"];
	if (!backend) return null;
	const name = nameFromVersion(backend.toLowerCase());
	if (!name) return null;
	return {
		reachable: true,
		label: labelForName(name),
		software: name,
		method: "header",
		evidence: `x-pds-backend: ${backend}`,
		probes,
	};
}

/**
 * Classify a host by probing it serially and stopping at the first match:
 * hostname rules, then `/xrpc/_health`, then `describeServer`, then `/`.
 */
export async function classify(host: string, probe: Prober): Promise<Verdict> {
	const rule = HOST_RULES[host];
	if (rule) {
		return {
			reachable: true,
			...rule,
			method: "hostname",
			evidence: `host rule for ${host}`,
			probes: 0,
		};
	}

	// 1. /xrpc/_health
	let probes = 1;
	const health = await probe("/xrpc/_health");
	if (!health) {
		return { reachable: false, evidence: "_health unreachable", probes };
	}

	if (health.headers["x-powered-by"] === "Express") {
		return {
			reachable: true,
			label: null,
			software: "reference",
			method: "health-express",
			evidence: "x-powered-by: Express",
			probes,
		};
	}

	const fromHeader = fromBackendHeader(health, probes);
	if (fromHeader) return fromHeader;

	const healthJson = health.status === 200 ? parseJson(health.body) : undefined;
	const version =
		isRecord(healthJson) && typeof healthJson.version === "string" ? healthJson.version : undefined;
	if (version) {
		const name = nameFromVersion(version);
		if (name) {
			return {
				reachable: true,
				label: labelForName(name),
				software: name,
				method: "health-name",
				evidence: `_health version "${version}"`,
				probes,
			};
		}
	}

	// 2. describeServer
	probes++;
	const describe = await probe("/xrpc/com.atproto.server.describeServer");
	if (describe) {
		const viaHeader = fromBackendHeader(describe, probes);
		if (viaHeader) return viaHeader;
		const json = describe.status === 200 ? parseJson(describe.body) : undefined;
		if (isRecord(json)) {
			for (const [key, label, software] of DESCRIBE_KEYS) {
				if (key in json) {
					return {
						reachable: true,
						label,
						software,
						method: "describe-key",
						evidence: `describeServer has "${key}"`,
						probes,
					};
				}
			}
		}
	}

	// 3. Root banner
	probes++;
	const root = await probe("/");
	if (root?.body.includes(RSKY_BANNER)) {
		return {
			reachable: true,
			label: LABELS.rsky.value,
			software: "rsky",
			method: "banner",
			evidence: "RSKY banner on /",
			probes,
		};
	}

	// Nothing identified it. Bare reference-style versions get no label
	// either way; record what we saw for debugging.
	const looksReference =
		version !== undefined &&
		REFERENCE_VERSION.test(version) &&
		(isRecord(healthJson) && "spacesMigration" in healthJson
			? true
			: (root?.body.trimStart().startsWith("__") ?? false));
	return {
		reachable: true,
		label: null,
		software: looksReference ? "reference" : "unknown",
		method: "fallback",
		evidence: version ? `_health version "${version}"` : `_health status ${health.status}`,
		probes,
	};
}
