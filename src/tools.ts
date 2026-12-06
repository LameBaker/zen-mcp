// Чистые функции над свежим `diff`. Бизнес-логики нет: только выборка и фильтр,
// объекты отдаются как есть.

import { keyOf } from "./write";
import { type Diff, list, type ZenObject } from "./zen";

// Типы объектов, которые можно запросить через zen_get: по id, бюджет — по ключу "<tag|null>/<date>".
export const OBJECT_TYPES = [
	"transaction",
	"account",
	"tag",
	"merchant",
	"instrument",
	"company",
	"user",
	"reminder",
	"reminderMarker",
	"budget",
] as const;

// Все массивы `diff`, которые отдаёт zen_diff.
export const DIFF_TYPES = [...OBJECT_TYPES, "country", "deletion"] as const;

export type ObjectType = (typeof OBJECT_TYPES)[number];
export type DiffType = (typeof DIFF_TYPES)[number];

function pick(obj: ZenObject, keys: string[]): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const k of keys) if (k in obj) out[k] = obj[k];
	return out;
}

export function dictionaries(diff: Diff) {
	const accounts = list(diff, "account");
	const transactions = list(diff, "transaction");

	const usedInstruments = new Set<string>();
	for (const a of accounts) if (a.instrument != null) usedInstruments.add(String(a.instrument));
	for (const t of transactions) {
		for (const k of ["incomeInstrument", "outcomeInstrument", "opIncomeInstrument", "opOutcomeInstrument"]) {
			if (t[k] != null) usedInstruments.add(String(t[k]));
		}
	}

	return {
		serverTimestamp: diff.serverTimestamp,
		accounts: accounts.map((a) => pick(a, ["id", "title", "type", "instrument", "archive"])),
		tags: list(diff, "tag").map((t) => pick(t, ["id", "title", "parent", "showIncome", "showOutcome"])),
		merchants: list(diff, "merchant").map((m) => pick(m, ["id", "title"])),
		instruments: list(diff, "instrument")
			.filter((i) => usedInstruments.has(String(i.id)))
			.map((i) => pick(i, ["id", "shortTitle", "symbol", "title"])),
	};
}

export const KINDS = ["income", "outcome", "transfer"] as const;
export type Kind = (typeof KINDS)[number];

// Диапазон суммы: from включительно, to_exclusive не включительно, equal — точно.
export type AmountRange = { from?: number; to_exclusive?: number; equal?: number };

export type FindParams = {
	date_from: string;
	date_to: string;
	account?: string[];
	tag?: string[];
	merchant?: string[];
	payee?: string;
	text?: string;
	comment?: string[];
	kind?: Kind[];
	income?: AmountRange;
	outcome?: AmountRange;
	include_deleted?: boolean;
	limit?: number;
};

// Как приложение: разные счета — перевод (и долг), иначе доход, если есть только income, иначе расход.
export function kindOf(t: ZenObject): Kind {
	if (t.incomeAccount !== t.outcomeAccount) return "transfer";
	return Number(t.income) > 0 && !(Number(t.outcome) > 0) ? "income" : "outcome";
}

function inRange(value: unknown, r: AmountRange): boolean {
	const v = Number(value);
	if (r.equal !== undefined) return v === r.equal;
	if (r.from !== undefined && v < r.from) return false;
	if (r.to_exclusive !== undefined && v >= r.to_exclusive) return false;
	return true;
}

function hasText(t: ZenObject, keys: string[], needle: string): boolean {
	return keys.some((k) => typeof t[k] === "string" && (t[k] as string).toLowerCase().includes(needle));
}

export function findTransactions(diff: Diff, p: FindParams) {
	const accounts = p.account?.length ? new Set(p.account) : null;
	const tags = p.tag?.length ? new Set(p.tag) : null;
	const merchants = p.merchant?.length ? new Set(p.merchant) : null;
	const payee = p.payee?.trim().toLowerCase();
	const text = p.text?.trim().toLowerCase();
	const comments = p.comment?.map((c) => c.trim().toLowerCase()).filter(Boolean);
	const kinds = p.kind?.length ? new Set(p.kind) : null;
	const limit = p.limit ?? 200;

	const matched = list(diff, "transaction").filter((t) => {
		if (!p.include_deleted && t.deleted) return false;
		const date = String(t.date ?? "");
		if (date < p.date_from || date > p.date_to) return false;
		if (accounts && !accounts.has(String(t.incomeAccount)) && !accounts.has(String(t.outcomeAccount))) {
			return false;
		}
		if (tags && !(Array.isArray(t.tag) && t.tag.some((x) => tags.has(String(x))))) return false;
		if (merchants && !merchants.has(String(t.merchant))) return false;
		if (payee && !hasText(t, ["payee", "originalPayee"], payee)) return false;
		if (text && !hasText(t, ["comment", "payee", "originalPayee"], text)) return false;
		if (comments?.length && !comments.some((c) => hasText(t, ["comment"], c))) return false;
		if (kinds && !kinds.has(kindOf(t))) return false;
		if (p.income && !inRange(t.income, p.income)) return false;
		if (p.outcome && !inRange(t.outcome, p.outcome)) return false;
		return true;
	});

	matched.sort(
		(a, b) =>
			String(b.date).localeCompare(String(a.date)) || Number(b.created ?? 0) - Number(a.created ?? 0),
	);

	return {
		total: matched.length,
		returned: Math.min(limit, matched.length),
		truncated: matched.length > limit,
		transactions: matched.slice(0, limit),
	};
}

export function getObjects(diff: Diff, type: ObjectType, ids: (string | number)[]) {
	const wanted = new Set(ids.map(String));
	const found = list(diff, type).filter((o) => wanted.has(keyOf(type, o)));
	const foundIds = new Set(found.map((o) => keyOf(type, o)));
	return {
		type,
		objects: found,
		missing: [...wanted].filter((id) => !foundIds.has(id)),
	};
}

export function diffByTypes(diff: Diff, types: DiffType[]) {
	const out: Record<string, unknown> = { serverTimestamp: diff.serverTimestamp };
	for (const type of types) out[type] = list(diff, type);
	return out;
}

// Подсказки ZenMoney как есть, в порядке запроса; рядом — названия категорий и мерчанта из diff.
// merchantVenue — место из общего справочника ZenMoney, в diff его нет, поэтому без названия.
export function withSuggestLabels(diff: Diff, items: Record<string, unknown>[], suggestions: ZenObject[]) {
	const titles = (type: string) => new Map(list(diff, type).map((o) => [String(o.id), String(o.title)]));
	const tags = titles("tag");
	const merchants = titles("merchant");
	return {
		suggestions: suggestions.map((suggestion, i) => ({
			payee: items[i].payee ?? null,
			suggestion,
			labels: {
				tag: Array.isArray(suggestion.tag) ? suggestion.tag.map((id) => tags.get(String(id)) ?? null) : null,
				merchant: suggestion.merchant == null ? null : (merchants.get(String(suggestion.merchant)) ?? null),
			},
		})),
	};
}
