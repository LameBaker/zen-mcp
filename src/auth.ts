// Страница /authorize и колбэк GitHub. Грант выдаётся только логину из ALLOWED_GITHUB_LOGIN.

import {
	type AuthRequest,
	AuthorizationError,
	CimdFetchError,
	type ClientInfo,
	type OAuthHelpers,
} from "@cloudflare/workers-oauth-provider";
import { type Env, isAllowedLogin, type Props } from "./env";

type AuthEnv = Env & { OAUTH_PROVIDER: OAuthHelpers };

const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
const GITHUB_USER = "https://api.github.com/user";

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function text(message: string, status = 400) {
	return new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

function consentPage(client: ClientInfo | null, request: AuthRequest, handle: string): string {
	const name = escape(client?.clientName ?? request.clientId);
	const host = escape(new URL(request.redirectUri).hostname);
	const local = /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/.test(new URL(request.redirectUri).hostname);
	const origin = request.clientId.startsWith("https://")
		? `Опубликовано доменом <strong>${escape(new URL(request.clientId).hostname)}</strong>.`
		: "Приложение зарегистрировалось само, его имя не проверено.";
	return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>zen-mcp: доступ для ${name}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem}button{font:inherit;padding:.5rem 1rem}</style>
<h1>Дать ${name} доступ к ZenMoney?</h1>
<p>${origin} Доступ уйдёт на <strong>${host}</strong>.</p>
${local ? "<p><strong>Доступ уйдёт приложению на этом компьютере.</strong> Продолжайте, только если сами начали вход из него.</p>" : ""}
<p>Дальше — вход через GitHub.</p>
<form method="post">
<input type="hidden" name="handle" value="${escape(handle)}">
<button name="decision" value="approve">Разрешить</button> <button name="decision" value="deny">Отказать</button>
</form>`;
}

async function sha256(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return btoa(String.fromCharCode(...new Uint8Array(digest)))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

async function redirectToGithub(req: Request, env: AuthEnv, authRequest: AuthRequest, headers?: Headers) {
	const verifier = crypto.randomUUID() + crypto.randomUUID();
	const upstream = await env.OAUTH_PROVIDER.beginUpstream(authRequest, { data: { verifier }, headers });
	const url = new URL(GITHUB_AUTHORIZE);
	url.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
	url.searchParams.set("redirect_uri", new URL("/callback", req.url).href);
	url.searchParams.set("state", upstream.state);
	url.searchParams.set("code_challenge", await sha256(verifier));
	url.searchParams.set("code_challenge_method", "S256");
	upstream.headers.set("Location", url.href);
	return new Response(null, { status: 302, headers: upstream.headers });
}

function denyToClient(request: AuthRequest, headers: Headers, description: string) {
	const redirect = new URL(request.redirectUri);
	redirect.searchParams.set("error", "access_denied");
	redirect.searchParams.set("error_description", description);
	redirect.searchParams.set("state", request.state);
	if (request.issuer) redirect.searchParams.set("iss", request.issuer);
	headers.set("Location", redirect.href);
	return new Response(null, { status: 302, headers });
}

async function githubLogin(env: AuthEnv, req: Request, code: string, verifier: string): Promise<string | null> {
	const tokenRes = await fetch(GITHUB_TOKEN, {
		method: "POST",
		headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			client_id: env.GITHUB_CLIENT_ID,
			client_secret: env.GITHUB_CLIENT_SECRET,
			code,
			redirect_uri: new URL("/callback", req.url).href,
			code_verifier: verifier,
		}),
	});
	if (!tokenRes.ok) return null;
	const { access_token } = (await tokenRes.json()) as { access_token?: string };
	if (!access_token) return null;

	const userRes = await fetch(GITHUB_USER, {
		headers: {
			Authorization: `Bearer ${access_token}`,
			Accept: "application/vnd.github+json",
			"User-Agent": "zen-mcp",
		},
	});
	if (!userRes.ok) return null;
	const { login } = (await userRes.json()) as { login?: string };
	return login ?? null;
}

async function authorizeGet(req: Request, env: AuthEnv) {
	const oauth = env.OAUTH_PROVIDER;
	let authRequest: AuthRequest;
	try {
		authRequest = await oauth.parseAuthRequest(req);
	} catch (error) {
		if (error instanceof AuthorizationError && error.redirectUri) {
			const redirect = new URL(error.redirectUri);
			redirect.searchParams.set("error", error.code);
			redirect.searchParams.set("error_description", error.description);
			if (error.state) redirect.searchParams.set("state", error.state);
			if (error.issuer) redirect.searchParams.set("iss", error.issuer);
			return Response.redirect(redirect.href, 302);
		}
		throw error;
	}

	const remember = { secret: env.COOKIE_ENCRYPTION_KEY };
	if (await oauth.isConsentRemembered(req, authRequest, remember)) {
		return redirectToGithub(req, env, authRequest);
	}

	const client = await oauth.lookupClient(authRequest.clientId);
	const consent = await oauth.beginConsent(authRequest);
	consent.headers.set("Content-Type", "text/html; charset=utf-8");
	return new Response(consentPage(client, authRequest, consent.handle), { headers: consent.headers });
}

async function authorizePost(req: Request, env: AuthEnv) {
	const oauth = env.OAUTH_PROVIDER;
	const form = await req.formData();
	const handle = String(form.get("handle") ?? "");
	if (form.get("decision") !== "approve") {
		const denied = await oauth.denyConsent(req, handle);
		return new Response(null, { status: 302, headers: denied.headers });
	}
	const approved = await oauth.approveConsent(req, handle, {
		remember: { secret: env.COOKIE_ENCRYPTION_KEY },
	});
	return redirectToGithub(req, env, approved.request, approved.headers);
}

async function callback(req: Request, env: AuthEnv) {
	const oauth = env.OAUTH_PROVIDER;
	const { request: authRequest, data, headers } = await oauth.finishUpstream<{ verifier: string }>(req);
	const params = new URL(req.url).searchParams;
	const code = params.get("code");
	if (params.get("error") || !code) return denyToClient(authRequest, headers, "GitHub sign-in failed");

	const login = await githubLogin(env, req, code, data.verifier);
	if (!isAllowedLogin(login, env.ALLOWED_GITHUB_LOGIN)) {
		return denyToClient(authRequest, headers, "This GitHub account is not allowed");
	}

	const { redirectTo } = await oauth.completeAuthorization({
		request: authRequest,
		userId: login!,
		metadata: {},
		scope: authRequest.scope,
		props: { login: login! } satisfies Props,
	});
	headers.set("Location", redirectTo);
	return new Response(null, { status: 302, headers });
}

export const authHandler: ExportedHandler<AuthEnv> = {
	async fetch(req, env) {
		const { pathname } = new URL(req.url);
		try {
			if (pathname === "/authorize" && req.method === "GET") return await authorizeGet(req, env);
			if (pathname === "/authorize" && req.method === "POST") return await authorizePost(req, env);
			if (pathname === "/callback" && req.method === "GET") return await callback(req, env);
		} catch (error) {
			if (error instanceof AuthorizationError) return text(error.description);
			if (error instanceof CimdFetchError) return text("Не удалось проверить приложение.");
			throw error;
		}
		if (pathname === "/") return text("zen-mcp", 200);
		return text("Not found", 404);
	},
};
