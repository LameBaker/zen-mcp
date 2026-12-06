// KV для OAuth-провайдера под Node, на SQLite. Реализовано ровно то, чем пользуется провайдер:
// get текстом или json, put с expirationTtl, delete, list по префиксу с курсором.

import { DatabaseSync } from "node:sqlite";

type GetType = "text" | "json" | { type?: "text" | "json" };
type PutOptions = { expiration?: number; expirationTtl?: number };
type ListOptions = { prefix?: string; limit?: number; cursor?: string };

const MAX_LIST = 1000;

export function sqliteKV(path: string, now = () => Date.now()): KVNamespace {
	const db = new DatabaseSync(path);
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER)");
	const live = "(expires IS NULL OR expires > ?)";
	const getRow = db.prepare(`SELECT value FROM kv WHERE key = ? AND ${live}`);
	const putRow = db.prepare("INSERT OR REPLACE INTO kv (key, value, expires) VALUES (?, ?, ?)");
	const deleteRow = db.prepare("DELETE FROM kv WHERE key = ?");
	const purge = db.prepare("DELETE FROM kv WHERE expires IS NOT NULL AND expires <= ?");
	const listRows = db.prepare(
		`SELECT key, expires FROM kv WHERE substr(key, 1, ?) = ? AND key > ? AND ${live} ORDER BY key LIMIT ?`,
	);

	const kv = {
		async get(key: string, type: GetType = "text") {
			const kind = typeof type === "string" ? type : (type.type ?? "text");
			if (kind !== "text" && kind !== "json") throw new Error(`KV: тип ${kind} не поддержан`);
			const row = getRow.get(key, now()) as { value: string } | undefined;
			if (!row) return null;
			return kind === "json" ? JSON.parse(row.value) : row.value;
		},
		async put(key: string, value: string, options: PutOptions = {}) {
			if (typeof value !== "string") throw new Error("KV: поддержаны только строки");
			const expires = options.expiration
				? options.expiration * 1000
				: options.expirationTtl
					? now() + options.expirationTtl * 1000
					: null;
			purge.run(now());
			putRow.run(key, value, expires);
		},
		async delete(key: string) {
			deleteRow.run(key);
		},
		async list({ prefix = "", limit = MAX_LIST, cursor = "" }: ListOptions = {}) {
			const size = Math.min(Math.max(limit, 1), MAX_LIST);
			const rows = listRows.all(prefix.length, prefix, cursor, now(), size + 1) as {
				key: string;
				expires: number | null;
			}[];
			const page = rows.slice(0, size);
			const keys = page.map((r) => ({
				name: r.key,
				...(r.expires !== null && { expiration: Math.floor(r.expires / 1000) }),
			}));
			return rows.length > size
				? { keys, list_complete: false, cursor: page[page.length - 1].key, cacheStatus: null }
				: { keys, list_complete: true, cacheStatus: null };
		},
	};
	return kv as unknown as KVNamespace;
}
