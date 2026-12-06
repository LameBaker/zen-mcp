// Синтетическая база: суммы, названия и id выдуманы.
import type { Diff } from "../src/zen";

export const USER = 1;
export const ACC_CARD = "00000000-0000-4000-8000-00000000a001";
export const ACC_CASH = "00000000-0000-4000-8000-00000000a002";
export const TAG_FOOD = "00000000-0000-4000-8000-00000000b001";
export const TAG_CAFE = "00000000-0000-4000-8000-00000000b002";
export const MERCHANT = "00000000-0000-4000-8000-00000000c001";

function tx(id: string, date: string, extra: Record<string, unknown> = {}) {
	return {
		id,
		user: USER,
		date,
		created: 1_700_000_000,
		changed: 1_700_000_000,
		deleted: false,
		hold: false,
		incomeInstrument: 2,
		incomeAccount: ACC_CARD,
		income: 0,
		outcomeInstrument: 2,
		outcomeAccount: ACC_CARD,
		outcome: 10,
		tag: null,
		merchant: null,
		payee: null,
		originalPayee: null,
		comment: null,
		opIncome: null,
		opIncomeInstrument: null,
		opOutcome: null,
		opOutcomeInstrument: null,
		reminderMarker: null,
		...extra,
	};
}

export function fixture(): Diff {
	return {
		serverTimestamp: 1_700_000_100,
		instrument: [
			{ id: 1, shortTitle: "EUR", symbol: "€", title: "Euro", rate: 100 },
			{ id: 2, shortTitle: "USD", symbol: "$", title: "US Dollar", rate: 90 },
			{ id: 3, shortTitle: "JPY", symbol: "¥", title: "Yen", rate: 0.6 },
		],
		country: [{ id: 1, title: "Nowhere", currency: 2, domain: "xx" }],
		company: [{ id: 10, title: "Some Bank" }],
		user: [{ id: USER, login: "synthetic", currency: 2 }],
		account: [
			{ id: ACC_CARD, user: USER, title: "Card", type: "ccard", instrument: 2, archive: false, balance: 123, changed: 1 },
			{ id: ACC_CASH, user: USER, title: "Wallet", type: "cash", instrument: 1, archive: false, balance: 5, changed: 1 },
		],
		tag: [
			{ id: TAG_FOOD, user: USER, title: "Food", parent: null, showIncome: false, showOutcome: true, color: 1, changed: 1 },
			{ id: TAG_CAFE, user: USER, title: "Cafe", parent: TAG_FOOD, showIncome: false, showOutcome: true, changed: 1 },
		],
		merchant: [{ id: MERCHANT, user: USER, title: "Corner Shop", changed: 1 }],
		budget: [],
		reminder: [],
		reminderMarker: [],
		transaction: [
			tx("t-1", "2026-01-05", { tag: [TAG_FOOD], payee: "Corner Shop", merchant: MERCHANT }),
			tx("t-2", "2026-01-10", {
				tag: [TAG_CAFE],
				originalPayee: "CAFE BLUE 42",
				comment: "latte",
				opOutcome: 1500,
				opOutcomeInstrument: 3,
			}),
			tx("t-3", "2026-01-10", {
				incomeAccount: ACC_CASH,
				income: 9,
				incomeInstrument: 1,
				created: 1_700_000_050,
			}),
			tx("t-4", "2026-01-20", { deleted: true, payee: "Corner Shop" }),
			tx("t-5", "2026-02-01", { hold: true, payee: "Later" }),
		],
		deletion: [],
	};
}
