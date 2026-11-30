import assert from "node:assert/strict";
import test from "node:test";
import speed from "../extensions/speed.ts";

const CHECK = "Check available speeds";
const sol = { provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1", id: "gpt-6.2-sol" };
const astra = { ...sol, id: "gpt-6.2-astra" };
const entry = (model, ...ids) => ({ slug: model.id, visibility: "list", service_tiers: ids.map(id => ({ id })) });
const snapshot = { models: [entry(sol, "priority", "ultrafast"), entry(astra, "priority")] };

function setup() {
	const hooks = new Map();
	const choices = [];
	const f = {
		configured: true, oauth: true, idle: true, models: [sol, astra], menus: [], gets: 0,
		response: () => Response.json(snapshot),
	};
	let handler;
	const ctx = {
		model: sol, hasUI: true, sessionManager: { getSessionId: () => "fixture" }, isIdle: () => f.idle, hasPendingMessages: () => false,
		modelRegistry: {
			getRegisteredProviderIds: () => [], getAvailable: () => f.models,
			getProviderAuthStatus: () => ({ configured: f.configured, source: "stored" }),
			isUsingOAuth: () => f.oauth,
			getProviderAuth: async () => ({ source: "OAuth", auth: { apiKey: "fixture" } }),
		},
		ui: {
			setStatus: (_key, text) => { f.footer = text; },
			notify: (text) => { f.notice = text; },
			select: async (_title, menu) => { f.menus.push(menu); return choices.shift(); },
		},
	};
	speed({
		on: (event, callback) => hooks.set(event, callback),
		registerCommand: (_name, definition) => { handler = definition.handler; },
	}, async (url, init) => {
		f.gets++;
		assert.equal(url, "https://api.openai.com/v1/models");
		assert.equal(init.method, "GET");
		assert.equal(init.redirect, "error");
		return f.response();
	});
	function emit(name, event = {}) {
		return hooks.get(name)(event, ctx);
	}
	emit("session_start");
	return Object.assign(f, {
		emit,
		command: (args) => handler(args, ctx),
		async menu(...answers) {
			choices.push(...answers);
			await handler("", ctx);
			return f.menus.at(-1);
		},
		model(model) { ctx.model = model; emit("model_select"); },
		request(extra = {}) {
			const payload = Object.freeze({ model: ctx.model.id, stream: true, input: [], reasoning: { effort: "high" }, ...extra });
			return emit("before_provider_request", { payload }) ?? payload;
		},
	});
}

test("opening or cancelling the menu, status, and an unchecked Fast command do not query OAuth", async () => {
	const f = setup();
	assert.deepEqual(await f.menu(), ["Standard", CHECK]);
	await f.command("status");
	assert.equal(f.notice, "Speed: Standard | Available speeds not verified");
	await f.command("fast");
	assert.equal(f.gets, 0);
	assert.equal(f.request().service_tier, undefined);
});

test("the checked model determines available speeds and an existing tier is preserved", async () => {
	const f = setup();
	assert.deepEqual(await f.menu(CHECK, "Ultrafast"), ["Standard", "Fast", "Ultrafast", CHECK]);
	assert.equal(f.footer, "Speed: Ultrafast selected");
	assert.deepEqual(f.request(), { model: sol.id, stream: true, input: [], reasoning: { effort: "high" }, service_tier: "ultrafast" });
	assert.equal(f.request({ service_tier: "flex" }).service_tier, "flex");
	f.model(astra);
	assert.equal(f.footer, "Speed: Standard (Ultrafast inactive)");
	assert.equal(f.request().service_tier, undefined);
	await f.command("fast");
	assert.equal(f.request().service_tier, "priority");
	await f.command("standard");
	assert.equal(f.request().service_tier, undefined);
	assert.equal(f.request({ service_tier: "flex" }).service_tier, "flex");
});

test("a failed check and an authentication change both clear Fast", async () => {
	const f = setup();
	await f.menu(CHECK, "Fast");
	f.response = () => new Response(null, { status: 403 });
	await f.menu(CHECK);
	assert.equal(f.footer, "Speed: Standard");
	await f.command("fast");
	assert.equal(f.request().service_tier, undefined);
	f.response = () => Response.json(snapshot);
	await f.menu(CHECK, "Fast");
	f.oauth = false;
	assert.equal(f.request().service_tier, undefined);
	assert.equal(f.footer, "Speed: Standard");

	f.oauth = true;
	await f.menu(CHECK, "Fast");
	f.emit("session_shutdown", { reason: "reload" });
	f.oauth = false;
	f.emit("session_start", { reason: "reload" });
	assert.equal(f.footer, "Speed: Standard");
	assert.equal(f.request().service_tier, undefined);
});

test("a different request model or an ambiguous provider route keeps the original payload", async () => {
	const f = setup();
	await f.menu(CHECK, "Fast");
	assert.equal(f.request({ model: astra.id }).service_tier, undefined);
	f.models.push({ ...sol, provider: "custom" });
	assert.equal(f.request().service_tier, undefined);
});

test("a slow check cannot apply after Standard or a new session", async () => {
	const reload = f => {
		f.emit("session_shutdown", { reason: "reload" });
		f.emit("session_start", { reason: "reload" });
	};
	for (const reset of [f => f.command("standard"), reload]) {
		const f = setup();
		let finish;
		let started;
		const pending = new Promise(resolve => { finish = resolve; });
		const entered = new Promise(resolve => { started = resolve; });
		f.response = () => { started(); return pending; };
		const lookup = f.menu(CHECK);
		await entered;
		await reset(f);
		finish(Response.json(snapshot));
		await lookup;
		assert.deepEqual(await f.menu(), ["Standard", CHECK]);
		assert.equal(f.request().service_tier, undefined);
	}
});

test("a busy session rejects speed changes", async () => {
	const f = setup();
	await f.menu(CHECK, "Fast");
	f.idle = false;
	await f.command("standard");
	assert.match(f.notice, /finish, then choose again/);
	assert.equal(f.request().service_tier, "priority");
});
