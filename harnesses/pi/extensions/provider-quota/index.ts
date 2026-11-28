/**
 * provider-quota — Modular multi-provider quota and rate-limit monitor.
 *
 * Architecture:
 * - Microkernel scheduler with dynamic Adapter Registry
 * - Per-provider adapters for normalized quota calculation
 * - Fail-safe queries with background throttling & TTL caching
 * - Emits standard "subscription-usage/status/v1" events for session-ui statusline
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { GptAdapter } from "./adapters/gpt.ts";
import { formatQuotaReport } from "./format.ts";
import { AdapterRegistry } from "./registry.ts";
import { QuotaScheduler } from "./scheduler.ts";

export default function providerQuota(pi: ExtensionAPI): void {
	const registry = new AdapterRegistry();
	const scheduler = new QuotaScheduler(pi, registry);

	// Register /quota command
	pi.registerCommand("quota", {
		description: "Display subscription quotas and reset countdowns for configured AI providers",
		async handler(_args, ctx) {
			const active = ctx.model?.provider;
			const report = await scheduler.refreshActiveProvider(ctx);

			if (!report) {
				const supported = registry
					.getAllConfigured(ctx)
					.map((a) => a.displayName)
					.join(", ");
				ctx.ui.notify(
					`No quota information available for provider: ${active || "none"}. Configured: ${supported || "none"}`,
					"info",
				);
				return;
			}

			const formatted = formatQuotaReport(report, ctx.model?.id);
			ctx.ui.notify(formatted, "info");
		},
	});

	let resetInProgress = false;
	pi.registerCommand("quota-reset", {
		description: "Redeem one banked Codex usage reset after confirmation",
		async handler(_args, ctx) {
			const adapter = registry.get("gpt");
			if (!ctx.hasUI || ctx.model?.provider !== "openai-codex" || !(adapter instanceof GptAdapter)) {
				ctx.ui.notify("Switch to an OpenAI Codex model in an interactive session to redeem a reset.", "warning");
				return;
			}
			if (resetInProgress) {
				ctx.ui.notify("A Codex reset request is already in progress.", "warning");
				return;
			}

			resetInProgress = true;
			try {
				const result = await adapter.redeemUsageLimitReset(ctx, (account) =>
					ctx.ui.confirm(
						"Redeem a Codex usage reset?",
						`Use one banked reset for ${account}? A redeemed reset cannot be restored.`,
					),
				);
				if (result === "cancelled") return;

				const messages = {
					reset: "Codex usage reset applied.",
					nothing_to_reset: "No Codex usage limit qualifies for a reset right now.",
					no_credit: "No banked Codex resets are available.",
					already_redeemed: "Codex reports that this reset request was already redeemed.",
				};
				ctx.ui.notify(messages[result], "info");
				scheduler.invalidate(adapter.id);
				await scheduler.refreshActiveProvider(ctx);
			} catch (error) {
				scheduler.invalidate(adapter.id);
				const detail = error instanceof Error ? error.message : "Unknown error.";
				ctx.ui.notify(`Could not confirm the Codex reset: ${detail} Check /quota before trying again.`, "warning");
			} finally {
				resetInProgress = false;
			}
		},
	});

	// Lifecycle listeners
	pi.on("session_start", (_event, ctx) => {
		if (ctx.hasUI && ctx.mode === "tui") {
			scheduler.start(ctx);
		}
	});

	pi.on("model_select", (_event, ctx) => {
		scheduler.refreshActiveProvider(ctx);
	});

	pi.on("agent_settled", (_event, ctx) => {
		scheduler.refreshActiveProvider(ctx);
	});

	pi.on("turn_end", (_event, ctx) => {
		scheduler.refreshActiveProvider(ctx);
	});

	pi.on("session_shutdown", () => {
		scheduler.stop();
	});
}
