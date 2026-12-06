import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { isAllowedLogin } from "../src/env";
import { createServer } from "../src/server";
import { fetchDiff, fetchSuggest, ZEN_DIFF_URL, ZEN_SUGGEST_URL, type ZenObject } from "../src/zen";
import { fixture, MERCHANT, TAG_CAFE } from "./fixture";

const TOKEN = "synthetic-zen-token";

type Suggest = (items: Record<string, unknown>[]) => Promise<ZenObject[]>;

async function rpc(
	method: string,
	params: Record<string, unknown>,
	loadDiff = async () => fixture(),
	suggest: Suggest = async () => [],
) {
	const handler = createMcpHandler(() =>
		createServer({ loadDiff, pushDiff: async () => ({}), suggest, previewKey: "k" }),
	);
	const req = new Request("http://localhost/mcp", {
		method: "POST",
		headers: {
			Host: "localhost",
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	const res = await handler.fetch(req);
	const body = await res.text();
	const data = body.startsWith("{") ? body : body.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
	return JSON.parse(data);
}

describe("MCP", () => {
	it("перечисляет семь инструментов", async () => {
		const r = await rpc("tools/list", {});
		expect(r.result.tools.map((t: { name: string }) => t.name).sort()).toEqual([
			"zen_dictionaries",
			"zen_diff",
			"zen_find_transactions",
			"zen_get",
			"zen_suggest",
			"zen_write_commit",
			"zen_write_preview",
		]);
	});

	it("zen_find_transactions через протокол", async () => {
		const r = await rpc("tools/call", {
			name: "zen_find_transactions",
			arguments: { date_from: "2026-01-01", date_to: "2026-01-31", text: "latte" },
		});
		const out = JSON.parse(r.result.content[0].text);
		expect(out.transactions.map((t: { id: string }) => t.id)).toEqual(["t-2"]);
	});

	it("initialize отдаёт instructions", async () => {
		const r = await rpc("initialize", {
			protocolVersion: "2025-06-18",
			capabilities: {},
			clientInfo: { name: "test", version: "0" },
		});
		expect(r.result.instructions).toContain("zen_write_preview");
	});

	it("zen_find_transactions: equal вместе с from — ошибка валидации", async () => {
		const r = await rpc("tools/call", {
			name: "zen_find_transactions",
			arguments: { date_from: "2026-01-01", date_to: "2026-01-31", outcome: { equal: 10, from: 1 } },
		});
		expect(r.error ?? r.result.isError).toBeTruthy();
	});

	it("zen_diff без types — ошибка валидации", async () => {
		const r = await rpc("tools/call", { name: "zen_diff", arguments: { types: [] } });
		expect(r.error ?? r.result.isError).toBeTruthy();
	});

	it("каждый вызов читает diff заново", async () => {
		const load = vi.fn(async () => fixture());
		await rpc("tools/call", { name: "zen_dictionaries", arguments: {} }, load);
		await rpc("tools/call", { name: "zen_dictionaries", arguments: {} }, load);
		expect(load).toHaveBeenCalledTimes(2);
	});

	it("zen_suggest: ответ как есть, в порядке запроса, с названиями из diff", async () => {
		const suggest = vi.fn<Suggest>(async (items) =>
			items.map((item) =>
				item.payee === "Corner"
					? { payee: "Corner Shop", merchant: MERCHANT, tag: [TAG_CAFE], merchantVenue: "venue-1" }
					: { payee: item.payee, merchant: null, tag: null },
			),
		);
		const items = [{ payee: "Corner", outcome: 5 }, { payee: "Unknown" }];
		const r = await rpc("tools/call", { name: "zen_suggest", arguments: { items } }, undefined, suggest);
		expect(suggest).toHaveBeenCalledWith(items);
		expect(JSON.parse(r.result.content[0].text).suggestions).toEqual([
			{
				payee: "Corner",
				suggestion: { payee: "Corner Shop", merchant: MERCHANT, tag: [TAG_CAFE], merchantVenue: "venue-1" },
				labels: { tag: ["Cafe"], merchant: "Corner Shop" },
			},
			{
				payee: "Unknown",
				suggestion: { payee: "Unknown", merchant: null, tag: null },
				labels: { tag: null, merchant: null },
			},
		]);
	});

	it("zen_suggest: пустая операция, пустой payee и больше 40 — ошибка валидации; без payee — можно", async () => {
		const suggest = vi.fn<Suggest>(async () => []);
		for (const items of [[{}], [{ payee: null }], [{ tag: [] }], [{ payee: " " }], Array.from({ length: 41 }, () => ({ payee: "x" }))]) {
			const r = await rpc("tools/call", { name: "zen_suggest", arguments: { items } }, undefined, suggest);
			expect(r.error ?? r.result.isError).toBeTruthy();
		}
		expect(suggest).not.toHaveBeenCalled();
		const ok = vi.fn<Suggest>(async () => [{ merchant: MERCHANT, tag: [TAG_CAFE] }]);
		const r = await rpc("tools/call", { name: "zen_suggest", arguments: { items: [{ payee: null, merchant: MERCHANT }] } }, undefined, ok);
		expect(JSON.parse(r.result.content[0].text).suggestions[0]).toMatchObject({ payee: null, labels: { tag: ["Cafe"] } });
	});

	it("ошибка ZenMoney приходит как isError", async () => {
		const r = await rpc("tools/call", { name: "zen_dictionaries", arguments: {} }, async () => {
			throw new Error("ZenMoney API: HTTP 401");
		});
		expect(r.result).toMatchObject({ isError: true, content: [{ text: "ZenMoney API: HTTP 401" }] });
	});
});

describe("fetchDiff", () => {
	it("шлёт токен только в заголовке и просит полный diff", async () => {
		const fetchMock = vi.fn(async () => Response.json(fixture()));
		await fetchDiff(TOKEN, {}, fetchMock as unknown as typeof fetch);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe(ZEN_DIFF_URL);
		expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
		expect(String(init.body)).not.toContain(TOKEN);
		expect(JSON.parse(String(init.body))).toMatchObject({ serverTimestamp: 0 });
	});

	it("в ошибке нет токена", async () => {
		const fetchMock = vi.fn(async () => new Response("unauthorized", { status: 401 }));
		const error = await fetchDiff(TOKEN, {}, fetchMock as unknown as typeof fetch).catch((e) => e);
		expect(error.message).toContain("401");
		expect(error.message).not.toContain(TOKEN);
	});
});

describe("fetchSuggest", () => {
	it("шлёт массив на suggest, токен только в заголовке", async () => {
		const fetchMock = vi.fn(async () => Response.json([{ payee: "a" }]));
		expect(await fetchSuggest(TOKEN, [{ payee: "a" }], fetchMock as unknown as typeof fetch)).toEqual([{ payee: "a" }]);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe(ZEN_SUGGEST_URL);
		expect(new Headers(init.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
		expect(JSON.parse(String(init.body))).toEqual([{ payee: "a" }]);
	});

	it("ответ не той длины — ошибка", async () => {
		const fetchMock = vi.fn(async () => Response.json({ payee: "a" }));
		await expect(fetchSuggest(TOKEN, [{ payee: "a" }], fetchMock as unknown as typeof fetch)).rejects.toThrow(/массивом/);
	});
});

describe("isAllowedLogin", () => {
	it("пускает только заданный логин", () => {
		expect(isAllowedLogin("Owner", "owner")).toBe(true);
		expect(isAllowedLogin("stranger", "owner")).toBe(false);
		expect(isAllowedLogin("owner", "")).toBe(false);
		expect(isAllowedLogin(undefined, "owner")).toBe(false);
	});
});
