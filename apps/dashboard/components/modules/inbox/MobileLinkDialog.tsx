"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import axios from "axios";
import { Smartphone, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { getMobileDevices, getTotpStatus, pairMobile, revokeMobileDevice, type MobileDevice } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Spinner } from "@/components/ui/spinner";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { FormError, PasswordField, TextField } from "@/components/app/auth/fields";
import { OtpInput } from "@/components/app/auth/OtpInput";

function errorMessage(err: unknown, fallback: string): string {
	if (axios.isAxiosError(err)) {
		const message = err.response?.data?.error;
		if (typeof message === "string" && message !== "totp_required") return message;
		if (message === "totp_required") return "That code did not match.";
	}
	return fallback;
}

function platformLabel(platform: MobileDevice["platform"]): string {
	return platform === "ios" ? "iPhone" : "Android";
}

function seenLabel(iso: string): string {
	const then = Date.parse(iso);
	if (!Number.isFinite(then)) return "Last seen unknown";
	const minutes = Math.max(0, Math.round((Date.now() - then) / 60000));
	if (minutes < 1) return "Last seen just now";
	if (minutes < 60) return `Last seen ${minutes}m ago`;
	const hours = Math.round(minutes / 60);
	if (hours < 24) return `Last seen ${hours}h ago`;
	return `Last seen ${Math.round(hours / 24)}d ago`;
}

function DeviceRows({
	devices,
	pendingId,
	onRemove,
}: {
	devices: MobileDevice[];
	pendingId: string | null;
	onRemove: (id: string) => void;
}) {
	if (devices.length === 0) {
		return <p className="text-sm text-muted-foreground">No phones linked yet.</p>;
	}
	return (
		<ul className="flex flex-col gap-2">
			{devices.map((device) => (
				<li key={device.id} className="flex items-center gap-3 rounded-lg border px-3 py-2">
					<Smartphone className="size-4 shrink-0 text-muted-foreground" />
					<div className="min-w-0 flex-1">
						<p className="truncate text-sm font-medium">{device.name}</p>
						<p className="text-xs text-muted-foreground">
							{platformLabel(device.platform)} · {seenLabel(device.lastSeenAt)}
						</p>
					</div>
					<Button
						variant="ghost"
						size="icon-sm"
						aria-label={`Remove ${device.name}`}
						className="text-muted-foreground hover:text-destructive"
						disabled={pendingId === device.id}
						onClick={() => onRemove(device.id)}
					>
						{pendingId === device.id ? <Spinner /> : <Trash2 />}
					</Button>
				</li>
			))}
		</ul>
	);
}

function useDevices(userId: string | undefined, open: boolean) {
	const [devices, setDevices] = useState<MobileDevice[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const known = useRef<Set<string>>(new Set());
	const seeded = useRef(false);

	const load = useCallback(
		async (announce: boolean) => {
			try {
				const next = await getMobileDevices(userId);
				if (announce && seeded.current) {
					for (const device of next) {
						if (!known.current.has(device.id)) toast.success(`${device.name} is signed in`);
					}
				}
				known.current = new Set(next.map((device) => device.id));
				seeded.current = true;
				setDevices(next);
				setError("");
			} catch (err) {
				setError(errorMessage(err, "Could not load phones."));
			}
		},
		[userId],
	);

	useEffect(() => {
		if (!open) {
			seeded.current = false;
			known.current = new Set();
			return;
		}
		setLoading(true);
		load(false).finally(() => setLoading(false));
	}, [open, load]);

	return { devices, loading, error, load, setDevices };
}

export function MobileLinkDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
	const { devices, loading, error: listError, load, setDevices } = useDevices(undefined, open);
	const [totpEnabled, setTotpEnabled] = useState<boolean | null>(null);
	const [password, setPassword] = useState("");
	const [code, setCode] = useState("");
	const [useBackup, setUseBackup] = useState(false);
	const [error, setError] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [qr, setQr] = useState<string | null>(null);
	const [qrImage, setQrImage] = useState<string | null>(null);
	const [expiresAt, setExpiresAt] = useState<string | null>(null);
	const [remaining, setRemaining] = useState(0);
	const [pendingId, setPendingId] = useState<string | null>(null);
	const confirming = useRef(false);

	useEffect(() => {
		if (!open) {
			setPassword("");
			setCode("");
			setUseBackup(false);
			setError("");
			setQr(null);
			setQrImage(null);
			setExpiresAt(null);
			setTotpEnabled(null);
			return;
		}
		getTotpStatus()
			.then((status) => setTotpEnabled(status.enabled))
			.catch(() => setError("Could not check two-factor status. Close this and try again."));
	}, [open]);

	useEffect(() => {
		if (!qr) {
			setQrImage(null);
			return;
		}
		let cancelled = false;
		QRCode.toDataURL(qr, {
			margin: 1,
			width: 220,
			color: { dark: "#09090b", light: "#ffffff" },
			errorCorrectionLevel: "M",
		})
			.then((url) => {
				if (!cancelled) setQrImage(url);
			})
			.catch(() => {
				if (!cancelled) setError("Could not draw the QR code.");
			});
		return () => {
			cancelled = true;
		};
	}, [qr]);

	useEffect(() => {
		if (!expiresAt) return;
		const tick = () => {
			const left = Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000));
			setRemaining(left);
			if (left === 0) {
				setQr(null);
				setExpiresAt(null);
				setError("That code expired. Confirm again to show a new one.");
			}
		};
		tick();
		const timer = setInterval(tick, 1000);
		return () => clearInterval(timer);
	}, [expiresAt]);

	useEffect(() => {
		if (!open || !qr) return;
		const timer = setInterval(() => load(true), 3000);
		return () => clearInterval(timer);
	}, [open, qr, load]);

	async function confirm(otp?: string) {
		if (confirming.current) return;
		confirming.current = true;
		setError("");
		setSubmitting(true);
		try {
			const result = await pairMobile(
				totpEnabled ? undefined : password,
				otp ?? (totpEnabled ? code : undefined),
			);
			setQr(result.qr);
			setExpiresAt(result.expiresAt);
			setPassword("");
			setCode("");
		} catch (err) {
			setError(errorMessage(err, "Could not start phone linking."));
			setCode("");
		} finally {
			confirming.current = false;
			setSubmitting(false);
		}
	}

	async function remove(id: string) {
		setPendingId(id);
		try {
			await revokeMobileDevice(id);
			setDevices((prev) => prev.filter((device) => device.id !== id));
			toast.success("Phone removed");
		} catch (err) {
			toast.error(errorMessage(err, "Could not remove that phone."));
		} finally {
			setPendingId(null);
		}
	}

	const minutes = String(Math.floor(remaining / 60));
	const seconds = String(remaining % 60).padStart(2, "0");

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-md">
				<DialogHeader>
					<DialogTitle>Add phone</DialogTitle>
					<DialogDescription>
						{qr
							? "Scan this with the EmailFlare app. The code works once."
							: totpEnabled
								? useBackup
									? "Enter a backup code before a phone can sign in."
									: "Enter the code from your authenticator before a phone can sign in."
								: "Enter your password before a phone can sign in."}
					</DialogDescription>
				</DialogHeader>

				{qr ? (
					<div className="flex flex-col items-center gap-3 py-2">
						{qrImage ? (
							<div className="rounded-xl border border-border bg-white p-3">
								<img
									src={qrImage}
									alt="Phone sign-in QR code"
									width={192}
									height={192}
									className="size-48"
								/>
							</div>
						) : (
							<div className="flex size-48 items-center justify-center">
								<Spinner />
							</div>
						)}
						<p className="text-sm text-muted-foreground tabular-nums">
							Expires in {minutes}:{seconds}
						</p>
					</div>
				) : (
					<form
						className="flex flex-col gap-3"
						onSubmit={(event) => {
							event.preventDefault();
							void confirm();
						}}
					>
						{totpEnabled === null ? (
							<div className="flex justify-center py-6">
								<Spinner />
							</div>
						) : totpEnabled ? (
							useBackup ? (
								<TextField
									id="mobile-link-backup"
									label="Backup code"
									value={code}
									onChange={(event) => setCode(event.target.value)}
									autoComplete="off"
									autoFocus
									disabled={submitting}
									className="font-mono uppercase tracking-widest"
								/>
							) : (
								<OtpInput
									value={code}
									onChange={setCode}
									onComplete={(value) => void confirm(value)}
									disabled={submitting}
									invalid={!!error}
									autoFocus
								/>
							)
						) : (
							<PasswordField
								id="mobile-link-password"
								label="Password"
								autoComplete="current-password"
								value={password}
								onChange={(event) => setPassword(event.target.value)}
								autoFocus
								required
							/>
						)}
						<FormError>{error}</FormError>
						{totpEnabled !== null && (
							<Button
								type="submit"
								disabled={
									submitting ||
									(totpEnabled ? (useBackup ? !code.trim() : code.length < 6) : !password)
								}
							>
								{submitting && <Spinner data-icon="inline-start" />}
								{submitting ? "Checking…" : "Show QR code"}
							</Button>
						)}
						{totpEnabled && (
							<Button
								type="button"
								variant="link"
								size="sm"
								className="self-start px-0 text-muted-foreground"
								onClick={() => {
									setUseBackup((value) => !value);
									setCode("");
									setError("");
								}}
							>
								{useBackup ? "Use authenticator code" : "Use a backup code"}
							</Button>
						)}
					</form>
				)}

				{!qr && listError && (
					<Alert variant="destructive">
						<AlertDescription>{listError}</AlertDescription>
					</Alert>
				)}

				<div className="flex flex-col gap-2">
					<p className="text-xs font-medium text-muted-foreground">Linked phones</p>
					{loading ? (
						<div className="flex justify-center py-4">
							<Spinner />
						</div>
					) : (
						<DeviceRows devices={devices} pendingId={pendingId} onRemove={(id) => void remove(id)} />
					)}
				</div>
			</DialogContent>
		</Dialog>
	);
}

export function AccountPhonesDialog({
	user,
	open,
	onOpenChange,
	onChanged,
}: {
	user: { id: string; name: string } | null;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onChanged?: () => void;
}) {
	const { devices, loading, error, setDevices } = useDevices(user?.id, open && !!user);
	const [pendingId, setPendingId] = useState<string | null>(null);

	async function remove(id: string) {
		setPendingId(id);
		try {
			await revokeMobileDevice(id);
			setDevices((prev) => prev.filter((device) => device.id !== id));
			toast.success("Phone removed");
			onChanged?.();
		} catch (err) {
			toast.error(errorMessage(err, "Could not remove that phone."));
		} finally {
			setPendingId(null);
		}
	}

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-md">
				<DialogHeader>
					<DialogTitle>{user ? `${user.name}'s phones` : "Phones"}</DialogTitle>
					<DialogDescription>
						Removing a phone signs that device out. The browser stays signed in.
					</DialogDescription>
				</DialogHeader>
				{error && (
					<Alert variant="destructive">
						<AlertDescription>{error}</AlertDescription>
					</Alert>
				)}
				{loading ? (
					<div className="flex justify-center py-6">
						<Spinner />
					</div>
				) : (
					<DeviceRows devices={devices} pendingId={pendingId} onRemove={(id) => void remove(id)} />
				)}
				<DialogFooter showCloseButton />
			</DialogContent>
		</Dialog>
	);
}
