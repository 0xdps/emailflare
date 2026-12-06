// Phone linking. The inbox shows a short-lived QR; the app exchanges it for a
// session that belongs to one device row, so that phone can be revoked alone.

export const PAIRING_TTL_SECONDS = 120;

/** 32 random bytes, base64url, safe to put in a QR. */
export function pairingCode(): string {
	const bytes = crypto.getRandomValues(new Uint8Array(32));
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/g, "");
}

export async function pairingHash(code: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/** What the phone scans. `server` is this deployment; `code` is single-use. */
export function pairingQr(origin: string, code: string): string {
	const url = new URL("emailflare://pair");
	url.searchParams.set("server", origin);
	url.searchParams.set("code", code);
	return url.toString();
}

/** Ends every phone session for this account and drops unused pairing codes. */
export async function revokeUserDevices(db: D1Database, userId: string): Promise<void> {
	const now = new Date().toISOString();
	await db
		.prepare("UPDATE mobile_devices SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL")
		.bind(now, userId)
		.run();
	await db.prepare("DELETE FROM mobile_pairings WHERE user_id = ?").bind(userId).run();
}
