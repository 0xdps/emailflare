// Phone linking.
// POST /api/auth/mobile/pair    — signed-in inbox user confirms password or 2FA, receives a QR
// POST /api/auth/mobile/claim   — the phone exchanges that code for its own session
// POST /api/auth/mobile/refresh — the phone renews its session before it expires
// GET  /api/auth/mobile/devices — phones on this account (admins may pass ?userId=)
// DELETE /api/auth/mobile/devices/:id — revoke one phone (a phone may revoke only itself)

import { Hono } from "hono";
import { zValidator } from "@hono/zod-validator";
import { z } from "zod";
import { verifyPassword } from "../lib/password.ts";
import { getSession } from "../middleware/auth.ts";
import {
	MOBILE_SESSION_TTL,
	createSessionToken,
	parseAccessTypes,
	type AccessType,
	type SessionPayload,
	type UserType,
} from "../lib/session.ts";
import { PAIRING_TTL_SECONDS, pairingCode, pairingHash, pairingQr } from "../lib/mobile.ts";
import { checkLoginRateLimit } from "../middleware/loginRateLimit.ts";
import { consumeSignInCode } from "../lib/totp.ts";
import { isLockedOut, recordLoginFailure } from "./auth.ts";
import { writeAudit } from "../lib/audit.ts";
import type { HonoEnv } from "../env.ts";

const app = new Hono<HonoEnv>();

const pairSchema = z.object({
	password: z.string().max(200).optional(),
});

const claimSchema = z.object({
	code: z.string().min(20).max(200),
	name: z.string().trim().min(1).max(80),
	platform: z.enum(["android", "ios"]),
});

function clientIp(c: { req: { header: (name: string) => string | undefined } }): string {
	return c.req.header("CF-Connecting-IP") ?? c.req.header("X-Forwarded-For")?.split(",")[0].trim() ?? "unknown";
}

function deploymentOrigin(c: { req: { url: string }; env: { PUBLIC_URL?: string } }): string {
	return (c.env.PUBLIC_URL || new URL(c.req.url).origin).replace(/\/$/, "");
}

async function inboxSession(c: Parameters<typeof getSession>[0]): Promise<SessionPayload | Response> {
	const session = await getSession(c);
	if (!session) return c.json({ error: "Unauthorized" }, 401);
	if (session.userType !== "admin" && !session.accessTypes.includes("inbox")) {
		return c.json({ error: "Forbidden: 'inbox' access required" }, 403);
	}
	return session;
}

function isSession(value: SessionPayload | Response): value is SessionPayload {
	return "userId" in value;
}

function mobileExpiry(): string {
	return new Date(Date.now() + MOBILE_SESSION_TTL * 1000).toISOString();
}

interface DeviceRow {
	id: string;
	name: string;
	platform: "android" | "ios";
	created_at: string;
	last_seen_at: string;
}

function presentDevice(row: DeviceRow) {
	return {
		id: row.id,
		name: row.name,
		platform: row.platform,
		createdAt: row.created_at,
		lastSeenAt: row.last_seen_at,
	};
}

// POST /api/auth/mobile/pair
app.post("/pair", zValidator("json", pairSchema), async (c) => {
	const ip = clientIp(c);
	if (!(await checkLoginRateLimit(ip, c.env.RATE_LIMIT_KV))) {
		return c.json({ error: "Too many attempts. Try again in a minute." }, 429);
	}

	const session = await inboxSession(c);
	if (!isSession(session)) return session;

	if (await isLockedOut(c.env.DB, session.email)) {
		return c.json({ error: "Too many failed attempts for this account. Try again in 15 minutes." }, 429);
	}

	const user = await c.env.DB.prepare(
		"SELECT id, password_hash, totp_enabled, totp_secret FROM users WHERE id = ? LIMIT 1",
	)
		.bind(session.userId)
		.first<{ id: string; password_hash: string; totp_enabled: number; totp_secret: string | null }>();
	if (!user) return c.json({ error: "Unauthorized" }, 401);

	// 400, not 401: the browser session is still valid. A 401 here would sign the inbox out.
	if (user.totp_enabled === 1 && user.totp_secret) {
		const code = c.req.header("X-EmailFlare-OTP") ?? "";
		if (!code) return c.json({ error: "totp_required" }, 400);
		const accepted = await consumeSignInCode(c.env.DB, c.env.RATE_LIMIT_KV, user.id, user.totp_secret, code);
		if (!accepted) {
			await recordLoginFailure(c.env.DB, session.email, "mobile_pair_bad_code", ip, session.userId);
			return c.json({ error: "totp_required" }, 400);
		}
	} else {
		const password = c.req.valid("json").password ?? "";
		if (!password) return c.json({ error: "Password is required." }, 400);
		if (!(await verifyPassword(password, user.password_hash))) {
			await recordLoginFailure(c.env.DB, session.email, "mobile_pair_bad_password", ip, session.userId);
			return c.json({ error: "Password does not match." }, 400);
		}
	}

	const code = pairingCode();
	const expiresAt = new Date(Date.now() + PAIRING_TTL_SECONDS * 1000).toISOString();
	await c.env.DB.prepare("DELETE FROM mobile_pairings WHERE user_id = ?").bind(session.userId).run();
	await c.env.DB.prepare("INSERT INTO mobile_pairings (code_hash, user_id, expires_at) VALUES (?, ?, ?)")
		.bind(await pairingHash(code), session.userId, expiresAt)
		.run();

	await writeAudit(c.env.DB, {
		actorId: session.userId,
		action: "mobile.pair",
		targetType: "user",
		targetId: session.userId,
		detail: `ip=${ip}`,
	});

	return c.json({ qr: pairingQr(deploymentOrigin(c), code), expiresAt });
});

// POST /api/auth/mobile/claim
app.post("/claim", zValidator("json", claimSchema), async (c) => {
	const ip = clientIp(c);
	if (!(await checkLoginRateLimit(`mobile-claim:${ip}`, c.env.RATE_LIMIT_KV))) {
		return c.json({ error: "Too many attempts. Try again in a minute." }, 429);
	}

	const { code, name, platform } = c.req.valid("json");
	const now = new Date().toISOString();
	const claimed = await c.env.DB.prepare(
		"DELETE FROM mobile_pairings WHERE code_hash = ? AND expires_at > ? RETURNING user_id",
	)
		.bind(await pairingHash(code), now)
		.all<{ user_id: string }>();
	const userId = claimed.results?.[0]?.user_id;
	if (!userId) return c.json({ error: "This code is invalid or expired." }, 401);

	const user = await c.env.DB.prepare(
		"SELECT id, name, email, user_type, access_types FROM users WHERE id = ? LIMIT 1",
	)
		.bind(userId)
		.first<{ id: string; name: string; email: string; user_type: string; access_types: string }>();
	if (!user) return c.json({ error: "This code is invalid or expired." }, 401);

	const userType: UserType = user.user_type === "admin" ? "admin" : "member";
	const accessTypes: AccessType[] =
		userType === "admin" ? ["inbox", "api", "tester"] : parseAccessTypes(user.access_types);
	if (userType !== "admin" && !accessTypes.includes("inbox")) {
		return c.json({ error: "This account cannot use the inbox app." }, 403);
	}

	const deviceId = crypto.randomUUID();
	await c.env.DB.prepare(
		"INSERT INTO mobile_devices (id, user_id, name, platform, created_at, last_seen_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL)",
	)
		.bind(deviceId, user.id, name, platform, now, now)
		.run();

	const token = await createSessionToken(c.env.SESSION_SECRET, {
		userId: user.id,
		userType,
		accessTypes,
		name: user.name,
		email: user.email,
		deviceId,
	});

	await writeAudit(c.env.DB, {
		actorId: user.id,
		action: "mobile.linked",
		targetType: "mobile_device",
		targetId: deviceId,
		detail: `${platform} ${name} ip=${ip}`,
	});

	return c.json({
		token,
		expiresAt: mobileExpiry(),
		device: { id: deviceId, name, platform },
		user: {
			id: user.id,
			name: user.name,
			email: user.email,
			userType,
			accessTypes,
		},
	});
});

// POST /api/auth/mobile/refresh
// A fresh token for the same device. Revocation, sign-out-everywhere and inbox access are checked
// by getSession first, so a removed phone cannot renew itself.
app.post("/refresh", async (c) => {
	const session = await inboxSession(c);
	if (!isSession(session)) return session;
	if (!session.deviceId) return c.json({ error: "Only a linked phone can renew its session." }, 400);
	const token = await createSessionToken(c.env.SESSION_SECRET, session);
	return c.json({ token, expiresAt: mobileExpiry() });
});

// GET /api/auth/mobile/devices
app.get("/devices", async (c) => {
	const session = await inboxSession(c);
	if (!isSession(session)) return session;

	const requested = c.req.query("userId");
	const userId = requested && requested !== session.userId ? requested : session.userId;
	if (userId !== session.userId && session.userType !== "admin") {
		return c.json({ error: "Forbidden" }, 403);
	}

	const rows = await c.env.DB.prepare(
		`SELECT id, name, platform, created_at, last_seen_at FROM mobile_devices
		 WHERE user_id = ? AND revoked_at IS NULL
		 ORDER BY created_at DESC`,
	)
		.bind(userId)
		.all<DeviceRow>();

	return c.json({ devices: (rows.results ?? []).map(presentDevice) });
});

// DELETE /api/auth/mobile/devices/:id
app.delete("/devices/:id", async (c) => {
	const session = await inboxSession(c);
	if (!isSession(session)) return session;

	const id = c.req.param("id");
	if (session.deviceId && session.deviceId !== id) return c.json({ error: "Forbidden" }, 403);
	const row = await c.env.DB.prepare(
		"SELECT id, user_id FROM mobile_devices WHERE id = ? AND revoked_at IS NULL LIMIT 1",
	)
		.bind(id)
		.first<{ id: string; user_id: string }>();
	if (!row) return c.json({ error: "Phone not found" }, 404);
	if (row.user_id !== session.userId && session.userType !== "admin") {
		return c.json({ error: "Forbidden" }, 403);
	}

	const now = new Date().toISOString();
	await c.env.DB.prepare("UPDATE mobile_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL")
		.bind(now, id)
		.run();
	await writeAudit(c.env.DB, {
		actorId: session.userId,
		action: "mobile.revoked",
		targetType: "mobile_device",
		targetId: id,
		detail: `user=${row.user_id}`,
	});
	return c.json({ ok: true });
});

export default app;
