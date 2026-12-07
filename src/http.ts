// HTTP-сервер под Node. Два порта:
// - публичный — для клиентов из интернета (через туннель или обратный прокси), /mcp только с OAuth;
// - локальный — для агента на той же машине, без OAuth; наружу его не публиковать. С LOCAL_MCP_KEY — только с
//   заголовком `Authorization: Bearer <ключ>`: петлю хоста видит любой процесс машины, а не только агент.
// Туннель (например, cloudflared) часто стоит на том же хосте, и его запросы тоже приходят с петли,
// поэтому «свой» определяется портом, а не адресом источника.

import { timingSafeEqual } from "node:crypto";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createMcpHandler, hostHeaderValidationResponse, localhostAllowedHostnames } from "@modelcontextprotocol/server";
import type { Env } from "./env";
import { sqliteKV } from "./kv";
import { oauthProvider } from "./oauth";
import { createServer } from "./server";
import { fetchDiff, fetchSuggest } from "./zen";

type Handler = (req: Request) => Promise<Response>;

// С запасом на пакетную запись: commit повторяет ops превью.
const MAX_BODY = 4 * 1024 * 1024;

// Единственный вывод сервера — служебные строки без данных запросов (рамка 5).
const note = (line: string) => void process.stderr.write(`zen-mcp: ${line}\n`);

const SECRETS = [
	"ZENMONEY_TOKEN",
	"GITHUB_CLIENT_ID",
	"GITHUB_CLIENT_SECRET",
	"COOKIE_ENCRYPTION_KEY",
	"ALLOWED_GITHUB_LOGIN",
	"PREVIEW_HMAC_KEY",
] as const;

function context(): ExecutionContext {
	return {
		waitUntil: (promise: Promise<unknown>) => void promise.catch(() => {}),
		passThroughOnException() {},
		props: {},
	} as unknown as ExecutionContext;
}

// publicOrigin — адрес за туннелем: из него собираются resource и адреса OAuth, а не из Host запроса.
function bearerMatches(req: Request, key: string): boolean {
	const got = Buffer.from(req.headers.get("authorization") ?? "");
	const want = Buffer.from(`Bearer ${key}`);
	return got.length === want.length && timingSafeEqual(got, want);
}

// localKey — ключ локального порта (LOCAL_MCP_KEY); пусто — порт без ключа, как раньше.
export function createApp(env: Env, publicOrigin: string, localKey = "") {
	const mcp = createMcpHandler(() =>
		createServer({
			loadDiff: () => fetchDiff(env.ZENMONEY_TOKEN),
			pushDiff: (body) => fetchDiff(env.ZENMONEY_TOKEN, body),
			suggest: (items) => fetchSuggest(env.ZENMONEY_TOKEN, items),
			previewKey: env.PREVIEW_HMAC_KEY,
		}),
	);
	const provider = oauthProvider(publicOrigin, (req) => mcp.fetch(req));

	const publicHandler: Handler = async (req) => provider.fetch(req, env, context());

	const localHandler: Handler = async (req) => {
		// Защита от DNS rebinding: браузер со страницы чужого сайта не пройдёт по Host.
		const rejected = hostHeaderValidationResponse(req, localhostAllowedHostnames());
		if (rejected) return rejected;
		if (new URL(req.url).pathname !== "/mcp") return new Response("Not found", { status: 404 });
		if (localKey && !bearerMatches(req, localKey)) return new Response("Unauthorized", { status: 401 });
		return mcp.fetch(req);
	};

	return { publicHandler, localHandler };
}

function capped(req: IncomingMessage): ReadableStream {
	let size = 0;
	return (Readable.toWeb(req) as unknown as ReadableStream<Uint8Array>).pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				size += chunk.byteLength;
				if (size > MAX_BODY) controller.error(new Error("тело больше лимита"));
				else controller.enqueue(chunk);
			},
		}),
	);
}

function toRequest(req: IncomingMessage, origin: string): Request {
	const headers = new Headers();
	for (const [name, value] of Object.entries(req.headers)) {
		for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value]) headers.append(name, item);
	}
	const hasBody = req.method !== "GET" && req.method !== "HEAD";
	// Склейка, а не new URL(target, origin): цель вида //host/… или http://host/… подменила бы origin.
	return new Request(origin + req.url, {
		method: req.method,
		headers,
		body: hasBody ? capped(req) : undefined,
		duplex: "half",
	} as RequestInit);
}

async function send(res: ServerResponse, response: Response) {
	const headers: Record<string, string | string[]> = {};
	response.headers.forEach((value, name) => {
		if (name !== "set-cookie") headers[name] = value;
	});
	const cookies = response.headers.getSetCookie();
	if (cookies.length) headers["set-cookie"] = cookies;
	res.writeHead(response.status, headers);
	if (!response.body) return void res.end();
	// pipeline закрывает поток ответа (SSE), когда клиент отключился.
	await pipeline(Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream), res);
}

// origin(req) — адрес, от которого собирается URL запроса.
export function serve(handler: Handler, origin: (req: IncomingMessage) => string): Server {
	return createHttpServer(async (req, res) => {
		let response: Response;
		const target = req.url ?? "";
		try {
			if (!target.startsWith("/") || target.startsWith("//")) {
				response = new Response("Bad request", { status: 400 });
			} else if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) {
				response = new Response("Payload too large", { status: 413 });
			} else {
				response = await handler(toRequest(req, origin(req)));
			}
		} catch (error) {
			// Рамка 5: ни тел, ни текста ошибки — в нём может оказаться ответ ZenMoney. Путь — без query:
			// в query колбэка код и state OAuth.
			const path = target.split("?")[0];
			note(`${req.method} ${path} — ${error instanceof Error ? error.name : "ошибка"}`);
			response = new Response("Internal error", { status: 500 });
		}
		await send(res, response).catch(() => res.destroy());
	});
}

export function start() {
	const missing = [...SECRETS, "PUBLIC_ORIGIN"].filter((name) => !process.env[name]?.trim());
	if (missing.length) {
		note(`не заданы ${missing.join(", ")}`);
		process.exit(1);
	}
	const env = {
		...Object.fromEntries(SECRETS.map((name) => [name, process.env[name]!])),
		OAUTH_KV: sqliteKV(process.env.KV_PATH ?? "/data/oauth.sqlite"),
	} as Env;
	const publicOrigin = new URL(process.env.PUBLIC_ORIGIN!).origin;
	const host = process.env.BIND_HOST ?? "127.0.0.1";
	const publicPort = Number(process.env.PUBLIC_PORT ?? 8790);
	const localPort = Number(process.env.LOCAL_PORT ?? 8791);

	const localKey = process.env.LOCAL_MCP_KEY?.trim() ?? "";
	const { publicHandler, localHandler } = createApp(env, publicOrigin, localKey);
	serve(publicHandler, () => publicOrigin).listen(publicPort, host);
	serve(localHandler, (req) => `http://${req.headers.host ?? "127.0.0.1"}`).listen(localPort, host);
	note(`${publicOrigin} на ${host}:${publicPort}, локальный /mcp на ${host}:${localPort}${localKey ? " под ключом" : " без ключа"}`);
}
