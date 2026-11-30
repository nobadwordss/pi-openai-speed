import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import speed from "../extensions/speed.ts";

const packageDir = process.env.PI_AGENT_PACKAGE_DIR;
const native = (name, run) => test(name, { skip: !packageDir, timeout: 15_000 }, run);
const modelId = "gpt-6.2-sol";
const CHECK = "Check available speeds";

async function nativeSession(t, oauth) {
	assert.ok(process.env.PI_OFFLINE === "1" && !Object.keys(process.env).some(key => key.startsWith("OPENAI_")),
		"Run with an empty environment and network isolation as described in README.md");
	const cwd = await mkdtemp(join(tmpdir(), "pi-speed-test-"));
	const load = path => import(pathToFileURL(join(packageDir, path)));
	const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } = await load("dist/index.js");
	const { InMemoryCredentialStore } = await load("../pi-ai/dist/index.js");
	const credentials = new InMemoryCredentialStore();
	const key = "fixture-no-network";
	await credentials.modify("openai", async () => oauth
		? { type: "oauth", access: key, refresh: "fixture-refresh", expires: Date.now() + 3_600_000 }
		: { type: "api_key", key });

	const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", retry: { enabled: false, provider: { maxRetries: 0 } } });
	const modelRuntime = await ModelRuntime.create({ credentials, modelsPath: null, allowModelNetwork: false });
	const replies = [];
	const f = { gets: 0 };
	const resourceLoader = new DefaultResourceLoader({
		cwd, agentDir: cwd, settingsManager, noExtensions: true, noContextFiles: true, noSkills: true,
		extensionFactories: [pi => speed(pi, async () => {
			f.gets++;
			return Response.json({ models: [{
				slug: modelId, visibility: "list", service_tiers: [{ id: "priority" }, { id: "ultrafast" }],
			}] });
		})],
	});
	await resourceLoader.reload();
	const { session, extensionsResult } = await createAgentSession({
		cwd, agentDir: cwd, settingsManager, resourceLoader, modelRuntime, model: modelRuntime.getModel("openai", modelId),
		thinkingLevel: "high", sessionManager: SessionManager.inMemory(cwd), noTools: true,
	});
	t.after(async () => {
		session.dispose();
		await rm(cwd, { recursive: true, force: true });
	});
	assert.deepEqual(extensionsResult.errors, []);
	await session.bindExtensions({
		mode: "tui",
		onError: e => { throw e; },
		uiContext: {
			setStatus: (_key, text) => { f.footer = text; },
			notify: () => {},
			select: async () => replies.shift(),
		},
	});

	const originalStream = session.agent.streamFunction;
	session.agent.streamFunction = (model, context, options) => originalStream(model, context, {
		...options,
		async onPayload(payload, model) {
			const body = f.existingTier === undefined ? payload : { ...payload, service_tier: f.existingTier };
			return (await options?.onPayload?.(body, model)) ?? body;
		},
		async fetch(input, init) {
			const request = new Request(input, init);
			assert.equal(request.url, "https://api.openai.com/v1/responses");
			f.sent = await request.json();
			const completed = { type: "response.completed", response: { model: modelId, status: "completed", output: [] } };
			return new Response(`event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`,
				{ headers: { "content-type": "text/event-stream" } });
		},
	});
	return Object.assign(f, {
		session,
		async choose(tier) { replies.push(CHECK, tier); await session.prompt("/speed"); },
		async sentTier() {
			f.sent = undefined;
			await session.prompt("fixture");
			assert.equal(session.state.messages.at(-1).stopReason, "stop");
			assert.equal(f.sent.model, modelId);
			assert.equal(f.sent.reasoning.effort, "high");
			return f.sent.service_tier;
		},
	});
}

native("OAuth applies the checked tier on the wire, preserves Flex, and returns to Standard after reload", async t => {
	const f = await nativeSession(t, true);
	assert.equal(await f.sentTier(), undefined);
	await f.choose("Fast");
	assert.equal(await f.sentTier(), "priority");
	f.existingTier = "flex";
	assert.equal(await f.sentTier(), "flex");
	f.existingTier = undefined;
	await f.session.reload();
	assert.equal(f.footer, "Speed: Standard");
	assert.equal(await f.sentTier(), undefined);
	assert.equal(f.gets, 1);
});

native("API-key commands can select Ultrafast without a catalog request", async t => {
	const f = await nativeSession(t, false);
	await f.session.prompt("/speed ultrafast");
	assert.equal(await f.sentTier(), "ultrafast");
	assert.equal(f.gets, 0);
});
