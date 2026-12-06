export interface Env {
	OAUTH_KV: KVNamespace;
	ZENMONEY_TOKEN: string;
	GITHUB_CLIENT_ID: string;
	GITHUB_CLIENT_SECRET: string;
	COOKIE_ENCRYPTION_KEY: string;
	ALLOWED_GITHUB_LOGIN: string;
	PREVIEW_HMAC_KEY: string;
}

// Всё, что кладётся в грант. Токен GitHub сюда не попадает: после входа он не нужен.
export type Props = {
	login: string;
};

export function isAllowedLogin(login: unknown, allowed: string | undefined): boolean {
	if (typeof login !== "string" || !allowed?.trim()) return false;
	return login.trim().toLowerCase() === allowed.trim().toLowerCase();
}
