// Запись через протокол MCP на поддельном ZenMoney в памяти.
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { createServer } from "../src/server";
import { keyOf } from "../src/write";
import type { Diff, ZenObject } from "../src/zen";
import { ACC_CARD, ACC_CASH, fixture, MERCHANT, TAG_CAFE, TAG_FOOD, USER } from "./fixture";

// Поддельный сервер: хранит diff, применяет присланные объекты, отвечает ими.
function fakeZen() {
	const state = fixture();
	let clock = 1_800_000_000;
	const pushed: Record<string, unknown>[] = [];
	return {
		state,
		pushed,
		now: () => clock,
		tick: (s: number) => (clock += s),
		loadDiff: async () => structuredClone(state) as Diff,
		suggest: async () => [],
		pushDiff: async (body: Record<string, unknown>) => {
			pushed.push(body);
			const response: Diff = { serverTimestamp: clock };
			for (const [type, objects] of Object.entries(body)) {
				if (!Array.isArray(objects)) continue;
				if (type === "deletion") {
					for (const d of objects as ZenObject[]) {
						const arr = state[String(d.object)] as ZenObject[];
						const idx = arr.findIndex((x) => x.id === d.id);
						if (d.object === "reminderMarker") {
							// Как ZenMoney (28.09): не последний платёж остаётся с state: "deleted", последний
							// уходит вместе с напоминанием и его удалёнными платежами.
							const marker = arr[idx];
							const rest = arr.filter((m) => m.reminder === marker.reminder && m.id !== d.id);
							if (rest.some((m) => m.state !== "deleted")) {
								arr[idx] = { ...marker, state: "deleted", changed: clock };
								continue;
							}
							state.reminderMarker = arr.filter((m) => m.reminder !== marker.reminder);
							state.reminder = (state.reminder as ZenObject[]).filter((r) => r.id !== marker.reminder);
							continue;
						}
						arr.splice(idx, 1);
						if (d.object === "reminder") {
							// Как ZenMoney: плановые платежи уходят вместе с напоминанием.
							state.reminderMarker = (state.reminderMarker as ZenObject[]).filter((m) => m.reminder !== d.id);
							response.reminderMarker = ((response.reminderMarker as ZenObject[]) ?? []).filter(
								(m) => m.reminder !== d.id,
							);
						}
					}
					continue;
				}
				const arr = state[type] as ZenObject[];
				const saved = (objects as ZenObject[]).map((o) => {
					if (type !== "transaction" || o.deleted !== true || o.reminderMarker == null) return o;
					// Как ZenMoney (28.09): удалённая операция теряет ссылку на платёж, платёж удаляется,
					// напоминание без платежей, кроме deleted, — тоже.
					const markers = state.reminderMarker as ZenObject[];
					const marker = markers.find((m) => m.id === o.reminderMarker);
					if (marker) {
						const rest = markers.filter((m) => m.reminder === marker.reminder && m.id !== marker.id);
						if (rest.some((m) => m.state !== "deleted")) state.reminderMarker = markers.filter((m) => m !== marker);
						else {
							state.reminderMarker = markers.filter((m) => m.reminder !== marker.reminder);
							state.reminder = (state.reminder as ZenObject[]).filter((r) => r.id !== marker.reminder);
						}
					}
					return { ...o, reminderMarker: null };
				});
				for (const o of saved) {
					const i = arr.findIndex((x) => keyOf(type, x) === keyOf(type, o));
					if (i >= 0) arr[i] = o;
					else arr.push(o);
				}
				response[type] = saved;
			}
			return response;
		},
	};
}

function client(zen: ReturnType<typeof fakeZen>, previewKey = "preview-key") {
	return async (name: string, args: Record<string, unknown>) => {
		const handler = createMcpHandler(() => createServer({ ...zen, previewKey }));
		const res = await handler.fetch(
			new Request("http://localhost/mcp", {
				method: "POST",
				headers: {
					Host: "localhost",
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
			}),
		);
		const body = await res.text();
		const data = body.startsWith("{") ? body : body.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
		const r = JSON.parse(data);
		if (r.error) return { error: r.error.message as string };
		const text = r.result.content[0].text as string;
		return r.result.isError ? { error: text } : JSON.parse(text);
	};
}

const newTx = {
	action: "create",
	type: "transaction",
	object: {
		date: "2026-03-01",
		incomeAccount: ACC_CARD,
		outcomeAccount: ACC_CARD,
		income: 0,
		outcome: 42,
		incomeInstrument: 2,
		outcomeInstrument: 2,
		payee: "Test Payee",
	},
};

describe("zen_write_preview → zen_write_commit", () => {
	it("create: дописывает служебные поля, пишет, повтор не дублирует", async () => {
		const zen = fakeZen();
		const call = client(zen);

		const preview = await call("zen_write_preview", { ops: [newTx] });
		const obj = preview.ops[0].object;
		expect(obj.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(obj).toMatchObject({ user: USER, changed: zen.now(), created: zen.now(), deleted: false, tag: null });
		expect(preview.before).toEqual([{ type: "transaction", id: obj.id, object: null }]);
		expect(preview.diff[0].changes.outcome).toEqual([null, 42]);
		expect(zen.pushed).toHaveLength(0);

		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(commit.not_confirmed).toEqual([]);
		expect(commit.after[0].object).toEqual(obj);
		expect(zen.pushed[0]).toMatchObject({ serverTimestamp: fixture().serverTimestamp, transaction: [obj] });
		expect((zen.state.transaction as ZenObject[]).some((t) => t.id === obj.id)).toBe(true);

		const again = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(again.error).toMatch(/уже создан/);
		expect(zen.pushed).toHaveLength(1);
	});

	it("заданный id сохраняется (детерминированный uuid5 агента)", async () => {
		const call = client(fakeZen());
		const id = "11111111-2222-5333-8444-555555555555";
		const preview = await call("zen_write_preview", { ops: [{ ...newTx, object: { ...newTx.object, id } }] });
		expect(preview.ops[0].object.id).toBe(id);
	});

	it("update: меняет только указанные поля, отдаёт полный объект; deleted: true — мягкое удаление", async () => {
		const zen = fakeZen();
		const call = client(zen);
		const preview = await call("zen_write_preview", {
			ops: [{ action: "update", type: "transaction", object: { id: "t-1", deleted: true } }],
		});
		expect(preview.diff[0].changes).toEqual({ deleted: [false, true] });
		expect(preview.before[0].object).toMatchObject({ id: "t-1", deleted: false, merchant: MERCHANT });
		expect(preview.ops[0].object).toMatchObject({ id: "t-1", deleted: true, merchant: MERCHANT, outcome: 10 });

		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(commit.before[0].object.deleted).toBe(false);
		expect(commit.after[0].object.deleted).toBe(true);
	});

	it("изменённые ops, чужой ключ и истёкший срок — отказ без записи", async () => {
		const zen = fakeZen();
		const call = client(zen);
		const preview = await call("zen_write_preview", { ops: [newTx] });

		const tampered = structuredClone(preview.ops);
		tampered[0].object.outcome = 4200;
		expect((await call("zen_write_commit", { ops: tampered, preview_token: preview.preview_token })).error).toMatch(
			/не совпадают/,
		);

		const other = client(zen, "another-key");
		expect(
			(await other("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token })).error,
		).toMatch(/не совпадают/);

		zen.tick(31 * 60);
		expect(
			(await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token })).error,
		).toMatch(/Срок превью истёк/);
		expect(zen.pushed).toHaveLength(0);
	});

	it("объект изменили после превью — отказ", async () => {
		const zen = fakeZen();
		const call = client(zen);
		const preview = await call("zen_write_preview", {
			ops: [{ action: "update", type: "account", object: { id: ACC_CASH, title: "Wallet 2" } }],
		});
		Object.assign((zen.state.account as ZenObject[])[1], { title: "Phone edit", changed: 1_900_000_000 });
		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(commit.error).toMatch(/изменён после превью/);
		expect(zen.pushed).toHaveLength(0);
	});

	it("сдвинулся только changed (ZenMoney дрожит сразу после записи) — commit проходит", async () => {
		const zen = fakeZen();
		const call = client(zen);
		const preview = await call("zen_write_preview", {
			ops: [{ action: "update", type: "transaction", object: { id: "t-1", comment: "y" } }],
		});
		(zen.state.transaction as ZenObject[])[0].changed! += 1;
		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(commit.error).toBeUndefined();
		expect(commit.not_confirmed).toEqual([]);
		expect(zen.pushed).toHaveLength(1);
	});

	it("превью подписывает ссылки названиями; новая категория видна в том же батче", async () => {
		const call = client(fakeZen());
		const tagId = "22222222-3333-4444-8555-666666666666";
		const preview = await call("zen_write_preview", {
			ops: [
				{ action: "create", type: "tag", object: { id: tagId, title: "Books", parent: null } },
				{ ...newTx, object: { ...newTx.object, tag: [tagId, TAG_CAFE], merchant: MERCHANT } },
			],
		});
		expect(preview.diff[1].labels).toMatchObject({
			outcomeAccount: [null, "Card"],
			tag: [null, ["Books", "Cafe"]],
			merchant: [null, "Corner Shop"],
			outcomeInstrument: [null, "USD"],
		});
	});

	it("счёт и операции одним батчем — отказ; баланс сменился после превью — отказ", async () => {
		const zen = fakeZen();
		const call = client(zen);
		const mixed = await call("zen_write_preview", {
			ops: [newTx, { action: "update", type: "account", object: { id: ACC_CARD, title: "Card 2" } }],
		});
		expect(mixed.error).toMatch(/разными превью/);

		const preview = await call("zen_write_preview", {
			ops: [{ action: "update", type: "account", object: { id: ACC_CARD, title: "Card 2" } }],
		});
		(zen.state.account as ZenObject[])[0].balance = 999;
		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(commit.error).toMatch(/Баланс счёта/);
	});

	it("changed при отправке больше прежнего, даже если часы отстают; повтор update отклонён", async () => {
		const zen = fakeZen();
		const call = client(zen);
		(zen.state.transaction as ZenObject[])[0].changed = 2_000_000_000; // «часы телефона спешат»
		const preview = await call("zen_write_preview", {
			ops: [{ action: "update", type: "transaction", object: { id: "t-1", comment: "x" } }],
		});
		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect((zen.pushed[0].transaction as ZenObject[])[0].changed).toBe(2_000_000_001);
		expect(commit.not_confirmed).toEqual([]);
		const again = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(again.error).toMatch(/изменён после превью/);
	});

	it("сервер вернул не то, что отправили, — not_confirmed", async () => {
		const zen = fakeZen();
		const push = zen.pushDiff;
		zen.pushDiff = async (body) => {
			const r = await push(body);
			(r.transaction as ZenObject[])[0] = { ...(r.transaction as ZenObject[])[0], outcome: 1 };
			return r;
		};
		const call = client(zen);
		const preview = await call("zen_write_preview", { ops: [newTx] });
		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		const key = `transaction:${preview.ops[0].object.id}`;
		expect(commit.not_confirmed).toEqual([key]);
		expect(commit.server_changes[key]).toEqual({ outcome: [42, 1] });
	});

	it("сервер вернул лишние поля со значением null — запись подтверждена", async () => {
		const zen = fakeZen();
		const push = zen.pushDiff;
		zen.pushDiff = async (body) => {
			const r = await push(body);
			(r.merchant as ZenObject[])[0] = { ...(r.merchant as ZenObject[])[0], category: null };
			return r;
		};
		const call = client(zen);
		const preview = await call("zen_write_preview", { ops: [{ action: "create", type: "merchant", object: { title: "New" } }] });
		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(commit.not_confirmed).toEqual([]);
		expect(commit.server_changes).toEqual({});
	});

	it("0 вместо null в opIncome / opOutcome — запись подтверждена", async () => {
		const zen = fakeZen();
		const push = zen.pushDiff;
		zen.pushDiff = async (body) => {
			const r = await push(body);
			(r.transaction as ZenObject[])[0] = { ...(r.transaction as ZenObject[])[0], opIncome: 0, opOutcome: 0 };
			return r;
		};
		const call = client(zen);
		const preview = await call("zen_write_preview", {
			ops: [{ action: "update", type: "transaction", object: { id: "t-1", comment: "x" } }],
		});
		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(commit.not_confirmed).toEqual([]);
		expect(commit.server_changes).toEqual({});
	});

	it("delete мерчанта: превью показывает объект и ссылки, commit шлёт deletion и сверяет по свежему diff", async () => {
		const zen = fakeZen();
		const call = client(zen);
		const merchant = { id: "33333333-4444-4555-8666-777777777777", user: USER, title: "Dup", changed: 1 };
		(zen.state.merchant as ZenObject[]).push(merchant);
		(zen.state.transaction as ZenObject[])[3].merchant = merchant.id; // t-4, удалённая
		const preview = await call("zen_write_preview", {
			ops: [{ action: "delete", type: "merchant", object: { id: merchant.id } }],
		});
		expect(preview.diff[0]).toMatchObject({
			action: "delete",
			title: "Dup",
			object: merchant,
			refs: { "transaction.merchant": { active: 0, inactive: 1 } },
		});
		expect(preview.before[0].object).toEqual(merchant);

		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(zen.pushed[0].deletion).toEqual([{ id: merchant.id, object: "merchant", stamp: zen.now(), user: USER }]);
		expect(zen.pushed[0].merchant).toBeUndefined();
		expect(commit.not_confirmed).toEqual([]);
		expect(commit.after).toEqual([{ type: "merchant", id: merchant.id, object: null }]);

		const again = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(again.error).toMatch(/уже удалён/);
	});

	it("delete: объект остался в diff после записи — not_confirmed", async () => {
		const zen = fakeZen();
		zen.pushDiff = async () => ({ serverTimestamp: zen.now() });
		const call = client(zen);
		const preview = await call("zen_write_preview", {
			ops: [
				{ action: "update", type: "transaction", object: { id: "t-1", merchant: null } },
				{ action: "delete", type: "merchant", object: { id: MERCHANT } },
			],
		});
		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(commit.not_confirmed).toEqual(["transaction:t-1", `merchant:${MERCHANT}`]);
	});

	it("слить дубль мерчанта одним превью: операции на новый, старый — delete", async () => {
		const zen = fakeZen();
		const call = client(zen);
		const keep = "44444444-5555-4666-8777-888888888888";
		const preview = await call("zen_write_preview", {
			ops: [
				{ action: "create", type: "merchant", object: { id: keep, title: "Corner Shop Ltd" } },
				{ action: "update", type: "transaction", object: { id: "t-1", merchant: keep } },
				{ action: "delete", type: "merchant", object: { id: MERCHANT } },
			],
		});
		expect(preview.error).toBeUndefined();
		expect(preview.diff[1].labels.merchant).toEqual(["Corner Shop", "Corner Shop Ltd"]);
		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(commit.not_confirmed).toEqual([]);
		expect((zen.state.merchant as ZenObject[]).map((m) => m.id)).toEqual([keep]);
	});

	it("delete: живые ссылки — отказ, в том числе появившиеся после превью", async () => {
		const zen = fakeZen();
		const call = client(zen);
		const cases: [unknown[], RegExp][] = [
			[[{ action: "delete", type: "merchant", object: { id: MERCHANT } }], /transaction\.merchant 1/],
			[[{ action: "delete", type: "tag", object: { id: TAG_FOOD } }], /transaction\.tag 1, tag\.parent 1/],
			[
				[
					{ action: "update", type: "transaction", object: { id: "t-1", merchant: null } },
					{ ...newTx, object: { ...newTx.object, merchant: MERCHANT } },
					{ action: "delete", type: "merchant", object: { id: MERCHANT } },
				],
				/transaction\.merchant 1/,
			],
		];
		for (const [ops, message] of cases) {
			expect((await call("zen_write_preview", { ops })).error).toMatch(message);
		}

		(zen.state.transaction as ZenObject[])[1].tag = null; // t-2 была единственной с Cafe
		const preview = await call("zen_write_preview", { ops: [{ action: "delete", type: "tag", object: { id: TAG_CAFE } }] });
		expect(preview.error).toBeUndefined();
		(zen.state.transaction as ZenObject[])[0].tag = [TAG_CAFE]; // правка с телефона после превью
		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(commit.error).toMatch(/ещё используется — transaction\.tag 1/);
		expect(zen.pushed).toHaveLength(0);
	});

	it("delete категории: бюджет и напоминание держат, обнулённый бюджет — нет; напоминание держит planned-маркер", async () => {
		const zen = fakeZen();
		const call = client(zen);
		const reminder = { id: "55555555-6666-4777-8888-999999999999", user: USER, tag: [TAG_CAFE], merchant: null, changed: 1 };
		const marker = { id: "66666666-7777-4888-8999-aaaaaaaaaaaa", user: USER, reminder: reminder.id, state: "planned", changed: 1 };
		(zen.state.transaction as ZenObject[])[1].tag = null;
		(zen.state.budget as ZenObject[]).push({ user: USER, tag: TAG_CAFE, date: "2026-01-01", income: 0, outcome: 100, changed: 1 });
		(zen.state.reminder as ZenObject[]).push(reminder);
		(zen.state.reminderMarker as ZenObject[]).push(marker);
		const del = (type: string, id: string) => call("zen_write_preview", { ops: [{ action: "delete", type, object: { id } }] });

		expect((await del("tag", TAG_CAFE)).error).toMatch(/reminder\.tag 1, budget\.tag 1/);
		expect((await del("reminder", reminder.id)).error).toMatch(/reminderMarker\.reminder 1/);

		marker.state = "processed";
		const preview = await del("reminder", reminder.id);
		expect(preview.diff[0].refs).toEqual({ "reminderMarker.reminder": { active: 0, inactive: 1 } });
		(zen.state.reminder as ZenObject[]).pop();
		(zen.state.budget as ZenObject[])[0].outcome = 0;
		expect((await del("tag", TAG_CAFE)).diff[0].refs).toEqual({ "budget.tag": { active: 0, inactive: 1 } });
	});

	it("reminder и reminderMarker: create с умолчаниями, marker в deleted, затем delete напоминания", async () => {
		const zen = fakeZen();
		const call = client(zen);
		const money = {
			incomeAccount: ACC_CARD,
			outcomeAccount: ACC_CARD,
			income: 0,
			outcome: 1,
			incomeInstrument: 2,
			outcomeInstrument: 2,
		};
		const reminderId = "77777777-8888-4999-8aaa-bbbbbbbbbbbb";
		const create = await call("zen_write_preview", {
			ops: [
				{ action: "create", type: "reminder", object: { id: reminderId, startDate: "2026-04-01", ...money } },
				{
					action: "create",
					type: "reminderMarker",
					object: { date: "2026-04-01", reminder: reminderId, tag: [TAG_CAFE], ...money },
				},
			],
		});
		expect(create.ops[0].object).toMatchObject({
			user: USER,
			tag: null,
			merchant: null,
			interval: null,
			step: null,
			points: null,
			endDate: null,
			notify: false,
		});
		expect(create.ops[1].object).toMatchObject({ state: "planned", notify: false, reminder: reminderId });
		expect(create.diff[1].labels).toMatchObject({ tag: [null, ["Cafe"]], outcomeAccount: [null, "Card"] });
		expect((await call("zen_write_commit", { ops: create.ops, preview_token: create.preview_token })).not_confirmed).toEqual(
			[],
		);
		const markerId = create.ops[1].object.id;

		const del = await call("zen_write_preview", {
			ops: [
				{ action: "update", type: "reminderMarker", object: { id: markerId, state: "deleted" } },
				{ action: "delete", type: "reminder", object: { id: reminderId } },
			],
		});
		expect(del.diff[0].changes).toEqual({ state: ["planned", "deleted"] });
		expect(del.diff[1].refs).toEqual({ "reminderMarker.reminder": { active: 0, inactive: 1 } });
		const commit = await call("zen_write_commit", { ops: del.ops, preview_token: del.preview_token });
		expect(commit.not_confirmed).toEqual([]);
		expect(zen.pushed[1]).toMatchObject({
			reminderMarker: [{ id: markerId, state: "deleted" }],
			deletion: [{ id: reminderId, object: "reminder" }],
		});
	});

	it("delete планового платежа и счёта через deletion; живые ссылки и debt — отказ", async () => {
		const zen = fakeZen();
		const ACC_OLD = "00000000-0000-4000-8000-00000000a003";
		const DEBT = "00000000-0000-4000-8000-00000000a004";
		(zen.state.account as ZenObject[]).push(
			{ id: ACC_OLD, user: USER, title: "Old", type: "cash", instrument: 2, archive: true, balance: 0, changed: 1 },
			{ id: DEBT, user: USER, title: "Debts", type: "debt", instrument: 2, archive: false, balance: 0, changed: 1 },
		);
		const money = { incomeAccount: ACC_OLD, outcomeAccount: ACC_OLD, income: 0, outcome: 1, incomeInstrument: 2, outcomeInstrument: 2 };
		(zen.state.reminder as ZenObject[]).push({ id: "r-1", user: USER, ...money, changed: 1 });
		(zen.state.reminderMarker as ZenObject[]).push(
			{ id: "m-planned", user: USER, reminder: "r-1", state: "planned", date: "2026-04-01", ...money, changed: 1 },
			{ id: "m-done", user: USER, reminder: "r-1", state: "processed", date: "2026-03-01", ...money, changed: 1 },
		);
		(zen.state.transaction as ZenObject[]).push(
			{ id: "t-9", user: USER, date: "2026-03-01", deleted: false, reminderMarker: "m-done", ...money, changed: 1 },
			{ id: "t-10", user: USER, date: "2026-02-01", deleted: true, ...money, changed: 1 },
		);
		const call = client(zen);
		const del = (type: string, id: string) => ({ action: "delete", type, object: { id } });

		expect((await call("zen_write_preview", { ops: [del("reminderMarker", "m-done")] })).error).toMatch(
			/ещё используется — transaction.reminderMarker 1/,
		);
		expect((await call("zen_write_preview", { ops: [del("account", DEBT)] })).error).toMatch(/debt системный/);
		expect((await call("zen_write_preview", { ops: [del("account", ACC_OLD)] })).error).toMatch(
			/transaction.incomeAccount 1, transaction.outcomeAccount 1, reminder.incomeAccount 1, reminder.outcomeAccount 1, reminderMarker.incomeAccount 1/,
		);

		const marker = await call("zen_write_preview", { ops: [del("reminderMarker", "m-planned")] });
		expect(marker.diff[0]).toMatchObject({ action: "delete", type: "reminderMarker", refs: {} });
		const markerCommit = await call("zen_write_commit", { ops: marker.ops, preview_token: marker.preview_token });
		expect(markerCommit.not_confirmed).toEqual([]);
		expect(zen.pushed[0].deletion).toEqual([{ id: "m-planned", object: "reminderMarker", stamp: zen.now(), user: USER }]);

		// Операцию — на другой счёт, напоминание — delete; затем счёт удаляется, удалённая операция не держит.
		const move = await call("zen_write_preview", {
			ops: [{ action: "update", type: "transaction", object: { id: "t-9", incomeAccount: ACC_CARD, outcomeAccount: ACC_CARD } }],
		});
		await call("zen_write_commit", { ops: move.ops, preview_token: move.preview_token });
		const rem = await call("zen_write_preview", { ops: [del("reminder", "r-1")] });
		await call("zen_write_commit", { ops: rem.ops, preview_token: rem.preview_token });
		const account = await call("zen_write_preview", { ops: [del("account", ACC_OLD)] });
		expect(account.diff[0].refs).toEqual({
			"transaction.incomeAccount": { active: 0, inactive: 1 },
			"transaction.outcomeAccount": { active: 0, inactive: 1 },
		});
		const commit = await call("zen_write_commit", { ops: account.ops, preview_token: account.preview_token });
		expect(commit.not_confirmed).toEqual([]);
		expect((zen.state.account as ZenObject[]).some((a) => a.id === ACC_OLD)).toBe(false);
	});

	it("delete планового платежа: не последний — state deleted, последний — вместе с напоминанием", async () => {
		const zen = fakeZen();
		const money = { incomeAccount: ACC_CARD, outcomeAccount: ACC_CARD, income: 0, outcome: 1, incomeInstrument: 2, outcomeInstrument: 2 };
		(zen.state.reminder as ZenObject[]).push({ id: "r-2", user: USER, ...money, changed: 1 });
		(zen.state.reminderMarker as ZenObject[]).push(
			{ id: "m-1", user: USER, reminder: "r-2", state: "planned", date: "2026-10-01", ...money, changed: 1 },
			{ id: "m-2", user: USER, reminder: "r-2", state: "planned", date: "2026-11-01", ...money, changed: 1 },
		);
		const call = client(zen);
		const del = (id: string) => ({ action: "delete", type: "reminderMarker", object: { id } });

		const first = await call("zen_write_preview", { ops: [del("m-1")] });
		expect(first.diff[0].cascade).toBeUndefined();
		const firstCommit = await call("zen_write_commit", { ops: first.ops, preview_token: first.preview_token });
		expect(firstCommit.not_confirmed).toEqual([]);
		expect(firstCommit.after[0].object).toMatchObject({ id: "m-1", state: "deleted" });

		const last = await call("zen_write_preview", { ops: [del("m-2")] });
		expect(last.diff[0].cascade).toEqual({ reminder: "r-2" });
		const lastCommit = await call("zen_write_commit", { ops: last.ops, preview_token: last.preview_token });
		expect(lastCommit.not_confirmed).toEqual([]);
		expect(zen.state.reminder).toEqual([]);
		expect(zen.state.reminderMarker).toEqual([]);
	});

	it("deleted: true у операции с платежом: дифф обещает каскад, обнулённая ссылка подтверждена", async () => {
		const zen = fakeZen();
		const money = { incomeAccount: ACC_CARD, outcomeAccount: ACC_CARD, income: 0, outcome: 1, incomeInstrument: 2, outcomeInstrument: 2 };
		(zen.state.reminder as ZenObject[]).push(
			{ id: "r-3", user: USER, ...money, changed: 1 },
			{ id: "r-4", user: USER, ...money, changed: 1 },
		);
		(zen.state.reminderMarker as ZenObject[]).push(
			{ id: "m-3a", user: USER, reminder: "r-3", state: "processed", date: "2026-09-01", ...money, changed: 1 },
			{ id: "m-3b", user: USER, reminder: "r-3", state: "deleted", date: "2026-10-01", ...money, changed: 1 },
			{ id: "m-4a", user: USER, reminder: "r-4", state: "processed", date: "2026-09-01", ...money, changed: 1 },
			{ id: "m-4b", user: USER, reminder: "r-4", state: "planned", date: "2026-10-01", ...money, changed: 1 },
		);
		(zen.state.transaction as ZenObject[]).push(
			{ id: "t-rm3", user: USER, date: "2026-09-01", deleted: false, reminderMarker: "m-3a", ...money, changed: 1 },
			{ id: "t-rm4", user: USER, date: "2026-09-01", deleted: false, reminderMarker: "m-4a", ...money, changed: 1 },
		);
		const call = client(zen);
		const del = (id: string) => ({ action: "update", type: "transaction", object: { id, deleted: true } });

		const last = await call("zen_write_preview", { ops: [del("t-rm3")] });
		expect(last.diff[0].cascade).toEqual({ reminderMarker: "m-3a", reminder: "r-3" });
		const lastCommit = await call("zen_write_commit", { ops: last.ops, preview_token: last.preview_token });
		expect(lastCommit.not_confirmed).toEqual([]);
		expect((zen.state.reminder as ZenObject[]).map((r) => r.id)).toEqual(["r-4"]);

		const kept = await call("zen_write_preview", { ops: [del("t-rm4")] });
		expect(kept.diff[0].cascade).toEqual({ reminderMarker: "m-4a" });
		const keptCommit = await call("zen_write_commit", { ops: kept.ops, preview_token: kept.preview_token });
		expect(keptCommit.not_confirmed).toEqual([]);
		expect((zen.state.reminderMarker as ZenObject[]).map((m) => m.id)).toEqual(["m-4b"]);
	});

	it("отказы превью для напоминаний: нет полей, чужая ссылка, delete маркера", async () => {
		const call = client(fakeZen());
		const cases: [unknown, RegExp][] = [
			[{ action: "create", type: "reminder", object: { payee: "x" } }, /нет полей startDate, incomeAccount/],
			[{ action: "create", type: "reminderMarker", object: { ...newTx.object } }, /нет полей reminder/],
			[{ action: "create", type: "reminderMarker", object: { ...newTx.object, reminder: "nope" } }, /такого reminder нет/],
			[
				{ action: "create", type: "reminder", object: { ...newTx.object, startDate: "2026-04-01", merchant: "nope" } },
				/такого merchant нет/,
			],
			[{ action: "delete", type: "reminderMarker", object: { id: "m" } }, /нет в базе/],
		];
		for (const [op, message] of cases) {
			expect((await call("zen_write_preview", { ops: [op] })).error).toMatch(message);
		}
	});

	it("budget: ключ (tag, date) — create новой пары, update существующей, обнуление", async () => {
		const zen = fakeZen();
		const call = client(zen);
		const TOTAL = "00000000-0000-0000-0000-000000000000";
		(zen.state.budget as ZenObject[]).push(
			{ user: USER, tag: TAG_CAFE, date: "2026-04-01", income: 0, outcome: 100, outcomeLock: true, changed: 1 },
			{ user: USER, tag: TAG_CAFE, date: "2026-05-01", income: 0, outcome: 7, changed: 1 },
		);
		const preview = await call("zen_write_preview", {
			ops: [
				{ action: "create", type: "budget", object: { tag: TAG_FOOD, date: "2026-04-01", outcome: 50 } },
				{ action: "create", type: "budget", object: { tag: TAG_CAFE, date: "2026-04-01", outcome: 0, income: 0, outcomeLock: false } },
				{ action: "update", type: "budget", object: { tag: null, date: "2026-04-01", outcome: 10 } },
				{ action: "update", type: "budget", object: { tag: TOTAL, date: "2026-04-01", outcome: 500 } },
			],
		});
		expect(preview.ops.map((op: { action: string }) => op.action)).toEqual(["create", "update", "create", "create"]);
		expect(preview.ops[0].object).toEqual({
			tag: TAG_FOOD,
			date: "2026-04-01",
			income: 0,
			outcome: 50,
			incomeLock: false,
			outcomeLock: false,
			isIncomeForecast: false,
			isOutcomeForecast: false,
			user: USER,
			changed: zen.now(),
		});
		expect(preview.diff[1]).toMatchObject({
			id: `${TAG_CAFE}/2026-04-01`,
			changes: { outcome: [100, 0], outcomeLock: [true, false] },
		});
		expect(preview.diff[0].labels.tag).toEqual([null, "Food"]);
		expect(preview.before.map((b: { id: string }) => b.id)).toEqual([
			`${TAG_FOOD}/2026-04-01`,
			`${TAG_CAFE}/2026-04-01`,
			"null/2026-04-01",
			`${TOTAL}/2026-04-01`,
		]);

		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(commit.not_confirmed).toEqual([]);
		const may = (zen.state.budget as ZenObject[]).find((b) => b.date === "2026-05-01");
		expect(may?.outcome).toBe(7); // другой месяц той же категории не тронут
		expect(zen.pushed[0].budget).toHaveLength(4);

		const again = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(again.error).toMatch(/уже создан|изменён после превью/);
	});

	it("отказы превью для бюджета", async () => {
		const call = client(fakeZen());
		const cases: [unknown, RegExp][] = [
			[{ action: "create", type: "budget", object: { tag: TAG_FOOD, date: "2026-04-15" } }, /первое число/],
			[{ action: "create", type: "budget", object: { date: "2026-04-01" } }, /нет полей tag/],
			[{ action: "create", type: "budget", object: { tag: "nope", date: "2026-04-01" } }, /такого tag нет/],
			[{ action: "create", type: "budget", object: { id: "x", tag: null, date: "2026-04-01" } }, /нет id/],
			[{ action: "delete", type: "budget", object: { tag: null, date: "2026-04-01" } }, /income: 0, outcome: 0/],
		];
		for (const [op, message] of cases) {
			expect((await call("zen_write_preview", { ops: [op] })).error).toMatch(message);
		}
		const dup = { action: "create", type: "budget", object: { tag: null, date: "2026-04-01" } };
		expect((await call("zen_write_preview", { ops: [dup, dup] })).error).toMatch(/повторяется/);
	});

	it("create account: умолчания, balance по startBalance; кредит без условий и debt — отказ", async () => {
		const zen = fakeZen();
		const call = client(zen);
		const preview = await call("zen_write_preview", {
			ops: [{ action: "create", type: "account", object: { title: "Jar", type: "cash", instrument: 2, startBalance: 15 } }],
		});
		expect(preview.ops[0].object).toMatchObject({
			title: "Jar",
			type: "cash",
			instrument: 2,
			startBalance: 15,
			balance: 15,
			inBalance: true,
			archive: false,
			creditLimit: 0,
			payoffStep: null,
			user: USER,
		});
		expect(preview.diff[0].labels.instrument).toEqual([null, "USD"]);
		const commit = await call("zen_write_commit", { ops: preview.ops, preview_token: preview.preview_token });
		expect(commit.not_confirmed).toEqual([]);
		expect((zen.state.account as ZenObject[]).some((a) => a.title === "Jar")).toBe(true);

		const deposit = { title: "Dep", type: "deposit", instrument: 2 };
		expect((await call("zen_write_preview", { ops: [{ action: "create", type: "account", object: deposit }] })).error).toMatch(
			/нет полей startDate, percent, endDateOffset, endDateOffsetInterval, capitalization/,
		);
		const full = {
			...deposit,
			startDate: "2026-01-01",
			percent: 5,
			endDateOffset: 12,
			endDateOffsetInterval: "month",
			capitalization: true,
		};
		const ok = await call("zen_write_preview", { ops: [{ action: "create", type: "account", object: full }] });
		expect(ok.ops[0].object).toMatchObject({ payoffStep: 0, payoffInterval: null, balance: 0 });
		const debt = { title: "Debts", type: "debt", instrument: 2 };
		expect((await call("zen_write_preview", { ops: [{ action: "create", type: "account", object: debt }] })).error).toMatch(/type —/);
	});

	it("ограничения полей из вики — отказ превью", async () => {
		const zen = fakeZen();
		(zen.state.reminder as ZenObject[]).push({ id: "r-old", user: USER, step: 0, points: [0], changed: 1 });
		const call = client(zen);
		const reminder = { ...newTx.object, startDate: "2026-04-01" };
		const cases: [unknown, RegExp][] = [
			[{ ...newTx, object: { ...newTx.object, outcome: -1 } }, /outcome — число >= 0/],
			[{ ...newTx, object: { ...newTx.object, income: "5" } }, /income — число >= 0/],
			[{ ...newTx, object: { ...newTx.object, opOutcome: -3, opOutcomeInstrument: 3 } }, /opOutcome/],
			[{ ...newTx, object: { ...newTx.object, latitude: 91 } }, /latitude/],
			[{ ...newTx, object: { ...newTx.object, longitude: -181 } }, /longitude/],
			[{ ...newTx, object: { ...newTx.object, reminderMarker: "nope" } }, /такого reminderMarker нет/],
			[{ action: "create", type: "reminder", object: { ...reminder, interval: "fortnight" } }, /interval/],
			[{ action: "create", type: "reminder", object: { ...reminder, step: -1 } }, /step — целое/],
			[{ action: "create", type: "reminder", object: { ...reminder, interval: "day", step: 7, points: [0, 7] } }, /точка < step/],
			[{ action: "update", type: "reminder", object: { id: "r-old", points: [0, 1.5] } }, /массив целых/],
			[{ action: "create", type: "reminderMarker", object: { ...newTx.object, date: "2026-04-01", reminder: "r-old", state: "done" } }, /state/],
			[{ action: "update", type: "account", object: { id: ACC_CASH, type: "debt" } }, /type —/],
			[{ action: "update", type: "account", object: { id: ACC_CASH, creditLimit: -5 } }, /creditLimit/],
			[{ action: "update", type: "account", object: { id: ACC_CASH, percent: 100 } }, /percent/],
			[{ action: "update", type: "account", object: { id: ACC_CASH, payoffInterval: "week" } }, /payoffInterval/],
			[{ action: "update", type: "account", object: { id: ACC_CASH, payoffStep: 2 } }, /payoffStep — 0 или null/],
			[{ action: "update", type: "account", object: { id: ACC_CASH, company: 999 } }, /такого company нет/],
			[{ action: "update", type: "tag", object: { id: TAG_FOOD, parent: TAG_FOOD } }, /своим родителем/],
			[{ action: "create", type: "tag", object: { title: "Deep", parent: TAG_CAFE } }, /вложенность не больше 1/],
			[{ action: "update", type: "tag", object: { id: TAG_FOOD, parent: "00000000-0000-4000-8000-00000000b009" } }, /такого tag нет/],
		];
		for (const [op, message] of cases) {
			expect((await call("zen_write_preview", { ops: [op] })).error, JSON.stringify(op)).toMatch(message);
		}
		// У категории с дочерними нет родителя; новый родитель из этого же батча — тоже проверяется.
		const parent = { action: "create", type: "tag", object: { id: "00000000-0000-4000-8000-00000000b009", title: "Top" } };
		const move = { action: "update", type: "tag", object: { id: TAG_FOOD, parent: "00000000-0000-4000-8000-00000000b009" } };
		expect((await call("zen_write_preview", { ops: [parent, move] })).error).toMatch(/есть дочерние/);

		// Разовое напоминание (step: 0, points: [0]) и update других полей старого объекта проходят.
		const ok = [
			{ action: "create", type: "reminder", object: { ...reminder, step: 0, points: [0] } },
			{ action: "update", type: "reminder", object: { id: "r-old", comment: "x" } },
			{ action: "update", type: "account", object: { id: ACC_CASH, company: 10, creditLimit: 0 } },
			{ action: "update", type: "tag", object: { id: TAG_CAFE, parent: null } },
		];
		expect((await call("zen_write_preview", { ops: ok })).error).toBeUndefined();
	});

	it("ревью: null в обязательных, debt, смена type на loan, полный объект и висячие ссылки в неизменённых полях", async () => {
		const zen = fakeZen();
		const DEBT = "00000000-0000-4000-8000-00000000a004";
		const LOAN = "00000000-0000-4000-8000-00000000a005";
		(zen.state.account as ZenObject[]).push(
			{ id: DEBT, user: USER, title: "Debts", type: "debt", instrument: 2, archive: false, balance: 0, changed: 1 },
			// Старый кредит с нарушением и висячей company — как бывает в базе.
			{ id: LOAN, user: USER, title: "Old loan", type: "loan", instrument: 2, company: 999, payoffInterval: null, payoffStep: 3, balance: 0, changed: 1 },
		);
		(zen.state.transaction as ZenObject[])[0].reminderMarker = "gone";
		const call = client(zen);
		const nulls = { title: null, type: "loan", instrument: null, startDate: null, percent: null, endDateOffset: null, endDateOffsetInterval: null, capitalization: null };
		const cases: [unknown, RegExp][] = [
			[{ action: "create", type: "account", object: nulls }, /нет полей title, instrument, startDate/],
			[{ action: "update", type: "account", object: { id: DEBT, type: "cash" } }, /debt системный/],
			[{ action: "update", type: "account", object: { id: ACC_CASH, type: "deposit" } }, /у deposit нет полей startDate/],
			[{ action: "update", type: "account", object: { id: LOAN, company: 998 } }, /такого company нет/],
		];
		for (const [op, message] of cases) {
			expect((await call("zen_write_preview", { ops: [op] })).error, JSON.stringify(op)).toMatch(message);
		}
		const loan = (zen.state.account as ZenObject[]).find((a) => a.id === LOAN)!;
		const t1 = (zen.state.transaction as ZenObject[])[0];
		const ok = await call("zen_write_preview", {
			ops: [{ action: "update", type: "account", object: { ...loan, archive: true } }],
		});
		expect(ok.error).toBeUndefined();
		const tx = await call("zen_write_preview", { ops: [{ action: "update", type: "transaction", object: { ...t1, comment: "x" } }] });
		expect(tx.error).toBeUndefined();
	});

	it("отказы превью: create account, deletion, удалённая операция, чужой id, нет полей, смена user", async () => {
		const call = client(fakeZen());
		const cases: [unknown, RegExp][] = [
			[{ action: "create", type: "account", object: { title: "X" } }, /нет полей type, instrument/],
			[{ action: "update", type: "transaction", object: { id: "t-1", deletion: [] } }, /deletion/],
			[{ action: "update", type: "transaction", object: { id: "nope" } }, /нет в базе/],
			[{ action: "update", type: "transaction", object: { id: "t-4", comment: "x" } }, /удалён/],
			[{ action: "update", type: "transaction", object: { id: "t-4", deleted: false } }, /удалён/],
			[{ action: "update", type: "merchant", object: { id: MERCHANT, deleted: true } }, /только у transaction/],
			[{ action: "delete", type: "transaction", object: { id: "t-1" } }, /deleted: true/],
			[{ action: "delete", type: "account", object: { id: ACC_CARD } }, /ещё используется — transaction.incomeAccount/],
			[{ action: "delete", type: "merchant", object: { id: "nope" } }, /нет в базе/],
			[{ action: "create", type: "transaction", object: { date: "2026-03-01" } }, /нет полей/],
			[{ action: "update", type: "merchant", object: { id: MERCHANT, user: 999 } }, /user менять нельзя/],
			[{ action: "create", type: "merchant", object: { id: MERCHANT, title: "Dup" } }, /уже есть в базе/],
			[{ action: "create", type: "transaction", object: { ...newTx.object, id: "t-1" } }, /должен быть UUID/],
			[{ action: "create", type: "transaction", object: { ...newTx.object, tag: ["nope"] } }, /такого tag нет/],
			[{ action: "create", type: "transaction", object: { ...newTx.object, outcomeAccount: "nope" } }, /такого account нет/],
		];
		for (const [op, message] of cases) {
			expect((await call("zen_write_preview", { ops: [op] })).error).toMatch(message);
		}
	});
});
