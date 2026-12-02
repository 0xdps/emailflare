import React, { useState } from "react";
import { ShieldCheck, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { usePermissions } from "@/lib/UserContext";

const DISMISS_KEY = "emailflare:admin-banner-dismissed";

function isDismissed(userId: string): boolean {
	try {
		return localStorage.getItem(`${DISMISS_KEY}:${userId}`) === "1";
	} catch {
		return false;
	}
}

/**
 * Shown at the top of inbox pages when the logged-in user is an admin.
 * Makes cross-inbox access visible — no silent owner access.
 *
 * Admins can dismiss it; the choice is remembered per user in this browser. The admin flag is
 * only known after the user loads on the client, so reading storage during render can't cause a
 * hydration mismatch.
 */
export default function OwnerAccessBanner() {
	const { isAdmin, user } = usePermissions();
	const [dismissed, setDismissed] = useState(false);

	if (!isAdmin || !user || dismissed || isDismissed(user.id)) return null;

	function dismiss() {
		setDismissed(true);
		try {
			localStorage.setItem(`${DISMISS_KEY}:${user!.id}`, "1");
		} catch {
			// Storage blocked: the banner stays hidden until the next page load.
		}
	}

	return (
		<div className="flex shrink-0 items-center gap-2 border-b bg-warning-muted py-1.5 pr-2 pl-4 text-xs text-warning-muted-foreground">
			<ShieldCheck className="size-3.5 shrink-0" />
			<span className="flex-1">
				<span className="font-semibold">Viewing as administrator</span>
				{" · "}You have access to every mailbox.
			</span>
			<Button
				variant="ghost"
				size="icon-xs"
				aria-label="Dismiss"
				onClick={dismiss}
				className="shrink-0 text-warning-muted-foreground hover:bg-warning/20 hover:text-warning-muted-foreground"
			>
				<X />
			</Button>
		</div>
	);
}
