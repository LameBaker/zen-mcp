// Рамки проекта, которые проверяются по исходникам.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const sources = readdirSync(join(root, "src")).map((f) => [f, readFileSync(join(root, "src", f), "utf8")] as const);

describe("рамки", () => {
	it("в src нет console.*", () => {
		for (const [file, code] of sources) expect(code, file).not.toMatch(/console\./);
	});

	it("в stderr пишет только note() в http.ts", () => {
		for (const [file, code] of sources) {
			expect(code.match(/process\.std(err|out)/g)?.length ?? 0, file).toBe(file === "http.ts" ? 1 : 0);
		}
	});
});
