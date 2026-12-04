import { env, exports } from "cloudflare:workers";
import { classify } from "./classifier/classify.ts";
import { httpProber } from "./classifier/probe.ts";
import type { HostVerdict } from "./labeler-do.ts";
import { listProbeableHosts } from "./sweep.ts";

export { IdentityDO } from "./identity-do.ts";
export { LabelerDO } from "./labeler-do.ts";

const VERSION = "pds-labeler 0.1.0";

const labeler = () => exports.LabelerDO.getByName("main");
const identity = () => exports.IdentityDO.getByName("main");

function xrpcError(status: number, error: string, message: string) {
	return Response.json({ error, message }, { status });
}

function isAdmin(request: Request): boolean {
	const token = env.ADMIN_TOKEN;
	if (!token) return false;
	return request.headers.get("authorization") === `Bearer ${token}`;
}

/** Enqueue every probeable host for fingerprinting, then expire hosts that have gone quiet. */
async function sweep(): Promise<number> {
	const hosts = await listProbeableHosts(env.RELAY_URL);
	for (let i = 0; i < hosts.length; i += 100) {
		await env.FINGERPRINT_QUEUE.sendBatch(
			hosts.slice(i, i + 100).map((host) => ({ body: { host } })),
		);
	}
	await labeler().expireStale();
	return hosts.length;
}

async function queryLabels(url: URL): Promise<Response> {
	const params = url.searchParams;
	const uriPatterns = params.getAll("uriPatterns");
	if (uriPatterns.length === 0) return xrpcError(400, "InvalidRequest", "uriPatterns is required");
	const sources = params.getAll("sources");
	if (sources.length > 0 && !sources.includes(env.LABELER_DID)) {
		return Response.json({ labels: [] });
	}
	const limit = Math.min(Math.max(Number(params.get("limit") ?? 50) || 50, 1), 250);
	const cursor = Number(params.get("cursor") ?? 0) || 0;
	const result = await labeler().queryLabels(uriPatterns, limit, cursor);
	return Response.json(result);
}

async function admin(request: Request, url: URL): Promise<Response> {
	if (!isAdmin(request)) return xrpcError(401, "AuthRequired", "Admin token required");
	switch (url.pathname) {
		case "/admin/sweep":
			return Response.json({ queued: await sweep() });
		case "/admin/start":
			await identity().ensureRunning();
			return Response.json(await identity().stats());
		case "/admin/stop":
			await identity().stop();
			return Response.json(await identity().stats());
		case "/admin/stats":
			return Response.json({
				labeler: await labeler().stats(),
				identity: await identity().stats(),
			});
		case "/admin/classify": {
			const host = url.searchParams.get("host");
			if (!host) return xrpcError(400, "InvalidRequest", "host is required");
			const verdict = await classify(host, httpProber(host));
			if (url.searchParams.get("apply") === "1") await labeler().applyVerdicts([{ host, verdict }]);
			return Response.json(verdict);
		}
		case "/admin/reissue": {
			const host = url.searchParams.get("host");
			if (!host) return xrpcError(400, "InvalidRequest", "host is required");
			const after = url.searchParams.get("after") ?? "";
			return Response.json(await labeler().reissueHost(host, after));
		}
		case "/admin/sync": {
			const host = url.searchParams.get("host");
			if (!host) return xrpcError(400, "InvalidRequest", "host is required");
			await identity().syncHost(host);
			return Response.json({ queued: host });
		}
		default:
			return xrpcError(404, "NotFound", "Unknown admin route");
	}
}

export default {
	async fetch(request) {
		const url = new URL(request.url);
		if (request.method === "POST" && url.pathname.startsWith("/admin/")) return admin(request, url);
		if (request.method !== "GET") return xrpcError(405, "InvalidRequest", "Method not allowed");

		switch (url.pathname) {
			case "/":
				return new Response(
					"PDS software labeller: labels atproto accounts by the PDS software their host runs.\nSource: https://github.com/ascorbic/pds-labeler\n",
					{ headers: { "content-type": "text/plain; charset=utf-8" } },
				);
			case "/xrpc/_health":
				return Response.json({ version: VERSION });
			case "/xrpc/com.atproto.label.subscribeLabels":
				return labeler().fetch(request);
			case "/xrpc/com.atproto.label.queryLabels":
				return queryLabels(url);
			case "/hosts.json":
				return Response.json(await labeler().listHosts(), {
					headers: { "cache-control": "public, max-age=300" },
				});
			default:
				if (url.pathname.startsWith("/xrpc/"))
					return xrpcError(501, "MethodNotImplemented", "Method not implemented");
				return new Response("Not found", { status: 404 });
		}
	},

	async scheduled(controller) {
		switch (controller.cron) {
			case "17 4 * * *":
				await sweep();
				break;
			case "43 5 * * 1":
				await identity().syncHosts(await labeler().labelledHosts());
				break;
			default:
				await identity().ensureRunning();
		}
	},

	async queue(batch) {
		const verdicts: HostVerdict[] = await Promise.all(
			batch.messages.map(async (message) => {
				const { host } = message.body;
				return { host, verdict: await classify(host, httpProber(host)) };
			}),
		);
		await labeler().applyVerdicts(verdicts);
		batch.ackAll();
	},
} satisfies ExportedHandler<Cloudflare.Env, { host: string }>;
