// OAuth вокруг /mcp на публичном порту. Грант выдаёт authHandler после входа через GitHub.

import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { authHandler } from "./auth";
import { type Env, isAllowedLogin, type Props } from "./env";

export type McpFetch = (req: Request, env: Env, ctx: ExecutionContext) => Response | Promise<Response>;

// origin — адрес, под которым сервер виден клиентам: из него собирается канонический resource.
export function oauthProvider(origin: string, mcp: McpFetch): OAuthProvider<Env> {
	return new OAuthProvider<Env>({
		apiRoute: "/mcp",
		apiHandler: {
			fetch(req, env, ctx) {
				// Повторная сверка на каждом запросе: смена ALLOWED_GITHUB_LOGIN отсекает старые гранты.
				const props = (ctx as ExecutionContext & { props?: Props }).props;
				if (!isAllowedLogin(props?.login, env.ALLOWED_GITHUB_LOGIN)) {
					return new Response("Forbidden", { status: 403 });
				}
				return mcp(req, env, ctx);
			},
		} satisfies ExportedHandler<Env>,
		defaultHandler: authHandler as ExportedHandler<Env>,
		authorizeEndpoint: "/authorize",
		tokenEndpoint: "/token",
		clientRegistrationEndpoint: "/register",
		clientIdMetadataDocumentEnabled: true,
		resourceMetadata: { resource: `${origin}/mcp`, resource_name: "zen-mcp" },
	});
}
