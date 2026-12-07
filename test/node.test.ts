// Node: KV на SQLite и порты. Полный поток OAuth публичного порта — в oauth.test.ts.
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { createApp, serve } from "../src/http";
import { sqliteKV } from "../src/kv";
import { fixture } from "./fixture";

const ORIGIN = "https://zen.example";
const TOKEN = "synthetic-zen-token";

describe("sqliteKV", () => {
	it("отдаёт текст и json, пропавший ключ — null", async () => {
		const kv = sqliteKV(":memory:");
		await kv.put("a", JSON.stringify({ x: 1 }));
		expect(await kv.get("a")).toBe('{"x":1}');
		expect(await kv.get("a", { type: "json" })).toEqual({ x: 1 });
		expect(await kv.get("a", "json")).toEqual({ x: 1 });
		await kv.delete("a");
		expect(await kv.get("a")).toBeNull();
	});

	it("expirationTtl: ключ живёт ровно свой срок", async () => {
		let now = 1_000_000;
		const kv = sqliteKV(":memory:", () => now);
		await kv.put("t", "1", { expirationTtl: 60 });
		now += 59_000;
		expect(await kv.get("t")).toBe("1");
		now += 2_000;
		expect(await kv.get("t")).toBeNull();
		expect((await kv.list({ prefix: "t" })).keys).toEqual([]);
	});

	it("list: префикс и страницы по курсору", async () => {
		const kv = sqliteKV(":memory:");
		for (const key of ["c:1", "c:2", "c:3", "x:1"]) await kv.put(key, "v");
		const first = await kv.list({ prefix: "c:", limit: 2 });
		expect(first.keys.map((k) => k.name)).toEqual(["c:1", "c:2"]);
		expect(first.list_complete).toBe(false);
		const second = await kv.list({ prefix: "c:", limit: 2, cursor: (first as { cursor: string }).cursor });
		expect(second.keys.map((k) => k.name)).toEqual(["c:3"]);
		expect(second.list_complete).toBe(true);
	});
});

function makeEnv(): Env {
	return {
		OAUTH_KV: sqliteKV(":memory:"),
		ZENMONEY_TOKEN: TOKEN,
		GITHUB_CLIENT_ID: "gh-client",
		GITHUB_CLIENT_SECRET: "gh-secret",
		COOKIE_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef", // gitleaks:allow — тестовый ключ
		ALLOWED_GITHUB_LOGIN: "owner-login",
		PREVIEW_HMAC_KEY: "k",
	};
}

function rpc(url: string, host: string, headers: Record<string, string> = {}) {
	return new Request(url, {
		method: "POST",
		headers: {
			Host: host,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			...headers,
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "zen_dictionaries", arguments: {} },
		}),
	});
}

afterEach(() => vi.unstubAllGlobals());

describe("публичный порт", () => {
	const { publicHandler } = createApp(makeEnv(), ORIGIN);

	it("/mcp без токена — 401", async () => {
		const res = await publicHandler(rpc(`${ORIGIN}/mcp`, "zen.example"));
		expect(res.status).toBe(401);
	});

	it("/mcp с чужим токеном — 401", async () => {
		const res = await publicHandler(rpc(`${ORIGIN}/mcp`, "zen.example", { Authorization: "Bearer a:b:c" }));
		expect(res.status).toBe(401);
	});

	it("resource — публичный адрес", async () => {
		const res = await publicHandler(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`));
		expect(await res.json()).toMatchObject({ resource: `${ORIGIN}/mcp` });
	});
});

describe("локальный порт", () => {
	const { localHandler } = createApp(makeEnv(), ORIGIN);

	it("/mcp без OAuth отдаёт инструменты", async () => {
		const zen = vi.fn(async () => Response.json(fixture()));
		vi.stubGlobal("fetch", zen);
		const res = await localHandler(rpc("http://127.0.0.1:8791/mcp", "127.0.0.1:8791"));
		expect(res.status).toBe(200);
		const body = await res.text();
		expect(body).toContain("Corner Shop");
		expect(body).not.toContain(TOKEN);
		expect(zen).toHaveBeenCalledOnce();
	});

	it("чужой Host — 403 (DNS rebinding)", async () => {
		const res = await localHandler(rpc("http://evil.example:8791/mcp", "evil.example:8791"));
		expect(res.status).toBe(403);
	});

	it("маршрутов OAuth нет", async () => {
		for (const path of ["/authorize", "/token", "/register", "/.well-known/oauth-authorization-server"]) {
			const res = await localHandler(new Request(`http://127.0.0.1:8791${path}`, { headers: { Host: "127.0.0.1:8791" } }));
			expect(res.status).toBe(404);
		}
	});
});

describe("локальный порт под ключом", () => {
	const KEY = "synthetic-local-key";
	const { localHandler } = createApp(makeEnv(), ORIGIN, KEY);
	const withAuth = (auth?: string) =>
		rpc("http://127.0.0.1:8791/mcp", "127.0.0.1:8791", auth === undefined ? {} : { Authorization: auth });

	it("без ключа и с чужим — 401, Дзен не трогается", async () => {
		const zen = vi.fn(async () => Response.json(fixture()));
		vi.stubGlobal("fetch", zen);
		for (const auth of [undefined, "Bearer wrong", `Bearer ${KEY}x`, KEY]) {
			expect((await localHandler(withAuth(auth))).status).toBe(401);
		}
		expect(zen).not.toHaveBeenCalled();
	});

	it("с ключом — инструменты", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => Response.json(fixture())));
		const res = await localHandler(withAuth(`Bearer ${KEY}`));
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("Corner Shop");
	});
});

describe("serve", () => {
	function raw(port: number, path: string, headers: Record<string, string> = {}) {
		return new Promise<{ status: number; body: string }>((resolve, reject) => {
			const req = request({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
				let body = "";
				res.on("data", (c) => (body += c));
				res.on("end", () => resolve({ status: res.statusCode!, body }));
			});
			req.on("error", reject);
			req.end();
		});
	}

	it("цель запроса не подменяет origin, большое тело — 413", async () => {
		const seen: string[] = [];
		const server = serve(async (req) => {
			seen.push(req.url);
			return new Response("ok");
		}, () => ORIGIN);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as AddressInfo;
		try {
			expect((await raw(port, "/mcp?x=1")).status).toBe(200);
			expect((await raw(port, "//evil.example/authorize")).status).toBe(400);
			expect((await raw(port, "http://127.0.0.1:8791/mcp")).status).toBe(400);
			expect((await raw(port, "/mcp", { "Content-Length": String(5 * 1024 * 1024) })).status).toBe(413);
			expect(seen).toEqual([`${ORIGIN}/mcp?x=1`]);
		} finally {
			server.close();
		}
	});
});
