import { env } from "cloudflare:workers";

export default {
	fetch(request) {
		const url = new URL(request.url);
		if (url.pathname === "/api/hello") {
			return Response.json({ hello: "world" });
		}
		return new Response(env.GREETING);
	},
} satisfies ExportedHandler;
