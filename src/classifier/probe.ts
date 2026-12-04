import type { ProbeResponse, Prober } from "./classify.ts";

const USER_AGENT = "pds-labeler (+https://github.com/ascorbic/pds-labeler)";
const MAX_BODY_BYTES = 16 * 1024;
const TIMEOUT_MS = 8_000;

/** Hostnames from the relay are untrusted: only accept plain DNS names. */
export function isValidHostname(host: string): boolean {
	if (host.length > 253) return false;
	if (!/^[a-z0-9.-]+$/.test(host)) return false;
	if (host === "localhost" || host.endsWith(".localhost")) return false;
	// No bare IPv4 addresses.
	if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
	return (
		host.includes(".") && host.split(".").every((part) => part.length > 0 && part.length <= 63)
	);
}

async function readCapped(res: Response): Promise<string> {
	if (!res.body) return "";
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	while (total < MAX_BODY_BYTES) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
		total += value.byteLength;
	}
	await reader.cancel().catch(() => {});
	const buf = new Uint8Array(Math.min(total, MAX_BODY_BYTES));
	let offset = 0;
	for (const chunk of chunks) {
		const slice = chunk.subarray(0, buf.byteLength - offset);
		buf.set(slice, offset);
		offset += slice.byteLength;
		if (offset >= buf.byteLength) break;
	}
	return new TextDecoder().decode(buf);
}

/** A Prober that makes real HTTPS requests to `host`. */
export function httpProber(host: string, fetcher: typeof fetch = fetch): Prober {
	return async (path) => {
		try {
			const res = await fetcher(`https://${host}${path}`, {
				headers: {
					"user-agent": USER_AGENT,
					accept: "application/json, text/plain;q=0.9, */*;q=0.5",
				},
				redirect: "follow",
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			const headers: Record<string, string> = {};
			res.headers.forEach((value, key) => {
				headers[key.toLowerCase()] = value;
			});
			return { status: res.status, headers, body: await readCapped(res) } satisfies ProbeResponse;
		} catch {
			return null;
		}
	};
}
