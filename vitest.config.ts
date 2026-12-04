import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

// Tests run inside workerd, using the Worker, bindings and compatibility
// settings from cloudflare.config.ts. Secrets get throwaway test values.
export default defineConfig({
	plugins: [
		cloudflareTest({
			config: true,
			miniflare: {
				bindings: {
					LABELER_DID: "did:plc:testlabeler",
					LABELER_SIGNING_KEY: "1f1e8a7e5b0b4d6c2a3e9f8d7c6b5a4938271605f4e3d2c1b0a9988776655443",
					ADMIN_TOKEN: "test-admin-token",
				},
			},
		}),
	],
});
