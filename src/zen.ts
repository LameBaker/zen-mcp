// Клиент ZenMoney API: `diff` (чтение и запись) и `suggest` (подсказка, ничего не пишет). Токен уходит
// только в заголовок Authorization.

export const ZEN_DIFF_URL = "https://api.zenmoney.ru/v8/diff/";
export const ZEN_SUGGEST_URL = "https://api.zenmoney.ru/v8/suggest/";

export type ZenObject = Record<string, unknown> & { id?: string | number };
export type Diff = Record<string, unknown> & { serverTimestamp?: number };

export class ZenApiError extends Error {}

async function post(url: string, token: string, body: unknown, fetchImpl: typeof fetch): Promise<unknown> {
	const res = await fetchImpl(url, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
	if (!res.ok) {
		const text = (await res.text()).slice(0, 300);
		throw new ZenApiError(`ZenMoney API: HTTP ${res.status}${text ? ` — ${text}` : ""}`);
	}
	return res.json();
}

export async function fetchDiff(
	token: string,
	body: Record<string, unknown> = {},
	fetchImpl: typeof fetch = fetch,
): Promise<Diff> {
	return (await post(
		ZEN_DIFF_URL,
		token,
		{ currentClientTimestamp: Math.floor(Date.now() / 1000), serverTimestamp: 0, ...body },
		fetchImpl,
	)) as Diff;
}

// Массив частичных операций — массив подсказок в том же порядке.
export async function fetchSuggest(
	token: string,
	items: Record<string, unknown>[],
	fetchImpl: typeof fetch = fetch,
): Promise<ZenObject[]> {
	const response = await post(ZEN_SUGGEST_URL, token, items, fetchImpl);
	if (!Array.isArray(response) || response.length !== items.length) {
		throw new ZenApiError("ZenMoney API: suggest ответил не массивом той же длины");
	}
	return response as ZenObject[];
}

export function list(diff: Diff, type: string): ZenObject[] {
	const value = diff[type];
	return Array.isArray(value) ? (value as ZenObject[]) : [];
}
