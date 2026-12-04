import { resolvePdsHost } from "../src/identity/plc.ts";

export const PLC_URL = process.env.PLC_URL ?? "https://plc.directory";

export function requireEnv(name: string): string {
	const value = process.env[name];
	if (!value) {
		console.error(`Missing ${name}. See the README for setup.`);
		process.exit(1);
	}
	return value;
}

export interface Session {
	did: string;
	pds: string;
	accessJwt: string;
}

/** Log in to the labeller account's own PDS with an app password. */
export async function login(did: string, password: string): Promise<Session> {
	const host = await resolvePdsHost(did, PLC_URL);
	if (!host) throw new Error(`Couldn't resolve a PDS for ${did}`);
	const pds = `https://${host}`;
	const res = await fetch(`${pds}/xrpc/com.atproto.server.createSession`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ identifier: did, password }),
	});
	if (!res.ok) throw new Error(`createSession failed: ${res.status} ${await res.text()}`);
	const { accessJwt } = (await res.json()) as { accessJwt: string };
	return { did, pds, accessJwt };
}

/**
 * Call an XRPC procedure. Omit `body` for procedures that take no input:
 * some PDSes reject a body (even `{}`) on those.
 */
export async function xrpc<T = unknown>(
	session: Session,
	method: string,
	body?: unknown,
): Promise<T> {
	const res = await fetch(`${session.pds}/xrpc/${method}`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${session.accessJwt}`,
			...(body === undefined ? {} : { "content-type": "application/json" }),
		},
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await res.text();
	if (!res.ok) throw new Error(`${method} failed: ${res.status} ${text}`);
	return (text ? JSON.parse(text) : {}) as T;
}
