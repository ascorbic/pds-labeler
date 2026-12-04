import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

// Tests run inside workerd, using the Worker, bindings and compatibility
// settings from cloudflare.config.ts.
export default defineConfig({
	plugins: [cloudflareTest({ config: true })],
});
