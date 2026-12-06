import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
	resolve: {
		alias: {
			"cloudflare:workers": fileURLToPath(new URL("./src/cloudflare-workers.stub.ts", import.meta.url)),
		},
	},
	// Иначе зависимость грузится мимо алиаса.
	test: { server: { deps: { inline: ["@cloudflare/workers-oauth-provider"] } } },
});
