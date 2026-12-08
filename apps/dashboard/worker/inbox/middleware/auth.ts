import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import { Hono } from "hono";
import type { MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Context } from "hono";
import type { HonoEnv } from "../env.ts";
import {
	SESSION_COOKIE,
	SESSION_TTL,
	createSessionToken,
	verifySession,
	type AccessType,
	type SessionPayload,
	type UserType,
} from "../lib/session.ts";

export type { AccessType, SessionPayload, UserType };

function bearerToken(header: string | undefined): string | undefined {
	if (!header) return undefined;
	return /^Bearer\s+(\S+)$/i.exec(header.trim())?.[1];
}

// What a phone token may do: read threads and mailboxes, open attachments, change thread state,
// reply, renew itself and sign itself out. Admin, API keys, account and 2FA settings, and the
// dashboard need the web session. Keep this list to what the app calls.
const PHONE_ROUTES: ReadonlyArray<readonly [method: string, path: RegExp]> = [
	["GET", /^\/api\/inbox\/threads(\/[^/]+)?\/?$/],
	["GET", /^\/api\/inbox\/inboxes\/?$/],
	["GET", /^\/api\/inbox\/attachments\/[^/]+$/],
	["POST", /^\/api\/inbox\/threads\/[^/]+\/(mark-read|mark-unread)$/],
	["PATCH", /^\/api\/inbox\/threads\/[^/]+\/state$/],
	["POST", /^\/api\/inbox\/compose\/?$/],
	["POST", /^\/api\/auth\/mobile\/refresh$/],
	["DELETE", /^\/api\/auth\/mobile\/devices\/[^/]+$/],
];

export function isPhoneRoute(method: string, path: string): boolean {
	return PHONE_ROUTES.some(([m, pattern]) => m === method && pattern.test(path));
}

/**
 * Resolves the session from a bearer token or the cookie. See verifySession for what is checked.
 * Phone tokens are accepted only as a bearer token, and only on PHONE_ROUTES.
 */
export async function getSession(c: Context<HonoEnv>): Promise<SessionPayload | null> {
	const bearer = bearerToken(c.req.header("Authorization"));
	const token = bearer ?? getCookie(c, SESSION_COOKIE);
	const allowDevice = !!bearer && isPhoneRoute(c.req.method, c.req.path);
	return verifySession(token, c.env, { allowDevice });
}

export async function saveSession(c: Context<HonoEnv>, data: SessionPayload): Promise<void> {
	const token = await createSessionToken(c.env.SESSION_SECRET, data);

	const hostname = new URL(c.req.url).hostname;
	const isLocalDev = hostname === "localhost" || hostname === "127.0.0.1";

	setCookie(c, SESSION_COOKIE, token, {
		httpOnly: true,
		secure: !isLocalDev,
		sameSite: "Lax",
		path: "/",
		maxAge: SESSION_TTL,
	});
}

export function clearSession(c: Context<HonoEnv>): void {
	deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

/** Middleware: require valid session, set userId + userType + accessTypes on context. */
export const requireSession = createMiddleware<HonoEnv>(async (c, next) => {
	const session = await getSession(c);
	if (!session) throw new HTTPException(401, { message: "Unauthorized" });
	c.set("userId", session.userId);
	c.set("userType", session.userType);
	c.set("accessTypes", session.accessTypes);
	await next();
});

/** Middleware: require admin authority. */
export const requireAdmin = createMiddleware<HonoEnv>(async (c, next) => {
	const userType = c.get("userType");
	if (userType !== "admin") {
		throw new HTTPException(403, { message: "Forbidden: Admin access required" });
	}
	await next();
});

/** Middleware: require specific product access capability. */
export const requireAccess = (type: AccessType) =>
	createMiddleware<HonoEnv>(async (c, next) => {
		const userType = c.get("userType");
		const accessTypes = c.get("accessTypes") ?? [];
		if (userType === "admin" || accessTypes.includes(type)) {
			return await next();
		}
		throw new HTTPException(403, { message: `Forbidden: '${type}' access required` });
	});

/** Middleware: require API access. */
export const requireApi = requireAccess("api");

/** Middleware: require tester access (Test Mailbox access). */
export const requireTester = requireAccess("tester");

/** Middleware: require Inbox access. */
export const requireInbox = requireAccess("inbox");

/**
 * Wrap a router so `guard` runs only for that router's own routes.
 *
 * Do not use `group.use("/*", guard)` on a sub-app mounted at "/": Hono applies
 * it to every route registered after it, so one group's guard (say requireAdmin)
 * silently blocks the groups mounted below it. Mount each guarded router at its
 * own prefix instead: `app.route("/keys", guarded(requireAdmin, keysRouter))`.
 */
export function guarded(guard: MiddlewareHandler<HonoEnv>, router: Hono<HonoEnv>): Hono<HonoEnv> {
	const wrapper = new Hono<HonoEnv>();
	wrapper.use("*", guard);
	wrapper.route("/", router);
	return wrapper;
}
