import assert from "node:assert/strict";
import test from "node:test";
import type { Hono } from "hono";
import { hashPassword } from "../lib/core/index.ts";
import authRouter from "../worker/inbox/routes/auth.ts";
import mobileRouter from "../worker/inbox/routes/mobile.ts";
import { pairingHash } from "../worker/inbox/lib/mobile.ts";
import { createSessionToken } from "../worker/inbox/lib/session.ts";
import { totpCode } from "../worker/inbox/lib/totp.ts";
import type { HonoEnv } from "../worker/inbox/env.ts";
import { SECRET, appWith, fakeDB, fakeKV } from "./helpers.ts";

interface Device {
	id: string;
	userId: string;
	name: string;
	platform: string;
	createdAt: string;
	lastSeenAt: string;
	revokedAt: string | null;
}

function harness(user: Record<string, unknown>) {
	const pairings = new Map<string, { userId: string; expiresAt: string }>();
	const devices: Device[] = [];
	const db = fakeDB((sql, args) => {
		if (sql.includes("FROM audit_log")) return { first: { n: 0 } };
		if (sql.includes("FROM users")) return { first: user };
		if (sql.startsWith("DELETE FROM mobile_pairings WHERE user_id")) {
			for (const [hash, row] of pairings) if (row.userId === args[0]) pairings.delete(hash);
			return { changes: 1 };
		}
		if (sql.startsWith("INSERT INTO mobile_pairings")) {
			pairings.set(String(args[0]), { userId: String(args[1]), expiresAt: String(args[2]) });
			return { changes: 1 };
		}
		if (sql.includes("DELETE FROM mobile_pairings WHERE code_hash")) {
			const row = pairings.get(String(args[0]));
			if (!row || row.expiresAt <= String(args[1])) return { all: [] };
			pairings.delete(String(args[0]));
			return { all: [{ user_id: row.userId }] };
		}
		if (sql.startsWith("INSERT INTO mobile_devices")) {
			devices.push({
				id: String(args[0]),
				userId: String(args[1]),
				name: String(args[2]),
				platform: String(args[3]),
				createdAt: String(args[4]),
				lastSeenAt: String(args[5]),
				revokedAt: null,
			});
			return { changes: 1 };
		}
		if (sql.includes("revoked_at, last_seen_at FROM mobile_devices")) {
			const device = devices.find((d) => d.id === args[0] && d.userId === args[1]);
			return { first: device ? { revoked_at: device.revokedAt, last_seen_at: device.lastSeenAt } : null };
		}
		if (sql.includes("SELECT id, name, platform")) {
			const list = devices.filter((d) => d.userId === args[0] && !d.revokedAt);
			return {
				all: list.map((d) => ({
					id: d.id,
					name: d.name,
					platform: d.platform,
					created_at: d.createdAt,
					last_seen_at: d.lastSeenAt,
				})),
			};
		}
		if (sql.includes("SELECT id, user_id FROM mobile_devices")) {
			const device = devices.find((d) => d.id === args[0] && !d.revokedAt);
			return { first: device ? { id: device.id, user_id: device.userId } : null };
		}
		if (sql.startsWith("UPDATE mobile_devices SET revoked_at")) {
			const device = devices.find((d) => d.id === args[1] && !d.revokedAt);
			if (device) device.revokedAt = String(args[0]);
			return { changes: device ? 1 : 0 };
		}
		if (sql.startsWith("UPDATE mobile_devices SET last_seen_at")) {
			const device = devices.find((d) => d.id === args[1]);
			if (device) device.lastSeenAt = String(args[0]);
			return { changes: 1 };
		}
		if (sql.startsWith("INSERT INTO audit_log")) return { changes: 1 };
	});
	const kv = fakeKV();
	const app = appWith(mobileRouter as unknown as Hono<HonoEnv>, "/api/auth/mobile", {
		DB: db,
		RATE_LIMIT_KV: kv,
		SESSION_SECRET: SECRET,
		PUBLIC_URL: "https://inbox.example",
	});
	return { db, pairings, devices, app };
}

async function member(opts?: { access?: string; totp?: boolean }) {
	const secret = "JBSWY3DPEHPK3PXP";
	const user = {
		id: "u1",
		name: "Ada",
		email: "ada@example.com",
		password_hash: await hashPassword("right"),
		user_type: "member",
		access_types: opts?.access ?? '["inbox"]',
		totp_enabled: opts?.totp ? 1 : 0,
		totp_secret: opts?.totp ? secret : null,
	};
	const env = harness(user);
	const token = await createSessionToken(SECRET, {
		userId: "u1",
		userType: "member",
		accessTypes: JSON.parse(String(user.access_types)),
		name: "Ada",
		email: "ada@example.com",
	});
	const cookie = { Cookie: `ef_inbox_session=${token}` };
	return { ...env, token, cookie, secret };
}

function codeFrom(qr: string): string {
	const code = new URL(qr).searchParams.get("code");
	assert.ok(code);
	return code;
}

test("a password confirmation mints a one-time code the phone can claim", async () => {
	const { app, db, pairings, cookie } = await member();

	const missing = await app.request("/api/auth/mobile/pair", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ password: "right" }),
	});
	assert.equal(missing.status, 401);

	const wrong = await app.request("/api/auth/mobile/pair", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...cookie },
		body: JSON.stringify({ password: "nope" }),
	});
	assert.equal(wrong.status, 401);
	assert.equal(pairings.size, 0);

	const paired = await app.request("/api/auth/mobile/pair", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...cookie },
		body: JSON.stringify({ password: "right" }),
	});
	assert.equal(paired.status, 200);
	const body = (await paired.json()) as { qr: string; expiresAt: string };
	assert.match(body.qr, /^emailflare:\/\/pair\?/);
	assert.equal(new URL(body.qr).searchParams.get("server"), "https://inbox.example");
	const code = codeFrom(body.qr);
	const stored = db.calls.find((call) => call.sql.startsWith("INSERT INTO mobile_pairings"));
	assert.equal(stored?.args[0], await pairingHash(code));
	assert.notEqual(stored?.args[0], code);

	const claim = await app.request("/api/auth/mobile/claim", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code, name: "Pixel 8", platform: "android" }),
	});
	assert.equal(claim.status, 200);
	const session = (await claim.json()) as { token: string; device: { id: string; name: string } };
	assert.equal(session.device.name, "Pixel 8");
	assert.equal(pairings.size, 0);

	const again = await app.request("/api/auth/mobile/claim", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code, name: "Pixel 8", platform: "android" }),
	});
	assert.equal(again.status, 401);

	const list = await app.request("/api/auth/mobile/devices", {
		headers: { Authorization: `Bearer ${session.token}` },
	});
	assert.equal(list.status, 200);
	const listed = (await list.json()) as { devices: Array<{ id: string }> };
	assert.deepEqual(
		listed.devices.map((device) => device.id),
		[session.device.id],
	);

	const removed = await app.request(`/api/auth/mobile/devices/${session.device.id}`, {
		method: "DELETE",
		headers: { Authorization: `Bearer ${session.token}` },
	});
	assert.equal(removed.status, 200);

	const after = await app.request("/api/auth/mobile/devices", {
		headers: { Authorization: `Bearer ${session.token}` },
	});
	assert.equal(after.status, 401);
});

test("an account with two-factor enabled must confirm with a code", async () => {
	const { app, pairings, cookie, secret } = await member({ totp: true });
	const passwordOnly = await app.request("/api/auth/mobile/pair", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...cookie },
		body: JSON.stringify({ password: "right" }),
	});
	assert.equal(passwordOnly.status, 401);
	assert.equal(((await passwordOnly.json()) as { error: string }).error, "totp_required");
	assert.equal(pairings.size, 0);

	const code = await totpCode(secret);
	const paired = await app.request("/api/auth/mobile/pair", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...cookie, "X-EmailFlare-OTP": code },
		body: JSON.stringify({}),
	});
	assert.equal(paired.status, 200);
	assert.equal(pairings.size, 1);
});

test("a member without inbox access cannot link a phone", async () => {
	const { app, cookie, pairings } = await member({ access: "[]" });
	const res = await app.request("/api/auth/mobile/pair", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...cookie },
		body: JSON.stringify({ password: "right" }),
	});
	assert.equal(res.status, 403);
	assert.equal(pairings.size, 0);
});

test("an expired pairing code is refused", async () => {
	const { app, pairings, cookie } = await member();
	const paired = await app.request("/api/auth/mobile/pair", {
		method: "POST",
		headers: { "Content-Type": "application/json", ...cookie },
		body: JSON.stringify({ password: "right" }),
	});
	const { qr } = (await paired.json()) as { qr: string };
	for (const row of pairings.values()) row.expiresAt = "2000-01-01T00:00:00.000Z";
	const claim = await app.request("/api/auth/mobile/claim", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ code: codeFrom(qr), name: "Pixel 8", platform: "android" }),
	});
	assert.equal(claim.status, 401);
	assert.equal(pairings.size, 1);
});

test("signing out everywhere revokes phone sessions", async () => {
	const db = fakeDB((sql) => {
		if (sql.includes("FROM users")) {
			return {
				first: {
					id: "u1",
					name: "Ada",
					email: "ada@example.com",
					user_type: "member",
					access_types: '["inbox"]',
				},
			};
		}
	});
	const app = appWith(authRouter as unknown as Hono<HonoEnv>, "/api/auth", {
		DB: db,
		RATE_LIMIT_KV: fakeKV(),
		SESSION_SECRET: SECRET,
	});
	const token = await createSessionToken(SECRET, {
		userId: "u1",
		userType: "member",
		accessTypes: ["inbox"],
		name: "Ada",
		email: "ada@example.com",
	});
	const res = await app.request("/api/auth/logout-all", {
		method: "POST",
		headers: { Cookie: `ef_inbox_session=${token}` },
	});
	assert.equal(res.status, 200);
	assert.ok(db.calls.some((call) => call.sql.startsWith("UPDATE mobile_devices SET revoked_at")));
});
