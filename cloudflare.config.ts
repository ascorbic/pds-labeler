import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "worker-template",
		entrypoint,
		compatibilityDate: "2026-12-01",
		compatibilityFlags: ["nodejs_compat"],
		env: {
			GREETING: bindings.text("Hello from worker-template"),
		},
		observability: {
			enabled: true,
		},
	},
});
