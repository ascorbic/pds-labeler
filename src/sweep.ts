import { isBlueskyHost } from "./classifier/classify.ts";
import { isValidHostname } from "./classifier/probe.ts";

interface RelayHost {
	hostname?: unknown;
	status?: unknown;
}

/** Statuses worth probing. Offline and banned hosts are skipped. */
const PROBE_STATUSES = new Set(["active", "idle"]);

/** List the non-Bluesky hosts a relay knows about that are worth probing. */
export async function listProbeableHosts(
	relayUrl: string,
	fetcher: typeof fetch = fetch,
): Promise<string[]> {
	const hosts = new Set<string>();
	let cursor: string | undefined;
	// Bounded in case a relay's cursor never terminates.
	for (let page = 0; page < 100; page++) {
		const url = new URL("/xrpc/com.atproto.sync.listHosts", relayUrl);
		url.searchParams.set("limit", "1000");
		if (cursor) url.searchParams.set("cursor", cursor);
		const res = await fetcher(url, { signal: AbortSignal.timeout(30_000) });
		if (!res.ok) throw new Error(`listHosts failed: ${res.status}`);
		const body = (await res.json()) as { cursor?: string; hosts?: RelayHost[] };
		for (const h of body.hosts ?? []) {
			if (typeof h.hostname !== "string" || typeof h.status !== "string") continue;
			const host = h.hostname.toLowerCase();
			if (!PROBE_STATUSES.has(h.status) || isBlueskyHost(host) || !isValidHostname(host)) continue;
			hosts.add(host);
		}
		if (!body.cursor || !body.hosts?.length || body.cursor === cursor) break;
		cursor = body.cursor;
	}
	return [...hosts];
}
