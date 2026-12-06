// Фильтр непубличных адресов ставится глобально, поэтому живёт в своём файле (vitest изолирует файлы).
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { installStrictPublicFetch, isPublicAddress } from "../src/public-fetch";

describe("isPublicAddress", () => {
	it.each([
		["127.0.0.1", false],
		["10.1.2.3", false],
		["172.20.0.5", false],
		["192.168.1.1", false],
		["169.254.169.254", false],
		["100.64.0.1", false],
		["0.0.0.0", false],
		["::1", false],
		["::", false],
		["fd00::1", false],
		["fe80::1", false],
		["::ffff:127.0.0.1", false],
		["::7f00:1", false],
		["64:ff9b::7f00:1", false],
		["2002:7f00:1::", false],
		["1.1.1.1", true],
		["140.82.112.3", true],
		["2606:4700::1111", true],
		["::ffff:1.1.1.1", true],
	])("%s → %s", (address, expected) => {
		expect(isPublicAddress(address)).toBe(expected);
	});
});

describe("installStrictPublicFetch", () => {
	it("fetch на петлю отказывает до отправки запроса", async () => {
		let hits = 0;
		const server = createServer((_, res) => {
			hits++;
			res.end("ok");
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		try {
			installStrictPublicFetch();
			const error = await fetch(`http://127.0.0.1:${port}/`).then(
				() => null,
				(e: Error) => e,
			);
			expect((error?.cause as Error | undefined)?.message).toMatch(/непубличный адрес 127\.0\.0\.1/);
			// Имя отсекается ещё в lookup, до соединения.
			const byName = await fetch(`http://localhost:${port}/`).then(
				() => null,
				(e: Error) => e,
			);
			expect((byName?.cause as Error | undefined)?.message).toMatch(/нет публичных адресов/);
			expect(hits).toBe(0);
		} finally {
			server.close();
		}
	});
});
