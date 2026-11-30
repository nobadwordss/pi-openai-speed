import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

const OPENAI = "https://api.openai.com/v1";
const CHECK = "Check available speeds", UNKNOWN = "Available speeds not verified";
const LABEL = { standard: "Standard", fast: "Fast", ultrafast: "Ultrafast" } as const;
const TIER = { fast: "priority", ultrafast: "ultrafast" } as const;
type Mode = keyof typeof LABEL;
type Premium = keyof typeof TIER;
type Catalog = Map<string, readonly Premium[] | undefined>;
type AuthKind = "oauth" | "api-key";
type AuthSource = ReturnType<ExtensionContext["modelRegistry"]["getProviderAuthStatus"]>["source"];
interface AuthScope { kind: AuthKind; source: AuthSource }
interface SpeedCheck extends AuthScope { catalog: Catalog | undefined }
interface ReloadState {
	sessionId: string;
	selection: Mode;
	checked: SpeedCheck;
}

// Pi recreates the extension module on reload but keeps the live session manager.
const reloadKey = Symbol.for("nobadwords.pi-openai-fast.reload.v1");
const memory = globalThis as typeof globalThis & {
	[reloadKey]?: WeakMap<ExtensionContext["sessionManager"], ReloadState>;
};
const reloadStates = memory[reloadKey] ??= new WeakMap();
const premium: readonly Premium[] = ["fast", "ultrafast"];
// Public API compatibility, exclusively for a positively resolved native API key. Never an OAuth fallback.
const API_KEY: Catalog = new Map(["gpt-6.2-sol", "gpt-6.2-astra"].map(id => [id, premium]));
const USAGE = "Usage: /speed [standard|fast|ultrafast|status]";

function isMode(s: string): s is Mode { return Object.hasOwn(LABEL, s); }

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCatalog(data: unknown): Catalog | undefined {
	if (!isRecord(data) || !Array.isArray(data.models)) return;
	const result: Catalog = new Map();
	for (const entry of data.models) {
		if (!isRecord(entry) || typeof entry.slug !== "string") continue;
		const tiers: unknown = entry.service_tiers;
		// Missing/malformed/conflicting entries are unknown; an explicitly empty tier list is known.
		const valid = !result.has(entry.slug) && entry.visibility === "list" &&
			(entry.supported_in_api === undefined || entry.supported_in_api === true) && Array.isArray(tiers) &&
			tiers.every(t => isRecord(t) && typeof t.id === "string");
		result.set(entry.slug, valid ? premium.filter(m => tiers.some(t => t.id === TIER[m])) : undefined);
	}
	return result;
}

function directModel(ctx: ExtensionContext) {
	const m = ctx.model;
	if (m?.provider === "openai" && m.api === "openai-responses" && m.baseUrl === OPENAI &&
		!ctx.modelRegistry.getRegisteredProviderIds().includes("openai")) return m;
}

// The registry snapshot can invalidate a check, but does not prove the auth of a POST.
function authScope(ctx: ExtensionContext, model: NonNullable<ExtensionContext["model"]>): AuthScope | undefined {
	const { configured, source } = ctx.modelRegistry.getProviderAuthStatus("openai");
	if (configured && source !== "runtime") return { kind: ctx.modelRegistry.isUsingOAuth(model) ? "oauth" : "api-key", source };
}

function sameAuth(expected: AuthScope, current: AuthScope | undefined): boolean {
	return expected.kind === current?.kind && expected.source === current.source;
}

function accountOverride(headers?: Readonly<Record<string, unknown>>): boolean {
	return Object.keys(headers ?? {}).some(k => /^(authorization|cf-aig-authorization|openai-organization|openai-project)$/i.test(k));
}

function mixedScope(headers?: Readonly<Record<string, unknown>>): boolean {
	return accountOverride(headers) || Boolean(process.env.OPENAI_CUSTOM_HEADERS || process.env.OPENAI_ORG_ID || process.env.OPENAI_PROJECT_ID);
}

// Only the picker may authorize a models GET. A key-only check never issues one.
async function readSpeeds(ctx: ExtensionContext, scope: AuthScope, signal: AbortSignal, get: typeof fetch, allowGet: boolean): Promise<Catalog | undefined> {
	signal.throwIfAborted();
	const login = await ctx.modelRegistry.getProviderAuth("openai");
	signal.throwIfAborted();
	const current = directModel(ctx);
	if (!current || !sameAuth(scope, authScope(ctx, current)) || !login?.auth.apiKey || (login.auth.baseUrl && login.auth.baseUrl !== OPENAI)) return;
	if (scope.kind === "api-key") {
		if (["stored credential", "OPENAI_API_KEY", "configured API key"].includes(login.source ?? "")) return API_KEY;
		return;
	}
	if (!allowGet || login.source !== "OAuth" || mixedScope(current.headers) || accountOverride(login.auth.headers)) return;
	const response = await get(`${OPENAI}/models`, {
		method: "GET", redirect: "error", credentials: "omit", cache: "no-store", signal,
		headers: { Authorization: `Bearer ${login.auth.apiKey}`, Accept: "application/json" },
	});
	if (response.ok) return parseCatalog(await response.json());
}

// The optional transport is only for testing the explicit catalog lookup.
export default function speed(pi: ExtensionAPI, get: typeof fetch = fetch): void {
	// null requires a fresh check after an authentication change, even with an API key.
	let checked: SpeedCheck | null | undefined;
	let selection: Mode = "standard";
	let command = new AbortController();

	function cancelCommand() {
		command.abort();
		command = new AbortController();
		return command.signal;
	}

	function policy(ctx: ExtensionContext) {
		const model = directModel(ctx);
		if (!model) return {};
		// This Pi hook does not identify the request's route.
		if (ctx.modelRegistry.getAvailable().some(m => m.id === model.id &&
			(m.provider !== model.provider || m.api !== model.api || m.baseUrl !== model.baseUrl))) {
			return { note: "Model ID is available through another route" };
		}
		const scope = authScope(ctx, model);
		if (scope?.kind === "oauth" && mixedScope(model.headers)) {
			return { note: "Conflicting authentication or account headers" };
		}
		const modes = checked && sameAuth(checked, scope) ? checked.catalog?.get(model.id) : undefined;
		return { scope, modes, note: modes ? undefined : UNKNOWN };
	}

	function status(ctx: ExtensionContext, showAvailability = false) {
		const { modes, note } = policy(ctx);
		const active = selection !== "standard" && modes?.includes(selection);
		const label = active ? `${LABEL[selection]} selected`
			: selection === "standard" ? LABEL.standard : `Standard (${LABEL[selection]} inactive)`;
		return `Speed: ${label}${showAvailability && note ? ` | ${note}` : ""}`;
	}

	function showStatus(ctx: ExtensionContext) {
		if (ctx.hasUI) ctx.ui.setStatus("speed", status(ctx));
	}

	function clearChangedAuth(ctx: ExtensionContext) {
		const model = directModel(ctx);
		if (!checked || !model || sameAuth(checked, authScope(ctx, model))) return false;
		cancelCommand();
		checked = null;
		selection = "standard";
		showStatus(ctx);
		return true;
	}

	function canChange(ctx: ExtensionContext, signal: AbortSignal) {
		if (signal.aborted) return false;
		if (ctx.isIdle() && !ctx.hasPendingMessages()) return true;
		ctx.ui.notify("Wait for the current run and queued messages to finish, then choose again.", "warning");
		return false;
	}

	pi.registerCommand("speed", {
		description: "Check available speeds or set this session's request speed",
		async handler(args, ctx) {
			let action = args.trim().toLowerCase();
			if (action && action !== "status" && !isMode(action)) {
				return ctx.ui.notify(USAGE, "warning");
			}
			clearChangedAuth(ctx);
			if (action === "status") return ctx.ui.notify(status(ctx, true), "info");
			if (!action && !ctx.hasUI) return ctx.ui.notify(USAGE, "warning");

			const signal = cancelCommand();
			while (canChange(ctx, signal)) {
				if (!action) {
					const { scope, modes } = policy(ctx);
					const choices: string[] = [LABEL.standard, ...(modes ?? []).map(mode => LABEL[mode])];
					if (scope) choices.push(CHECK);
					const reply = await ctx.ui.select(status(ctx, true), choices, { signal });
					if (!reply || !choices.includes(reply) || !canChange(ctx, signal) || clearChangedAuth(ctx)) return;
					action = reply === CHECK ? "check" : reply.toLowerCase();
				}

				const { scope } = policy(ctx);
				const refresh = action === "check";
				const initialKeyCheck = checked === undefined && scope?.kind === "api-key" && action !== "standard";
				if (scope && (refresh || initialKeyCheck)) {
					checked = { ...scope, catalog: undefined };
					selection = "standard";
					showStatus(ctx);
					const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
					let catalog: Catalog | undefined;
					try {
						catalog = await readSpeeds(ctx, scope, deadline, get, refresh);
					} catch {
						// A failed check leaves Standard selected.
					}
					if (!canChange(ctx, signal) || clearChangedAuth(ctx)) return;
					checked.catalog = deadline.aborted ? undefined : catalog;
					if (refresh && checked.catalog) {
						action = "";
						continue;
					}
				}

				const { modes, note } = policy(ctx);
				if (!isMode(action) || (action !== "standard" && !modes?.includes(action))) {
					return ctx.ui.notify(note ?? "This speed was not advertised for the current model.", "warning");
				}
				if (selection === action) return;
				selection = action;
				showStatus(ctx);
				if (action !== "standard") ctx.ui.notify(`${LABEL[action]} can increase costs or plan usage.`, "warning");
				return;
			}
		},
	});

	function reset() {
		cancelCommand();
		selection = "standard";
		checked = undefined;
	}

	pi.on("session_shutdown", ({ reason }, { sessionManager }) => {
		if (reason === "reload" && checked?.catalog) {
			reloadStates.set(sessionManager, { sessionId: sessionManager.getSessionId(), selection, checked });
		} else {
			reloadStates.delete(sessionManager);
		}
		reset();
	});
	pi.on("session_start", ({ reason }, ctx) => {
		reset();
		const { sessionManager } = ctx;
		const saved = reloadStates.get(sessionManager);
		reloadStates.delete(sessionManager);
		if (reason === "reload" && saved?.sessionId === sessionManager.getSessionId()) {
			if (sameAuth(saved.checked, policy(ctx).scope)) {
				checked = saved.checked;
				selection = saved.selection;
			} else {
				checked = null;
			}
		}
		showStatus(ctx);
	});
	pi.on("model_select", (_event, ctx) => {
		cancelCommand();
		if (!clearChangedAuth(ctx)) showStatus(ctx);
	});
	pi.on("before_provider_request", ({ payload }, ctx) => {
		if (clearChangedAuth(ctx) || selection === "standard") return;
		if (!isRecord(payload) || payload.model !== ctx.model?.id || payload.stream !== true ||
			!Array.isArray(payload.input) || payload.service_tier !== undefined) return;
		if (policy(ctx).modes?.includes(selection)) return { ...payload, service_tier: TIER[selection] };
	});
}
