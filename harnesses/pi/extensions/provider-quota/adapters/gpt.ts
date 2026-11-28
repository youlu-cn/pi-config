import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createTimeoutSignal, loadAuthStorage } from "../auth-helper.ts";
import type { ProviderAdapter, ProviderQuotaReport, QuotaWindow } from "../types.ts";
import { buildQuotaWindow } from "./base.ts";

const RESET_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";

type ResetResult = "reset" | "nothing_to_reset" | "no_credit" | "already_redeemed" | "cancelled";

function decodeJwtPayload(token: string) {
	const parts = token.split(".");
	if (parts.length !== 3 || !parts[1]) return undefined;
	try {
		return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
	} catch {
		return undefined;
	}
}

function parseAvailableResets(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
		? value
		: undefined;
}

function parseExtraCreditBalance(credits: any): number | "Unlimited" | undefined {
	if (credits?.unlimited === true) return "Unlimited";
	const raw = credits?.balance;
	const balance = typeof raw === "string" && /^\d+(?:\.\d+)?$/.test(raw.trim())
		? Number(raw)
		: raw;
	return typeof balance === "number" && Number.isFinite(balance) && balance >= 0 ? balance : undefined;
}

async function fetchAvailableResets(
	headers: Record<string, string>,
	parentSignal: AbortSignal,
): Promise<number | undefined> {
	const { signal, cleanup } = createTimeoutSignal(1500, parentSignal);
	try {
		const res = await fetch(RESET_CREDITS_URL, {
			headers,
			signal,
		});
		if (!res.ok) return undefined;
		return parseAvailableResets((await res.json())?.available_count);
	} catch {
		// A failed reset balance lookup must not hide the subscription windows.
		return undefined;
	} finally {
		cleanup();
	}
}

export class GptAdapter implements ProviderAdapter {
	readonly id = "gpt";
	readonly displayName = "OpenAI / GPT";
	readonly supportedProviders = ["openai", "openai-codex"];
	readonly modelMatching = "all" as const;

	isConfigured(ctx: ExtensionContext): boolean {
		const auth = loadAuthStorage();
		if (auth["openai-codex"] || auth.openai) return true;
		return (
			ctx.model?.provider === "openai" || ctx.model?.provider === "openai-codex"
		);
	}

	private async resolveCredentials(ctx: ExtensionContext) {
		let token: string | undefined;
		let accountId: string | undefined;

		// 1. Try resolving credentials from Pi runtime
		if (ctx?.modelRegistry?.getProviderAuth) {
			try {
				const res = await ctx.modelRegistry.getProviderAuth("openai-codex");
				if (res?.auth?.apiKey) token = res.auth.apiKey;
				accountId = res?.auth?.headers?.["ChatGPT-Account-ID"] ?? res?.auth?.headers?.["chatgpt-account-id"];
				if (!token && res?.auth?.headers?.Authorization) {
					token = res.auth.headers.Authorization.replace(/^Bearer\s+/i, "");
				}
			} catch {}
		}

		// 2. Fall back to persisted auth.json
		if (!token) {
			const auth = loadAuthStorage();
			const entry = auth["openai-codex"] || auth.openai || {};
			token = entry.access_token || entry.token || entry.access;
		}

		if (!token || typeof token !== "string" || !token.startsWith("eyJ")) {
			throw new Error(
				"OpenAI Codex subscription not configured. Run /login openai-codex to enable quota tracking.",
			);
		}

		const payload = decodeJwtPayload(token);
		const email = payload?.["https://api.openai.com/profile"]?.email || payload?.email;
		accountId ||= payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
		const headers: Record<string, string> = {
			Authorization: `Bearer ${token}`,
			"User-Agent": "pi-provider-quota/1.0.0",
		};
		if (accountId) headers["ChatGPT-Account-ID"] = accountId;
		return { headers, email: typeof email === "string" ? email : undefined, accountId };
	}

	async redeemUsageLimitReset(
		ctx: ExtensionContext,
		confirm: (account: string) => Promise<boolean>,
	): Promise<ResetResult> {
		const { headers, email, accountId } = await this.resolveCredentials(ctx);
		if (!await confirm(email || accountId || "the signed-in Codex account")) return "cancelled";

		// Never retry a redeem: a lost response does not mean the reset was not applied.
		const res = await fetch(`${RESET_CREDITS_URL}/consume`, {
			method: "POST",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({ redeem_request_id: randomUUID() }),
			redirect: "error",
			signal: AbortSignal.timeout(8000),
		});
		if (!res.ok) throw new Error(`Reset endpoint returned HTTP ${res.status}.`);
		const { code } = await res.json();
		if (code === "reset" || code === "nothing_to_reset" || code === "no_credit" || code === "already_redeemed") {
			return code;
		}
		throw new Error("Unrecognized reset response.");
	}

	async fetchQuota(ctx: ExtensionContext, signal: AbortSignal): Promise<ProviderQuotaReport> {
		const { headers, email } = await this.resolveCredentials(ctx);
		const now = Date.now();
		const res = await fetch("https://chatgpt.com/backend-api/wham/usage", { headers, signal });

		if (!res.ok) {
			throw new Error(`ChatGPT usage endpoint returned status ${res.status}`);
		}

		const data = (await res.json()) as any;
		const rateLimit = data?.rate_limit || {};
		const windows: QuotaWindow[] = [];

		// Primary window (typically 5-hour rolling window)
		if (rateLimit.primary_window) {
			const pw = rateLimit.primary_window;
			const usedPercent = typeof pw.used_percent === "number" ? pw.used_percent : 0;
			const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
			const resetsAt = typeof pw.reset_at === "number" ? pw.reset_at * 1000 : undefined;
			const windowMinutes =
				typeof pw.limit_window_seconds === "number"
					? Math.round(pw.limit_window_seconds / 60)
					: 300;

			windows.push(
				buildQuotaWindow({
					kind: "rolling",
					groupId: "openai-codex",
					groupLabel: "ChatGPT Subscription",
					label: "GPT 5h",
					modelKeys: ["gpt", "openai", "codex"],
					remainingPercent,
					windowMinutes,
					resetsAt,
				}),
			);
		}

		// Secondary window (typically weekly quota)
		if (rateLimit.secondary_window) {
			const sw = rateLimit.secondary_window;
			const usedPercent = typeof sw.used_percent === "number" ? sw.used_percent : 0;
			const remainingPercent = Math.max(0, Math.min(100, Math.round(100 - usedPercent)));
			const resetsAt = typeof sw.reset_at === "number" ? sw.reset_at * 1000 : undefined;
			const windowMinutes =
				typeof sw.limit_window_seconds === "number"
					? Math.round(sw.limit_window_seconds / 60)
					: 10080;

			windows.push(
				buildQuotaWindow({
					kind: "weekly",
					groupId: "openai-codex",
					groupLabel: "ChatGPT Subscription",
					label: "1w",
					modelKeys: ["gpt", "openai", "codex"],
					remainingPercent,
					windowMinutes,
					resetsAt,
				}),
			);
		}

		if (windows.length === 0) {
			throw new Error("No rate limit windows returned by ChatGPT usage endpoint.");
		}

		const planName = data?.plan_type
			? String(data.plan_type).toLowerCase().replaceAll("_", " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase())
			: "Plus/Pro";
		const usageLimitResetsAvailable =
			parseAvailableResets(data?.rate_limit_reset_credits?.available_count) ??
			await fetchAvailableResets(headers, signal);

		return {
			providerId: "openai-codex",
			displayName: "OpenAI / GPT",
			accountEmail: email,
			planName,
			usageLimitResetsAvailable,
			extraCreditBalance: parseExtraCreditBalance(data?.credits),
			capturedAt: now,
			primaryWindow: windows[0]!,
			windows,
		};
	}
}
