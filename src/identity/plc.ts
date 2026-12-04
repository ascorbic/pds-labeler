/** Hostname of a PDS endpoint URL, lowercased, or null if it isn't a usable https URL. */
export function hostFromEndpoint(endpoint: unknown): string | null {
	if (typeof endpoint !== "string") return null;
	try {
		const url = new URL(endpoint);
		if (url.protocol !== "https:") return null;
		return url.hostname.toLowerCase();
	} catch {
		return null;
	}
}

/**
 * What a PLC operation says about an account's PDS.
 * - `host`: the account's PDS host after this operation, or null when the
 *   operation leaves it with none (tombstone, or no/invalid endpoint).
 */
export interface PlcMove {
	seq: number;
	did: string;
	host: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse one message from `plc.directory/export/stream`. Returns null for
 * messages that aren't operations, and for nullified operations.
 */
export function parseStreamMessage(data: string): PlcMove | null {
	let msg: unknown;
	try {
		msg = JSON.parse(data);
	} catch {
		return null;
	}
	if (!isRecord(msg) || msg.type !== "sequenced_op") return null;
	if (typeof msg.seq !== "number" || typeof msg.did !== "string" || !msg.did.startsWith("did:plc:"))
		return null;
	if (msg.nullified === true) return null;
	const op = msg.operation;
	if (!isRecord(op)) return null;

	let host: string | null = null;
	if (op.type === "plc_operation") {
		const services = isRecord(op.services) ? op.services : {};
		const pds = isRecord(services.atproto_pds) ? services.atproto_pds : undefined;
		host = pds?.type === "AtprotoPersonalDataServer" ? hostFromEndpoint(pds.endpoint) : null;
	} else if (op.type === "create") {
		// Legacy genesis operation format.
		host = hostFromEndpoint(op.service);
	} else if (op.type !== "plc_tombstone") {
		return null;
	}
	return { seq: msg.seq, did: msg.did, host };
}

/** Read the `#atproto_pds` endpoint host from a DID document. */
export function pdsHostFromDidDocument(doc: unknown): string | null {
	if (!isRecord(doc) || !Array.isArray(doc.service)) return null;
	for (const service of doc.service) {
		if (!isRecord(service)) continue;
		const id = typeof service.id === "string" ? service.id : "";
		if (
			(id === "#atproto_pds" || id.endsWith("#atproto_pds")) &&
			service.type === "AtprotoPersonalDataServer"
		) {
			return hostFromEndpoint(service.serviceEndpoint);
		}
	}
	return null;
}

/**
 * Resolve a DID's current PDS host. Returns undefined when resolution fails
 * (so callers can tell "no PDS" from "couldn't check").
 */
export async function resolvePdsHost(
	did: string,
	plcUrl: string,
	fetcher: typeof fetch = fetch,
): Promise<string | null | undefined> {
	let url: string;
	if (did.startsWith("did:plc:")) {
		url = `${plcUrl}/${did}`;
	} else if (did.startsWith("did:web:")) {
		const domain = decodeURIComponent(did.slice("did:web:".length));
		// did:web with paths isn't valid for atproto.
		if (domain.includes(":") || domain.includes("/")) return null;
		url = `https://${domain}/.well-known/did.json`;
	} else {
		return null;
	}
	try {
		const res = await fetcher(url, {
			signal: AbortSignal.timeout(8_000),
			headers: { accept: "application/json" },
		});
		if (res.status === 404 || res.status === 410) return null;
		if (!res.ok) return undefined;
		return pdsHostFromDidDocument(await res.json());
	} catch {
		return undefined;
	}
}
