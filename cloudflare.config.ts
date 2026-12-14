import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "universal-codemode-mcp",
		compatibilityDate: "2026-01-12",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "src/index.ts",
		observability: {
			logs: {
				enabled: true,
				headSamplingRate: 0.1,
			},
		},
		triggers: [
			triggers.fetch({
				pattern: "cm.dee.ad/*",
				zone: "dee.ad",
			}),
			triggers.scheduled({
				schedule: "0 3 * * 1",
			}),
		],
		env: {
			MAX_EXECUTE_REQUESTS: bindings.text("20"),
			MAX_RESPONSE_CHARS: bindings.text("40000"),
			SPEC_CACHE: bindings.kv({
				id: "62762f4d902845adb323a2596c7397c3",
			}),
			SPEC_BUCKET: bindings.r2({
				name: "codemode-specs",
			}),
			LOADER: bindings.workerLoader(),
		},
	},
});
