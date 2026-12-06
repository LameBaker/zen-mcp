// Замена флага Workers global_fetch_strictly_public для Node. Без флага провайдер не включает CIMD:
// по client_id-URL сервер сам скачивает метаданные клиента, и чужой client_id (или редирект с него)
// увёл бы запрос на петлю — в том числе на локальный порт без OAuth. Адрес пира проверяется после
// connect, так закрываются разом IP-литералы, DNS rebinding и редиректы; фильтр в lookup отсекает
// непубличное ещё до соединения, чтобы не уходили даже SYN и ClientHello.

import { lookup } from "node:dns";
import { BlockList, isIPv4 } from "node:net";
import { Agent, buildConnector, setGlobalDispatcher } from "undici";

const blocked = new BlockList();
for (const [net, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
] as const) {
	blocked.addSubnet(net, prefix, "ipv4");
}
for (const [net, prefix] of [
	["::", 96], // в том числе :: и ::1; IPv4-compatible
	["64:ff9b::", 96], // NAT64
	["64:ff9b:1::", 48],
	["2002::", 16], // 6to4
	["fc00::", 7],
	["fe80::", 10],
	["ff00::", 8],
] as const) {
	blocked.addSubnet(net, prefix, "ipv6");
}

export function isPublicAddress(address: string): boolean {
	const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
	const ip = mapped ?? address;
	return !blocked.check(ip, isIPv4(ip) ? "ipv4" : "ipv6");
}

type LookupCallback = (error: Error | null, address?: unknown, family?: number) => void;

function publicLookup(hostname: string, options: { all?: boolean }, callback: LookupCallback) {
	lookup(hostname, { ...options, all: true }, (error, addresses) => {
		if (error) return callback(error);
		const allowed = addresses.filter((a) => isPublicAddress(a.address));
		if (!allowed.length) return callback(new Error(`У ${hostname} нет публичных адресов`));
		if (options.all) return callback(null, allowed);
		callback(null, allowed[0].address, allowed[0].family);
	});
}

export function installStrictPublicFetch() {
	const connect = buildConnector({ lookup: publicLookup } as buildConnector.BuildOptions);
	setGlobalDispatcher(
		new Agent({
			connect(options, callback) {
				connect(options, (error, socket) => {
					if (error) return callback(error, null);
					const address = socket.remoteAddress;
					if (address && isPublicAddress(address)) return callback(null, socket);
					socket.destroy();
					callback(new Error(`Запрос на непубличный адрес ${address ?? "?"} запрещён`), null);
				});
			},
		}),
	);
	// Провайдер проверяет именно этот флаг, прежде чем включить CIMD.
	(globalThis as { Cloudflare?: unknown }).Cloudflare = {
		compatibilityFlags: { global_fetch_strictly_public: true },
	};
}
