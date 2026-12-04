import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";

describe("worker", () => {
	it("responds with a greeting", async () => {
		const response = await SELF.fetch("https://example.com/");
		expect(await response.text()).toBe("Hello from worker-template");
	});

	it("serves the JSON API route", async () => {
		const response = await SELF.fetch("https://example.com/api/hello");
		expect(response.headers.get("content-type")).toContain("application/json");
		expect(await response.json()).toEqual({ hello: "world" });
	});
});
