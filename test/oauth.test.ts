// Весь поток входа через публичный порт Node на KV в памяти: GitHub и ZenMoney замоканы.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { createApp } from "../src/http";
import { sqliteKV } from "../src/kv";
import { fixture } from "./fixture";

const ORIGIN = "http://localhost:8788";
const CLIENT_REDIRECT = "https://client.example/callback";
const OWNER = "owner-login";

function makeEnv(): Env {
	return {
		OAUTH_KV: sqliteKV(":memory:"),
		ZENMONEY_TOKEN: "synthetic-zen-token",
		GITHUB_CLIENT_ID: "gh-client",
		GITHUB_CLIENT_SECRET: "gh-secret",
		COOKIE_ENCRYPTION_KEY: "0123456789abcdef0123456789abcdef", // gitleaks:allow — тестовый ключ
		ALLOWED_GITHUB_LOGIN: OWNER,
		PREVIEW_HMAC_KEY: "unused",
	};
}

const apps = new WeakMap<Env, ReturnType<typeof createApp>>();

function entry(req: Request, env: Env) {
	if (!apps.has(env)) apps.set(env, createApp(env, ORIGIN));
	return apps.get(env)!.publicHandler(req);
}

// Простая банка cookie: только имя=значение, этого хватает библиотеке.
class Jar {
	private cookies = new Map<string, string>();
	take(res: Response) {
		for (const line of res.headers.getSetCookie()) {
			const [pair] = line.split(";");
			const i = pair.indexOf("=");
			const name = pair.slice(0, i).trim();
			const value = pair.slice(i + 1);
			if (/Max-Age=0/i.test(line) || value === "") this.cookies.delete(name);
			else this.cookies.set(name, value);
		}
	}
	header() {
		return [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
	}
}

async function call(env: Env, path: string, init: RequestInit = {}, jar?: Jar) {
	const headers = new Headers(init.headers);
	headers.set("Host", "localhost:8788");
	if (jar) headers.set("Cookie", jar.header());
	const res = await entry(new Request(ORIGIN + path, { ...init, headers, redirect: "manual" }), env);
	jar?.take(res);
	return res;
}

async function s256(verifier: string) {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
	return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function mockUpstream(login: string) {
	const real = globalThis.fetch;
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input instanceof Request ? input.url : input);
			if (url.startsWith("https://github.com/login/oauth/access_token")) {
				return Response.json({ access_token: "gh-token" });
			}
			if (url.startsWith("https://api.github.com/user")) return Response.json({ login });
			if (url.startsWith("https://api.zenmoney.ru/")) return Response.json(fixture());
			return real(input, init);
		}),
	);
}

afterEach(() => vi.unstubAllGlobals());

async function signIn(env: Env, login: string) {
	mockUpstream(login);
	const jar = new Jar();

	const reg = await call(env, "/register", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			redirect_uris: [CLIENT_REDIRECT],
			client_name: "Test <Client>",
			token_endpoint_auth_method: "none",
		}),
	});
	expect(reg.status).toBe(201);
	const { client_id } = (await reg.json()) as { client_id: string };

	const verifier = crypto.randomUUID() + crypto.randomUUID();
	const q = new URLSearchParams({
		response_type: "code",
		client_id,
		redirect_uri: CLIENT_REDIRECT,
		state: "client-state",
		code_challenge: await s256(verifier),
		code_challenge_method: "S256",
		resource: `${ORIGIN}/mcp`,
	});
	const page = await call(env, `/authorize?${q}`, {}, jar);
	expect(page.status).toBe(200);
	const html = await page.text();
	expect(html).toContain("Test &#60;Client&#62;");
	const handle = /name="handle" value="([^"]+)"/.exec(html)![1];

	const approve = await call(
		env,
		"/authorize",
		{ method: "POST", body: new URLSearchParams({ handle, decision: "approve" }) },
		jar,
	);
	expect(approve.status).toBe(302);
	const gh = new URL(approve.headers.get("Location")!);
	expect(gh.origin + gh.pathname).toBe("https://github.com/login/oauth/authorize");

	const back = await call(env, `/callback?code=gh-code&state=${gh.searchParams.get("state")}`, {}, jar);
	expect(back.status).toBe(302);
	return { client_id, verifier, redirect: new URL(back.headers.get("Location")!) };
}

describe("OAuth", () => {
	it("публикует метаданные ресурса", async () => {
		const res = await call(makeEnv(), "/.well-known/oauth-protected-resource/mcp");
		expect(res.status).toBe(200);
		expect(await res.json()).toMatchObject({ resource: `${ORIGIN}/mcp` });
	});

	it("/mcp без токена — 401", async () => {
		const res = await call(makeEnv(), "/mcp", { method: "POST", body: "{}" });
		expect(res.status).toBe(401);
	});

	it("владелец проходит до инструментов", async () => {
		const env = makeEnv();
		const { client_id, verifier, redirect } = await signIn(env, OWNER);
		expect(redirect.searchParams.get("error")).toBeNull();
		const code = redirect.searchParams.get("code")!;

		const tokenRes = await call(env, "/token", {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				grant_type: "authorization_code",
				code,
				client_id,
				redirect_uri: CLIENT_REDIRECT,
				code_verifier: verifier,
			}),
		});
		expect(tokenRes.status).toBe(200);
		const { access_token } = (await tokenRes.json()) as { access_token: string };

		const mcp = await call(env, "/mcp", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${access_token}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "zen_dictionaries", arguments: {} },
			}),
		});
		expect(mcp.status).toBe(200);
		const body = await mcp.text();
		expect(body).toContain("Corner Shop");
		expect(body).not.toContain("synthetic-zen-token");
	});

	it("чужой логин получает отказ без кода", async () => {
		const { redirect } = await signIn(makeEnv(), "stranger");
		expect(redirect.origin + redirect.pathname).toBe(CLIENT_REDIRECT);
		expect(redirect.searchParams.get("error")).toBe("access_denied");
		expect(redirect.searchParams.get("code")).toBeNull();
		expect(redirect.searchParams.get("state")).toBe("client-state");
	});
});
