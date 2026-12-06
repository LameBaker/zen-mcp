import { describe, expect, it } from "vitest";
import { diffByTypes, dictionaries, findTransactions, getObjects } from "../src/tools";
import { ACC_CASH, fixture, MERCHANT, TAG_CAFE, TAG_FOOD } from "./fixture";

const range = { date_from: "2026-01-01", date_to: "2026-01-31" };
const ids = (r: { transactions: { id?: unknown }[] }) => r.transactions.map((t) => t.id);

describe("dictionaries", () => {
	it("отдаёт компактные справочники и только используемые валюты", () => {
		const d = dictionaries(fixture());
		expect(d.accounts).toEqual([
			{ id: expect.any(String), title: "Card", type: "ccard", instrument: 2, archive: false },
			{ id: ACC_CASH, title: "Wallet", type: "cash", instrument: 1, archive: false },
		]);
		expect(d.tags[1]).toEqual({ id: TAG_CAFE, title: "Cafe", parent: TAG_FOOD, showIncome: false, showOutcome: true });
		expect(d.merchants).toEqual([{ id: MERCHANT, title: "Corner Shop" }]);
		expect(d.instruments.map((i) => i.id).sort()).toEqual([1, 2, 3]);
		expect(d).not.toHaveProperty("company");
	});
});

describe("findTransactions", () => {
	it("фильтрует по дате включительно, без удалённых, новые сверху", () => {
		const r = findTransactions(fixture(), range);
		expect(ids(r)).toEqual(["t-3", "t-2", "t-1"]);
		expect(r).toMatchObject({ total: 3, returned: 3, truncated: false });
	});

	it("include_deleted возвращает удалённые", () => {
		expect(ids(findTransactions(fixture(), { ...range, include_deleted: true }))).toContain("t-4");
	});

	it("account совпадает со счётом зачисления", () => {
		expect(ids(findTransactions(fixture(), { ...range, account: [ACC_CASH] }))).toEqual(["t-3"]);
	});

	it("tag, merchant, payee и text", () => {
		const d = fixture();
		expect(ids(findTransactions(d, { ...range, tag: [TAG_CAFE] }))).toEqual(["t-2"]);
		expect(ids(findTransactions(d, { ...range, merchant: [MERCHANT] }))).toEqual(["t-1"]);
		expect(ids(findTransactions(d, { ...range, payee: "cafe blue" }))).toEqual(["t-2"]);
		expect(ids(findTransactions(d, { ...range, text: "LATTE" }))).toEqual(["t-2"]);
		expect(ids(findTransactions(d, { ...range, payee: "latte" }))).toEqual([]);
	});

	it("comment — любая подстрока только в comment", () => {
		const d = fixture();
		expect(ids(findTransactions(d, { ...range, comment: ["nothing", "LAT"] }))).toEqual(["t-2"]);
		expect(ids(findTransactions(d, { ...range, comment: ["cafe blue"] }))).toEqual([]);
	});

	it("kind: перевод — разные счета, иначе доход или расход", () => {
		const d = fixture();
		(d.transaction as Record<string, unknown>[]).push({
			...(d.transaction as Record<string, unknown>[])[0],
			id: "t-6",
			date: "2026-01-15",
			income: 4,
			outcome: 0,
		});
		expect(ids(findTransactions(d, { ...range, kind: ["transfer"] }))).toEqual(["t-3"]);
		expect(ids(findTransactions(d, { ...range, kind: ["income"] }))).toEqual(["t-6"]);
		expect(ids(findTransactions(d, { ...range, kind: ["outcome", "income"] }))).toEqual(["t-6", "t-2", "t-1"]);
	});

	it("income и outcome — диапазон суммы в валюте счёта", () => {
		const d = fixture();
		(d.transaction as Record<string, unknown>[])[0].outcome = 25;
		expect(ids(findTransactions(d, { ...range, outcome: { from: 10, to_exclusive: 25 } }))).toEqual(["t-3", "t-2"]);
		expect(ids(findTransactions(d, { ...range, outcome: { equal: 25 } }))).toEqual(["t-1"]);
		expect(ids(findTransactions(d, { ...range, income: { from: 9 } }))).toEqual(["t-3"]);
	});

	it("limit обрезает и помечает truncated", () => {
		const r = findTransactions(fixture(), { ...range, limit: 2 });
		expect(r).toMatchObject({ total: 3, returned: 2, truncated: true });
	});

	it("отдаёт объекты без потерь", () => {
		const d = fixture();
		const original = (d.transaction as { id: string }[]).find((t) => t.id === "t-2");
		expect(findTransactions(d, { ...range, tag: [TAG_CAFE] }).transactions[0]).toEqual(original);
	});
});

describe("getObjects", () => {
	it("находит по id любого типа и называет отсутствующие", () => {
		expect(getObjects(fixture(), "instrument", [3, "999"])).toMatchObject({
			objects: [{ id: 3, shortTitle: "JPY" }],
			missing: ["999"],
		});
		expect(getObjects(fixture(), "transaction", ["t-4"]).objects[0]).toMatchObject({ deleted: true });
		const diff = fixture();
		(diff.budget as Record<string, unknown>[]).push(
			{ tag: TAG_FOOD, date: "2026-04-01", outcome: 5 },
			{ tag: null, date: "2026-04-01", outcome: 7 },
		);
		expect(getObjects(diff, "budget", [`${TAG_FOOD}/2026-04-01`, "null/2026-04-01", "null/2026-05-01"])).toMatchObject({
			objects: [{ outcome: 5 }, { outcome: 7 }],
			missing: ["null/2026-05-01"],
		});
	});
});

describe("diffByTypes", () => {
	it("отдаёт только запрошенные массивы", () => {
		const r = diffByTypes(fixture(), ["merchant", "budget"]);
		expect(Object.keys(r).sort()).toEqual(["budget", "merchant", "serverTimestamp"]);
	});
});
