// Запись в два шага без состояния на сервере: preview нормализует ops и подписывает их HMAC,
// commit принимает только подписанные ops байт в байт. Операция удаляется `deleted: true`, остальное —
// через массив `deletion`.

import { type Diff, list, type ZenObject } from "./zen";

export const WRITE_TYPES = [
	"transaction",
	"merchant",
	"tag",
	"account",
	"reminder",
	"reminderMarker",
	"budget",
] as const;
export type WriteType = (typeof WRITE_TYPES)[number];
export type Action = "create" | "update" | "delete";

// Что можно удалить через массив deletion. Операцию — только deleted: true: дедуп выписок держится на
// том, что удалённая операция остаётся в diff. Бюджет — обнулением.
const DELETABLE: readonly WriteType[] = ["merchant", "tag", "reminder", "reminderMarker", "account"];

export type InputOp = {
	action: Action;
	type: WriteType;
	object: Record<string, unknown>;
};

// Нормализованная операция: полный объект, который уйдёт в diff, `changed` объекта на момент
// превью и отпечаток его содержимого — по отпечатку commit замечает, что объект успели изменить
// в другом месте. У delete object — удаляемый объект целиком, в diff уходит только запись deletion.
export type NormalizedOp = {
	action: Action;
	type: WriteType;
	object: ZenObject;
	base_changed: number | null;
	// SHA-256 содержимого без `changed` (у счёта ещё без `balance`): `changed` у ZenMoney дрожит
	// между чтениями неизменённого объекта, сразу после записи — тоже, поэтому сверять им нельзя.
	base_digest: string | null;
	// Баланс счёта на момент превью: account уходит полным объектом, и устаревший balance
	// нельзя отправить поверх операций, добавленных после превью.
	base_balance: number | null;
};

export const PREVIEW_TTL_SECONDS = 30 * 60;

export class WriteError extends Error {}

// Суммы и счета — общие у операции, напоминания и планового платежа.
const MONEY = ["incomeAccount", "outcomeAccount", "income", "outcome", "incomeInstrument", "outcomeInstrument"];

const REQUIRED_ON_CREATE: Record<WriteType, string[]> = {
	transaction: ["date", ...MONEY],
	merchant: ["title"],
	tag: ["title"],
	account: ["title", "type", "instrument"],
	reminder: ["startDate", ...MONEY],
	reminderMarker: ["date", "reminder", ...MONEY],
	budget: ["tag", "date"],
};

// Кредиту и депозиту при create нужны ещё условия (вики ZenMoney API).
const LOAN_FIELDS = ["startDate", "percent", "endDateOffset", "endDateOffsetInterval", "capitalization"];

// Необязательные поля, без которых ZenMoney не принимает новый объект.
const DEFAULTS_ON_CREATE: Record<WriteType, Record<string, unknown>> = {
	transaction: {
		deleted: false,
		viewed: false,
		hold: false,
		tag: null,
		merchant: null,
		payee: null,
		originalPayee: null,
		comment: null,
		opIncome: null,
		opIncomeInstrument: null,
		opOutcome: null,
		opOutcomeInstrument: null,
		qrCode: null,
		source: null,
		latitude: null,
		longitude: null,
		incomeBankID: null,
		outcomeBankID: null,
		reminderMarker: null,
	},
	merchant: {},
	tag: {
		parent: null,
		icon: null,
		picture: null,
		color: null,
		showIncome: false,
		showOutcome: true,
		budgetIncome: false,
		budgetOutcome: true,
		required: null,
		staticId: null,
		archive: false,
	},
	// Как у счетов, которые заводит приложение; balance — по startBalance (normalize).
	account: {
		role: null,
		company: null,
		syncID: null,
		startBalance: 0,
		creditLimit: 0,
		inBalance: true,
		savings: false,
		enableCorrection: true,
		enableSMS: false,
		archive: false,
		private: false,
		balanceCorrectionType: "request",
		capitalization: null,
		percent: null,
		startDate: null,
		endDateOffset: null,
		endDateOffsetInterval: null,
		payoffStep: null,
		payoffInterval: null,
	},
	reminder: {
		tag: null,
		merchant: null,
		payee: null,
		comment: null,
		interval: null,
		step: null,
		points: null,
		endDate: null,
		notify: false,
	},
	reminderMarker: {
		tag: null,
		merchant: null,
		payee: null,
		comment: null,
		notify: false,
		state: "planned",
		isForecast: false,
	},
	budget: {
		income: 0,
		outcome: 0,
		incomeLock: false,
		outcomeLock: false,
		isIncomeForecast: false,
		isOutcomeForecast: false,
	},
};

// Бюджет с этим tag — итог месяца, такой категории нет.
const BUDGET_TOTAL = "00000000-0000-0000-0000-000000000000";

function userId(diff: Diff): number {
	const id = list(diff, "user")[0]?.id;
	if (typeof id !== "number") throw new WriteError("В diff нет пользователя ZenMoney");
	return id;
}

// Ключ объекта: id, а у бюджета, у которого id нет, — пара (tag, date).
export function keyOf(type: string, o: ZenObject): string {
	return type === "budget" ? `${o.tag ?? "null"}/${o.date}` : String(o.id);
}

function byKey(diff: Diff, type: string, key: unknown): ZenObject | undefined {
	return list(diff, type).find((o) => keyOf(type, o) === String(key));
}

function stored(diff: Diff, op: Pick<NormalizedOp, "type" | "object">): ZenObject | undefined {
	return byKey(diff, op.type, keyOf(op.type, op.object));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Поля-ссылки: куда они указывают. Проверяются в превью и подписываются названиями.
const MONEY_REFS = {
	incomeAccount: "account",
	outcomeAccount: "account",
	tag: "tag",
	merchant: "merchant",
	incomeInstrument: "instrument",
	outcomeInstrument: "instrument",
};
const REFS: Record<WriteType, Record<string, string>> = {
	transaction: {
		...MONEY_REFS,
		opIncomeInstrument: "instrument",
		opOutcomeInstrument: "instrument",
		reminderMarker: "reminderMarker",
	},
	merchant: {},
	tag: { parent: "tag" },
	account: { instrument: "instrument", company: "company" },
	reminder: MONEY_REFS,
	reminderMarker: { ...MONEY_REFS, reminder: "reminder" },
	budget: { tag: "tag" },
};

// Кто ссылается на удаляемый объект. Неактивная ссылка (удалённая операция, отработанный плановый
// платёж, обнулённый бюджет) удалению не мешает, но её число видно в диффе.
type Referrer = { type: string; field: string; active: (o: ZenObject) => boolean };
const always = () => true;
const REFERRERS: Partial<Record<WriteType, Referrer[]>> = {
	merchant: [
		{ type: "transaction", field: "merchant", active: (o) => o.deleted !== true },
		{ type: "reminder", field: "merchant", active: always },
	],
	tag: [
		{ type: "transaction", field: "tag", active: (o) => o.deleted !== true },
		{ type: "reminder", field: "tag", active: always },
		{ type: "budget", field: "tag", active: (o) => Number(o.income ?? 0) !== 0 || Number(o.outcome ?? 0) !== 0 },
		{ type: "tag", field: "parent", active: always },
	],
	reminder: [{ type: "reminderMarker", field: "reminder", active: (o) => o.state === "planned" }],
	reminderMarker: [{ type: "transaction", field: "reminderMarker", active: (o) => o.deleted !== true }],
	account: [
		{ type: "transaction", field: "incomeAccount", active: (o) => o.deleted !== true },
		{ type: "transaction", field: "outcomeAccount", active: (o) => o.deleted !== true },
		{ type: "reminder", field: "incomeAccount", active: always },
		{ type: "reminder", field: "outcomeAccount", active: always },
		{ type: "reminderMarker", field: "incomeAccount", active: (o) => o.state === "planned" },
		{ type: "reminderMarker", field: "outcomeAccount", active: (o) => o.state === "planned" },
	],
};

// Объекты базы плюс создаваемые в этом же батче (новая категория и операция с ней — одним превью).
// Удаляемые батчем здесь остаются: ссылку на них из живого объекта отсекает deletionRefs.
function lookup(diff: Diff, ops: NormalizedOp[]) {
	return (type: string, id: unknown): ZenObject | undefined =>
		byKey(diff, type, id) ??
		ops.find((op) => op.type === type && op.action === "create" && keyOf(type, op.object) === String(id))?.object;
}

// Объекты типа такими, какими они станут после батча.
function effective(diff: Diff, ops: NormalizedOp[], type: string): ZenObject[] {
	const touched = new Map(ops.filter((op) => op.type === type).map((op) => [keyOf(type, op.object), op]));
	const out = list(diff, type).filter((o) => !touched.has(keyOf(type, o)));
	for (const op of touched.values()) if (op.action !== "delete") out.push(op.object);
	return out;
}

export type RefCount = { active: number; inactive: number };

// Напоминание, которое ZenMoney удалит вместе с плановым платежом (проверено 28.09): платёж, после
// которого у напоминания не остаётся платежей, кроме state: "deleted", уходит вместе с напоминанием
// и его удалёнными платежами. Не последний ZenMoney не удаляет, а переводит в state: "deleted";
// платёж в processed тоже держит напоминание.
function reminderLeft(diff: Diff, ops: NormalizedOp[], reminder: string, without: string): string | null {
	if (ops.some((o) => o.action === "delete" && o.type === "reminder" && keyOf("reminder", o.object) === reminder)) {
		return null;
	}
	const rest = effective(diff, ops, "reminderMarker").filter(
		(m) => String(m.reminder) === reminder && keyOf("reminderMarker", m) !== without,
	);
	return rest.every((m) => m.state === "deleted") ? reminder : null;
}

function cascadedReminder(diff: Diff, ops: NormalizedOp[], op: NormalizedOp): string | null {
	if (op.action !== "delete" || op.type !== "reminderMarker" || op.object.reminder == null) return null;
	return reminderLeft(diff, ops, String(op.object.reminder), keyOf(op.type, op.object));
}

// deleted: true у операции с плановым платежом (проверено 28.09 на платеже в processed): ZenMoney
// обнуляет у операции reminderMarker и удаляет сам платёж, а если у напоминания после этого нет
// платежей, кроме state: "deleted", — и напоминание.
function transactionCascade(diff: Diff, ops: NormalizedOp[], op: NormalizedOp) {
	if (op.type !== "transaction" || op.action !== "update" || op.object.deleted !== true) return null;
	const base = stored(diff, op);
	const markerId = base?.reminderMarker;
	if (base?.deleted !== false || markerId == null) return null;
	const marker = byKey(diff, "reminderMarker", markerId);
	const reminder = marker?.reminder == null ? null : reminderLeft(diff, ops, String(marker.reminder), String(markerId));
	return { reminderMarker: String(markerId), ...(reminder && { reminder }) };
}

// Ссылки на каждый удаляемый объект после батча: слить дубль мерчанта = update операций на новый
// и delete старого одним превью. Активная ссылка — отказ.
function deletionRefs(diff: Diff, ops: NormalizedOp[]): Map<NormalizedOp, Record<string, RefCount>> {
	const out = new Map<NormalizedOp, Record<string, RefCount>>();
	ops.forEach((op, i) => {
		if (op.action !== "delete") return;
		const id = String(op.object.id);
		const refs: Record<string, RefCount> = {};
		for (const { type, field, active } of REFERRERS[op.type] ?? []) {
			const count: RefCount = { active: 0, inactive: 0 };
			for (const o of effective(diff, ops, type)) {
				if (!refIds(o[field]).some((ref) => String(ref) === id)) continue;
				if (active(o)) count.active++;
				else count.inactive++;
			}
			if (count.active || count.inactive) refs[`${type}.${field}`] = count;
		}
		const blocking = Object.entries(refs).filter(([, c]) => c.active);
		if (blocking.length) {
			const list = blocking.map(([k, c]) => `${k} ${c.active}`).join(", ");
			throw new WriteError(`ops[${i}] (delete ${op.type}): ${id} ещё используется — ${list}`);
		}
		out.set(op, refs);
	});
	return out;
}

function refIds(value: unknown): unknown[] {
	if (value == null) return [];
	return Array.isArray(value) ? value : [value];
}

const INTERVALS = ["day", "week", "month", "year"];
const ACCOUNT_TYPES = ["cash", "ccard", "checking", "loan", "deposit", "emoney"];
const MARKER_STATES = ["planned", "processed", "deleted"];

// Ограничения полей из вики ZenMoney API. Проверяется то, что op задаёт (у create — весь объект):
// старый объект базы может им не соответствовать, и update других его полей на этом не спотыкается.
// Связанные поля (points и step, payoffStep и payoffInterval) — по объекту после слияния.
function checkFields(type: WriteType, o: ZenObject, given: Set<string>, before: ZenObject | undefined, where: string) {
	const fail = (message: string) => {
		throw new WriteError(`${where}: ${message}`);
	};
	const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
	const check = (k: string, ok: (v: unknown) => boolean, rule: string, nullable = true) => {
		if (!given.has(k)) return;
		const v = o[k];
		if (v === null && nullable) return;
		if (!ok(v)) fail(`${k} — ${rule}${nullable ? " или null" : ""}`);
	};
	const nonNegative = (v: unknown) => isNum(v) && v >= 0;
	const oneOf = (values: string[]) => (v: unknown) => values.includes(v as string);

	if (type === "transaction" || type === "reminder" || type === "reminderMarker") {
		check("income", nonNegative, "число >= 0", false);
		check("outcome", nonNegative, "число >= 0", false);
	}
	if (type === "transaction") {
		check("opIncome", nonNegative, "число >= 0");
		check("opOutcome", nonNegative, "число >= 0");
		check("latitude", (v) => isNum(v) && v >= -90 && v <= 90, "число от -90 до 90");
		check("longitude", (v) => isNum(v) && v >= -180 && v <= 180, "число от -180 до 180");
	}
	if (type === "reminder") {
		check("interval", oneOf(INTERVALS), INTERVALS.join(" | "));
		check("step", (v) => Number.isInteger(v) && (v as number) >= 0, "целое >= 0");
		check("points", (v) => Array.isArray(v) && v.every((p) => Number.isInteger(p) && p >= 0), "массив целых >= 0");
		// У разовых напоминаний ZenMoney step: 0, points: [0] — поэтому «< step» только при step > 0.
		if ((given.has("points") || given.has("step")) && isNum(o.step) && o.step > 0 && Array.isArray(o.points)) {
			if (o.points.some((p) => p >= (o.step as number))) fail("points — каждая точка < step");
		}
	}
	if (type === "reminderMarker") check("state", oneOf(MARKER_STATES), MARKER_STATES.join(" | "), false);
	if (type === "account") {
		// debt — системный счёт, он один; у него самого type остаётся debt.
		check("type", (v) => oneOf(ACCOUNT_TYPES)(v) || (v === "debt" && before?.type === "debt"), ACCOUNT_TYPES.join(" | "), false);
		if (given.has("type") && before?.type === "debt") fail("счёт debt системный, его type не меняется");
		// Кредиту и депозиту нужны условия и тогда, когда тип меняют update.
		if (given.has("type") && (o.type === "loan" || o.type === "deposit")) {
			const missing = LOAN_FIELDS.filter((k) => o[k] == null);
			if (missing.length) fail(`у ${o.type} нет полей ${missing.join(", ")}`);
		}
		check("creditLimit", nonNegative, "число >= 0");
		check("percent", (v) => isNum(v) && v >= 0 && v < 100, "число от 0 до 100 (не включая)");
		check("endDateOffsetInterval", oneOf(INTERVALS), INTERVALS.join(" | "));
		check("payoffInterval", oneOf(["month", "year"]), "month | year");
		if ((given.has("payoffStep") || given.has("payoffInterval")) && o.payoffInterval == null && o.payoffStep != null && o.payoffStep !== 0) {
			fail("payoffStep — 0 или null, когда payoffInterval: null");
		}
	}
}

// Вложенность категорий не больше 1 — по категориям после батча.
function checkTagDepth(diff: Diff, ops: NormalizedOp[], op: NormalizedOp, where: string) {
	const parent = op.object.parent;
	if (parent == null) return;
	const tags = effective(diff, ops, "tag");
	if (String(parent) === String(op.object.id)) throw new WriteError(`${where}: категория не может быть своим родителем`);
	if (tags.find((t) => String(t.id) === String(parent))?.parent != null) {
		throw new WriteError(`${where}: у родителя ${parent} свой родитель — вложенность не больше 1`);
	}
	if (tags.some((t) => String(t.parent) === String(op.object.id))) {
		throw new WriteError(`${where}: у категории есть дочерние, родителя ей не назначить — вложенность не больше 1`);
	}
}

function titleOf(o: ZenObject | undefined): string | null {
	if (!o) return null;
	const title = o.shortTitle ?? o.title ?? o.payee ?? o.originalPayee ?? o.comment ?? o.id;
	return title == null ? null : String(title);
}

export async function normalize(diff: Diff, ops: InputOp[], now: number): Promise<NormalizedOp[]> {
	const user = userId(diff);
	const seen = new Set<string>();
	const normalized: Omit<NormalizedOp, "base_digest">[] = ops.map((op, i) => {
		const where = `ops[${i}] (${op.action} ${op.type})`;
		if ("deletion" in op.object) throw new WriteError(`${where}: поле deletion не шлют — удаление через action: delete`);
		if ("deleted" in op.object && op.type !== "transaction") {
			throw new WriteError(`${where}: deleted бывает только у transaction, остальное — action: delete`);
		}

		if (op.action === "delete") {
			if (op.type === "transaction") throw new WriteError(`${where}: операцию удаляют update с deleted: true`);
			if (op.type === "budget") {
				throw new WriteError(`${where}: бюджет удаляют update с income: 0, outcome: 0 и снятыми *Lock`);
			}
			if (!DELETABLE.includes(op.type)) {
				throw new WriteError(`${where}: удаление ${op.type} не поддерживается`);
			}
			const id = op.object.id;
			if (id === undefined) throw new WriteError(`${where}: нужен id`);
			const current = byKey(diff, op.type, id);
			if (!current) throw new WriteError(`${where}: id ${id} нет в базе`);
			if (op.type === "account" && current.type === "debt") throw new WriteError(`${where}: счёт debt системный, не удаляется`);
			if (seen.has(`${op.type}:${id}`)) throw new WriteError(`${where}: id ${id} повторяется`);
			seen.add(`${op.type}:${id}`);
			const base = typeof current.changed === "number" ? current.changed : null;
			return { action: "delete", type: op.type, object: current, base_changed: base, base_balance: null };
		}

		// У бюджета нет id: create, если пары (tag, date) нет, иначе update — решает сервер.
		if (op.type === "budget") {
			if ("id" in op.object) throw new WriteError(`${where}: у бюджета нет id, ключ — tag и date`);
			const missing = REQUIRED_ON_CREATE.budget.filter((k) => op.object[k] === undefined);
			if (missing.length) throw new WriteError(`${where}: нет полей ${missing.join(", ")}`);
			if (typeof op.object.date !== "string" || !/^\d{4}-\d{2}-01$/.test(op.object.date)) {
				throw new WriteError(`${where}: date — первое число месяца, YYYY-MM-01`);
			}
			if (op.object.tag !== null && typeof op.object.tag !== "string") {
				throw new WriteError(`${where}: tag — id категории, null или ${BUDGET_TOTAL}`);
			}
			const key = keyOf("budget", op.object);
			if (seen.has(`budget:${key}`)) throw new WriteError(`${where}: бюджет ${key} повторяется`);
			seen.add(`budget:${key}`);
			const before = byKey(diff, "budget", key);
			if (!before) {
				const object = { ...DEFAULTS_ON_CREATE.budget, ...op.object, user, changed: now };
				return { action: "create", type: "budget", object, base_changed: null, base_balance: null };
			}
			if ("user" in op.object && op.object.user !== before.user) {
				throw new WriteError(`${where}: user менять нельзя`);
			}
			const object = { ...before, ...op.object, user: before.user, changed: now };
			const base = typeof before.changed === "number" ? before.changed : null;
			return { action: "update", type: "budget", object, base_changed: base, base_balance: null };
		}

		if (op.action === "create") {
			const required = [...REQUIRED_ON_CREATE[op.type]];
			const loan = op.type === "account" && (op.object.type === "loan" || op.object.type === "deposit");
			if (loan) required.push(...LOAN_FIELDS);
			const missing = required.filter((k) => op.object[k] == null);
			if (missing.length) throw new WriteError(`${where}: нет полей ${missing.join(", ")}`);
			const given = op.object.id;
			if (given != null && given !== "" && (typeof given !== "string" || !UUID.test(given))) {
				throw new WriteError(`${where}: id должен быть UUID`);
			}
			const id = typeof given === "string" && given !== "" ? given : crypto.randomUUID();
			if (byKey(diff, op.type, id)) throw new WriteError(`${where}: id ${id} уже есть в базе`);
			if (seen.has(`${op.type}:${id}`)) throw new WriteError(`${where}: id ${id} повторяется`);
			seen.add(`${op.type}:${id}`);
			const object = {
				...DEFAULTS_ON_CREATE[op.type],
				...(loan ? { payoffStep: 0 } : {}),
				...(op.type === "account" ? { balance: op.object.startBalance ?? 0 } : {}),
				...op.object,
				id,
				user,
				changed: now,
				...(op.type === "transaction" ? { created: now } : {}),
			};
			return { action: "create", type: op.type, object, base_changed: null, base_balance: null };
		}

		const id = op.object.id;
		if (id === undefined) throw new WriteError(`${where}: нужен id`);
		const before = byKey(diff, op.type, id);
		if (!before) throw new WriteError(`${where}: id ${id} нет в базе`);
		// ZenMoney молча игнорирует update удалённой операции, восстановление через deleted: false тоже.
		if (before.deleted === true) throw new WriteError(`${where}: объект удалён, через API его не изменить`);
		if (seen.has(`${op.type}:${id}`)) throw new WriteError(`${where}: id ${id} повторяется`);
		seen.add(`${op.type}:${id}`);
		if ("user" in op.object && op.object.user !== before.user) {
			throw new WriteError(`${where}: user менять нельзя`);
		}
		if (typeof before.changed !== "number") throw new WriteError(`${where}: у объекта нет changed`);
		const object = { ...before, ...op.object, id: before.id, user: before.user, changed: now };
		return {
			action: "update",
			type: op.type,
			object,
			base_changed: before.changed,
			base_balance: op.type === "account" && typeof before.balance === "number" ? before.balance : null,
		};
	});

	if (normalized.some((op) => op.type === "account") && normalized.some((op) => op.type === "transaction")) {
		throw new WriteError("Счета и операции — разными превью: объект счёта уходит вместе с балансом");
	}

	const find = lookup(diff, normalized as NormalizedOp[]);
	normalized.forEach((op, i) => {
		if (op.action === "delete") return;
		const where = `ops[${i}] (${op.action} ${op.type})`;
		// Что op задаёт: у create — весь объект, у update — поля, которые отличаются от базы (агент мог
		// прислать объект целиком). Старое значение, которое op не меняет, не проверяется.
		const before = stored(diff, op);
		const given = new Set(
			Object.keys(op.action === "create" ? op.object : ops[i].object).filter(
				(k) => op.action === "create" || canonical(op.object[k] ?? null) !== canonical(before?.[k] ?? null),
			),
		);
		checkFields(op.type, op.object, given, before, where);
		for (const [field, type] of Object.entries(REFS[op.type])) {
			if (!given.has(field)) continue;
			for (const ref of refIds(op.object[field])) {
				if (op.type === "budget" && ref === BUDGET_TOTAL) continue;
				if (!find(type, ref)) throw new WriteError(`ops[${i}]: ${field} = ${ref} — такого ${type} нет`);
			}
		}
		if (op.type === "tag" && given.has("parent")) checkTagDepth(diff, normalized as NormalizedOp[], op as NormalizedOp, where);
	});
	deletionRefs(diff, normalized as NormalizedOp[]);
	return Promise.all(
		normalized.map(async (op) => ({
			...op,
			base_digest: op.action === "create" ? null : await digestOf(op.type, stored(diff, op)!),
		})),
	);
}

async function digestOf(type: WriteType, o: ZenObject): Promise<string> {
	const content = forCompare(o);
	if (type === "account") delete content.balance;
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(withoutChanged(content)));
	return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function beforeOf(diff: Diff, ops: NormalizedOp[]) {
	return ops.map((op) => ({
		type: op.type,
		id: keyOf(op.type, op.object),
		object: op.action === "create" ? null : (stored(diff, op) ?? null),
	}));
}

// Человекочитаемый дифф: только изменившиеся поля, без служебного `changed`; у ссылок — названия,
// чтобы владелец видел счёт и категорию, а не UUID.
export function describe(diff: Diff, ops: NormalizedOp[]) {
	const find = lookup(diff, ops);
	const label = (type: string, value: unknown) => {
		const titles = refIds(value).map((id) => titleOf(find(type, id)));
		return Array.isArray(value) ? titles : (titles[0] ?? null);
	};
	const refs = deletionRefs(diff, ops);
	return ops.map((op) => {
		if (op.action === "delete") {
			return {
				action: op.action,
				type: op.type,
				id: keyOf(op.type, op.object),
				title: titleOf(op.object),
				object: op.object,
				refs: refs.get(op)!,
				...(cascadedReminder(diff, ops, op) && { cascade: { reminder: String(op.object.reminder) } }),
			};
		}
		const before = op.action === "create" ? {} : (stored(diff, op) ?? {});
		const changes: Record<string, [unknown, unknown]> = {};
		const labels: Record<string, [unknown, unknown]> = {};
		for (const key of new Set([...Object.keys(before), ...Object.keys(op.object)])) {
			if (key === "changed") continue;
			const a = before[key];
			const b = op.object[key];
			if (canonical(a ?? null) === canonical(b ?? null)) continue;
			changes[key] = [a ?? null, b ?? null];
			const refType = REFS[op.type][key];
			if (refType) labels[key] = [label(refType, a), label(refType, b)];
		}
		const cascade = transactionCascade(diff, ops, op);
		return {
			action: op.action,
			type: op.type,
			id: keyOf(op.type, op.object),
			title: titleOf(op.object),
			changes,
			labels,
			...(cascade && { cascade }),
		};
	});
}

export function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
		return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
	}
	return JSON.stringify(value);
}

async function hmac(key: string, message: string): Promise<string> {
	const cryptoKey = await crypto.subtle.importKey(
		"raw",
		new TextEncoder().encode(key),
		{ name: "HMAC", hash: "SHA-256" },
		false,
		["sign"],
	);
	const sig = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(message));
	return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function signPreview(key: string, ops: NormalizedOp[], expires: number): Promise<string> {
	return `${expires}.${await hmac(key, `${canonical(ops)}.${expires}`)}`;
}

function timingSafeEqual(a: string, b: string): boolean {
	if (a.length !== b.length) return false;
	let diff = 0;
	for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return diff === 0;
}

export async function verifyPreview(key: string, ops: NormalizedOp[], token: string, now: number) {
	const [expiresRaw, sig] = token.split(".");
	const expires = Number(expiresRaw);
	if (!Number.isInteger(expires) || !sig) throw new WriteError("preview_token испорчен");
	const expected = await hmac(key, `${canonical(ops)}.${expires}`);
	if (!timingSafeEqual(sig, expected)) throw new WriteError("ops не совпадают с превью");
	if (now > expires) throw new WriteError("Срок превью истёк, сделайте новое");
}

// Проверки на свежем diff перед отправкой: create не дублирует, update и delete не затирают чужую
// правку, удаляемое не обросло новыми ссылками.
export async function checkCommit(diff: Diff, ops: NormalizedOp[]) {
	for (const op of ops) {
		const key = keyOf(op.type, op.object);
		const current = byKey(diff, op.type, key);
		if (op.action === "create" && current) {
			throw new WriteError(`${op.type} ${key} уже создан — повторный commit не нужен`);
		}
		if (op.action === "delete" && !current) {
			throw new WriteError(`${op.type} ${key} уже удалён — повторный commit не нужен`);
		}
		if (op.action !== "create") {
			if (!current) throw new WriteError(`${op.type} ${key} исчез из базы`);
			if (op.type === "account" && op.action === "update" && (current.balance ?? null) !== op.base_balance) {
				throw new WriteError(`Баланс счёта ${key} изменился после превью, сделайте новое`);
			}
			if ((await digestOf(op.type, current)) !== op.base_digest) {
				throw new WriteError(`${op.type} ${key} изменён после превью, сделайте новое`);
			}
		}
	}
	deletionRefs(diff, ops);
}

export function commitBody(diff: Diff, ops: NormalizedOp[], now: number) {
	const body: Record<string, unknown> = {
		currentClientTimestamp: now,
		serverTimestamp: diff.serverTimestamp ?? 0,
	};
	for (const op of ops) {
		const key = op.action === "delete" ? "deletion" : op.type;
		const arr = (body[key] as ZenObject[] | undefined) ?? [];
		arr.push(
			op.action === "delete"
				? { id: op.object.id, object: op.type, stamp: now, user: op.object.user }
				: sentObject(op, now),
		);
		body[key] = arr;
	}
	return body;
}

// ZenMoney оставляет версию с большим `changed`, поэтому при отправке он не меньше времени
// commit и строго больше `changed`, который был у объекта на момент превью.
function sentObject(op: NormalizedOp, now: number): ZenObject {
	return { ...op.object, changed: Math.max(now, (op.base_changed ?? 0) + 1) };
}

function withoutChanged(o: ZenObject): string {
	const { changed: _, ...rest } = o;
	return canonical(rest);
}

// ZenMoney при сохранении пишет 0 вместо null в opIncome / opOutcome — для сверки это одно и то же.
function forCompare(o: ZenObject): ZenObject {
	const r = { ...o };
	for (const k of ["opIncome", "opOutcome"]) if (r[k] === 0) r[k] = null;
	return r;
}

// Подтверждённой считается запись, которую сервер вернул в том виде, в каком её отправили.
// ZenMoney при сохранении сам дописывает поля (категорию по payee, originalPayee) — их видно
// в server_changes: [отправлено, сохранено]. Удаление подтверждено, если объекта нет в fresh — diff,
// прочитанном после записи; не последний плановый платёж ZenMoney оставляет в state: "deleted".
export function afterOf(response: Diff, ops: NormalizedOp[], fresh?: Diff) {
	const after = ops.map((op) => ({
		type: op.type,
		id: keyOf(op.type, op.object),
		object: stored(op.action === "delete" ? (fresh ?? {}) : response, op) ?? null,
	}));
	const server_changes: Record<string, Record<string, [unknown, unknown]>> = {};
	const not_confirmed: string[] = [];
	// Плановые платежи ZenMoney удаляет вместе с напоминанием (проверено 28.09): платёж удаляемого
	// тем же батчем напоминания подтверждён, если его тоже нет в свежем diff.
	const deletedReminders = new Set(
		ops.filter((op) => op.action === "delete" && op.type === "reminder").map((op) => keyOf(op.type, op.object)),
	);
	after.forEach(({ type, id, object }, i) => {
		const key = `${type}:${id}`;
		const cascaded = type === "reminderMarker" && deletedReminders.has(String(ops[i].object.reminder));
		if (ops[i].action === "delete" || cascaded) {
			const left = fresh && stored(fresh, ops[i]);
			const tombstone = type === "reminderMarker" && left?.state === "deleted";
			if (!fresh || (left && !tombstone)) not_confirmed.push(key);
			if (cascaded) after[i].object = null;
			return;
		}
		if (!object) return void not_confirmed.push(key);
		const got = forCompare(object);
		const sent = forCompare(ops[i].object);
		// Удалённой операции ZenMoney сам обнуляет ссылку на плановый платёж — дифф превью это обещал.
		if (sent.deleted === true && sent.reminderMarker != null && got.deleted === true && got.reminderMarker == null) {
			got.reminderMarker = sent.reminderMarker;
		}
		// Отсутствующее поле и null — одно и то же: ZenMoney возвращает объект с полями, которых не присылали.
		const fields: Record<string, [unknown, unknown]> = {};
		for (const k of new Set([...Object.keys(sent), ...Object.keys(got)])) {
			if (k !== "changed" && canonical(sent[k] ?? null) !== canonical(got[k] ?? null)) {
				fields[k] = [sent[k] ?? null, got[k] ?? null];
			}
		}
		if (!Object.keys(fields).length) return;
		not_confirmed.push(key);
		server_changes[key] = fields;
	});
	return { after, not_confirmed, server_changes };
}
