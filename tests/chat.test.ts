import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";

const root = await mkdtemp(join(tmpdir(), "scan-chat-test-"));
Object.assign(process.env, {
  SCAN_ROOT: root, SCAN_DATA_DIR: join(root, "data"), DATABASE_URL: join(root, "test.db"), SCAN_GPU_MODE: "",
  LLAMASWAP_URL: "http://127.0.0.1:1/v1", FAKE_KEY: "k",
});
const store = await import("../src/lib/server/modelRegistryStore");
const models = await import("../src/lib/server/chatModels");
const chat = await import("../src/lib/server/chatService");
const { sqlite } = await import("../src/lib/server/db");

const requests: any[] = [];
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    requests.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (o: unknown) => res.write(`data: ${JSON.stringify(o)}\n\n`);
    send({ choices: [{ delta: { reasoning_content: "hmm " } }] });
    send({ choices: [{ delta: { content: "Hello " } }] });
    send({ choices: [{ delta: { content: "there" } }] });
    send({ choices: [], usage: { prompt_tokens: 199999, completion_tokens: 2 } });
    res.end("data: [DONE]\n\n");
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
after(async () => { server.close(); await rm(root, { recursive: true, force: true }); });

const passed = (capability: string) => ({ capability, operation: capability, ok: true, outcome: "passed", fingerprint: "f", at: Date.now() }) as any;
function chatRow(row: ReturnType<typeof store.createLocalHttpRow>, vision = false) {
  return store.saveCapabilityResults(row.id, [passed("conversation"), ...(vision ? [passed("imageUnderstanding")] : [])]);
}

const local = chatRow(store.createLocalHttpRow({ name: "Local Chat", slug: "local-chat", baseUrl: base }), true);
const lan = chatRow(store.createLocalHttpRow({ name: "Text only", slug: "text-only", baseUrl: base }));
const paidRow = chatRow(store.createRemoteHttpRow({ name: "Paid API", slug: "paid", baseUrl: "https://api.example.com/v1", apiKeyEnv: "FAKE_KEY" }) as any, true);
store.createLocalHttpRow({ name: "Untested", slug: "untested", baseUrl: base });

const admin = { id: "a", role: "admin" } as any;
const scanlator = { id: "s", role: "scanlator" } as any;
const translator = { id: "t", role: "translator" } as any;

test("only scanlators and admins can chat", () => {
  assert.equal(models.canUseChat(admin), true);
  assert.equal(models.canUseChat(scanlator), true);
  assert.equal(models.canUseChat(translator), false);
  assert.equal(models.canUseChat(null), false);
  assert.deepEqual(models.chatModelsFor(translator), []);
});

test("only models with a passing conversation check are listed", () => {
  const ids = models.chatModelsFor(admin).map((m) => m.id);
  assert.ok(ids.includes(local.id) && ids.includes(lan.id) && ids.includes(paidRow.id));
  assert.ok(!ids.some((id) => id.includes("untested")));
});

test("paid models are admin-only, local ones are free, and vision follows the image check", () => {
  const forAdmin = models.chatModelsFor(admin), forScanlator = models.chatModelsFor(scanlator);
  assert.ok(forAdmin.find((m) => m.id === paidRow.id)?.paid);
  assert.ok(!forScanlator.some((m) => m.id === paidRow.id), "a scanlator is not offered a paid model");
  assert.ok(forScanlator.some((m) => m.id === local.id));
  assert.equal(forAdmin.find((m) => m.id === local.id)?.vision, true);
  assert.equal(forAdmin.find((m) => m.id === lan.id)?.vision, false);
  assert.throws(() => models.chatRowFor(scanlator, paidRow.id), /Only an admin/);
  assert.equal(models.chatRowFor(admin, paidRow.id).id, paidRow.id);
  assert.throws(() => models.chatRowFor(translator, local.id), /Forbidden/);
  assert.throws(() => models.chatRowFor(admin, "nope"), /not available/);
});

test("a reply streams its text and thinking, and the history reaches the model", async () => {
  sqlite.prepare("INSERT INTO users(id,username,password_hash,role,created_at) VALUES('u1','u1','x','admin',1)").run();
  const conv = chat.createConversation("u1", local.id);
  chat.addMessage(conv.id, { role: "user", content: "hi" });
  chat.addMessage(conv.id, { role: "assistant", content: "hello" });
  const image = (await chat.storeChatImages(["data:image/png;base64,iVBORw0KGgo="]))[0];
  chat.addMessage(conv.id, { role: "user", content: "and this?", images: [image] });
  const events: any[] = [];
  const result = await chat.runChat({
    row: local, vision: true, system: "be brief", history: chat.listMessages(conv.id),
    signal: new AbortController().signal, emit: (e) => events.push(e),
  });
  assert.equal(result.content, "Hello there");
  assert.equal(result.reasoning, "hmm ");
  assert.deepEqual(events.filter((e) => e.type === "delta").map((e) => e.text), ["Hello ", "there"]);
  const sent = requests.at(-1);
  assert.equal(sent.stream, true);
  assert.deepEqual(sent.messages.map((m: any) => m.role), ["system", "user", "assistant", "user"]);
  assert.equal(sent.messages[3].content[1].type, "image_url");
  assert.match(sent.messages[3].content[1].image_url.url, /^data:image\/png;base64,/);
});

test("images are dropped for a model that cannot see them, and bad uploads are refused", async () => {
  const conv = chat.createConversation("u1", lan.id);
  const image = (await chat.storeChatImages(["data:image/png;base64,iVBORw0KGgo="]))[0];
  chat.addMessage(conv.id, { role: "user", content: "look", images: [image] });
  await chat.runChat({ row: lan, vision: false, system: "", history: chat.listMessages(conv.id), signal: new AbortController().signal, emit: () => {} });
  assert.equal(requests.at(-1).messages[0].content, "look");
  await assert.rejects(chat.storeChatImages(["data:text/html;base64,PGI+"]), /Only PNG/);
  await assert.rejects(chat.storeChatImages(Array(7).fill("data:image/png;base64,AA==")), /At most 6/);
});

test("conversations belong to their owner, and edits drop later messages", () => {
  const conv = chat.createConversation("u1", local.id);
  assert.equal(chat.getConversation("someone-else", conv.id), undefined);
  const first = chat.addMessage(conv.id, { role: "user", content: "one" });
  chat.addMessage(conv.id, { role: "assistant", content: "two" });
  chat.setTitleIfEmpty(conv.id, "  A   long   title ");
  assert.equal(chat.getConversation("u1", conv.id)?.title, "A long title");
  chat.truncateFrom(conv.id, first);
  assert.equal(chat.listMessages(conv.id).length, 0);
  assert.equal(chat.deleteConversation("someone-else", conv.id), false);
  assert.equal(chat.deleteConversation("u1", conv.id), true);
});

const localize = await import('../src/lib/server/localizeRaw');
const localizationUser = { id: 'u1', role: 'admin' } as any;
const localizationSeries = { id: 'localize-series', title: 'A Great Series' } as any;

test('Localize Raw reuses a series chat and sends editor context and prior pages without a JSON schema', async () => {
  localize.setLocalizeModel(localizationUser, localizationSeries, local.id);
  const { conversation } = localize.localizeConversation(localizationUser, localizationSeries);
  assert.equal(conversation.title, 'A Great Series - Proofreader');
  assert.match(conversation.system, /highest priority is readable, natural/);
  assert.match(localize.localizePrompt('korean', 'Chapter 1', 'Page 1', conversation.id), /Localize this raw Korean page/);
  chat.addMessage(conversation.id, { role: 'user', content: 'Call the heroine Mina. Keep her dialogue casual.' });
  const image = (await chat.storeChatImages(['data:image/png;base64,iVBORw0KGgo=']))[0];
  const signal = new AbortController().signal;
  const first = await localize.localizeReply(localizationUser, conversation.id, localize.localizePrompt('korean', 'Chapter 1', 'Page 1', conversation.id), [image], signal);
  assert.equal(first.critique, 'Hello there');
  assert.equal(localize.localizeConversation(localizationUser, localizationSeries).conversation.id, conversation.id);
  await localize.localizeReply(localizationUser, conversation.id, localize.localizePrompt('korean', 'Chapter 2', 'Page 1', conversation.id), [image], signal);
  const sent = requests.at(-1);
  assert.equal(sent.response_format, undefined);
  assert.match(sent.messages[1].content, /Mina/);
  assert.equal(sent.messages[3].content, 'Hello there');
  // A later chapter's first page is not mistaken for the first chapter's.
  assert.equal(sent.messages.at(-1).content[0].text, 'Chapter 2, Page 1.');
  assert.equal(chat.listMessages(conversation.id).at(-1)?.content, 'Hello there');
  assert.ok(chat.userOwnsChatImage('u1', image.id));
  assert.ok(!chat.userOwnsChatImage('someone-else', image.id));
});

test('compaction saves the summary in the old history and carries it to a fresh series session', async () => {
  const previous = localize.localizeConversation(localizationUser, localizationSeries).conversation;
  const before = chat.listMessages(previous.id).length;
  const result = await localize.compactLocalize(localizationUser, localizationSeries, new AbortController().signal);
  assert.equal(result.previousConversationId, previous.id);
  assert.notEqual(result.conversationId, previous.id);
  const old = chat.listMessages(previous.id);
  assert.equal(old.length, before + 2);
  assert.match(old.at(-2)!.content, /important context|restarting/);
  assert.equal(old.at(-1)!.content, 'Hello there');
  const next = chat.listMessages(result.conversationId);
  assert.equal(next.length, 1);
  // Every page says which chapter it is from, even in an established chat.
  assert.equal(localize.localizePrompt('korean', 'Chapter 2', 'Page 2', result.conversationId), 'Chapter 2, Page 2.');
  assert.equal(localize.localizePrompt('korean', '22', 'Page 3', result.conversationId), 'Chapter 22, Page 3.');
  assert.match(next[0].content, /handoff[\s\S]*Hello there/);
  assert.equal(localize.localizeSettings(localizationUser, localizationSeries).conversationId, result.conversationId);
  assert.ok(chat.listConversations('u1').some(c => c.id === previous.id));
  assert.equal(chat.getConversation('u1', result.conversationId)?.title, 'A Great Series - Proofreader');
});

test('a separate text-only model summarizes the chat without changing the localization model', async () => {
  const series = { id: 'summary-series', title: 'Summary Series' } as any;
  localize.setLocalizeModel(localizationUser, series, local.id);
  localize.setLocalizeCompactionModel(localizationUser, series, lan.id);
  assert.ok(localize.localizeSettings(localizationUser, series).compactionModels.some(m => m.id === lan.id));
  assert.ok(!localize.localizeSettings(localizationUser, series).models.some(m => m.id === lan.id));
  const { conversation } = localize.localizeConversation(localizationUser, series);
  assert.equal(localize.localizeSettings(localizationUser, series).compactionModelId, lan.id, 'opening a chat preserves the summarizer preference');
  // A text-only summary must not even load old image assets.
  chat.addMessage(conversation.id, { role: 'user', content: 'Use Mina for this character.', images: [{ id: 'f'.repeat(64), mime: 'image/png' }] });
  chat.addMessage(conversation.id, { role: 'assistant', content: 'Mina uses a casual voice.', modelId: local.id });
  const result = await localize.compactLocalize(localizationUser, series, new AbortController().signal);
  const request = requests.at(-1);
  assert.equal(request.model, lan.slug);
  assert.ok(request.messages.every((message: any) => typeof message.content === 'string'));
  assert.ok(request.messages.some((message: any) => message.content === 'Use Mina for this character.'));
  assert.ok(request.messages.some((message: any) => message.content === 'Mina uses a casual voice.'));
  assert.equal(chat.listMessages(conversation.id).at(-1)?.modelId, lan.id);
  assert.equal(chat.getConversation(localizationUser.id, conversation.id)?.modelId, local.id);
  assert.equal(chat.getConversation(localizationUser.id, result.conversationId)?.modelId, local.id);
  assert.equal(localize.localizeSettings(localizationUser, series).compactionModelId, lan.id);
  localize.setLocalizeModel(localizationUser, series, local.id);
  assert.equal(localize.localizeSettings(localizationUser, series).compactionModelId, lan.id);
  localize.setLocalizeCompactionModel(localizationUser, series, '');
  await localize.compactLocalize(localizationUser, series, new AbortController().signal);
  assert.equal(requests.at(-1).model, local.slug, 'the default follows the localization model');
  assert.equal(localize.localizeSettings(localizationUser, series).compactionModelId, '');
  assert.throws(() => localize.setLocalizeCompactionModel(scanlator, series, paidRow.id), /Only an admin/);
  assert.throws(() => localize.setLocalizeCompactionModel(localizationUser, series, 'missing-model'), /not available/);
  assert.equal(localize.localizeSettings({ ...localizationUser, id: 'other' }, series).compactionModelId, '', 'summarizer preferences belong to the user');
  const { getDoc, putDoc } = await import('../src/lib/server/workflowStore');
  const saved = getDoc<any>(`localize-raw:${localizationUser.id}:${series.id}`, {});
  putDoc(null, saved.id, { ...saved.data, compactionModelId: 'removed-model' }, saved.revision);
  const current = localize.localizeConversation(localizationUser, series).conversation;
  const before = chat.listMessages(current.id);
  await assert.rejects(localize.compactLocalize(localizationUser, series, new AbortController().signal), /not available/);
  assert.deepEqual(chat.listMessages(current.id), before, 'an unavailable summarizer does not mutate the chat');
});

test('localization validates image support, owner and model access, and protects in-flight sessions', async () => {
  assert.throws(() => localize.setLocalizeModel(localizationUser, localizationSeries, lan.id), /see images/);
  assert.throws(() => localize.setLocalizeModel(scanlator, localizationSeries, paidRow.id), /Only an admin/);
  const { conversation } = localize.localizeConversation(localizationUser, localizationSeries);
  await assert.rejects(localize.localizeReply({ ...localizationUser, id: 'other' }, conversation.id, 'hi', [], new AbortController().signal), /deleted/);
  const release = chat.lockConversation(conversation.id);
  try {
    assert.throws(() => chat.lockConversation(conversation.id), /busy/);
    assert.throws(() => localize.setLocalizeModel(localizationUser, localizationSeries, local.id), /busy/);
    assert.throws(() => localize.setLocalizeCompactionModel(localizationUser, localizationSeries, lan.id), /busy/);
    await assert.rejects(localize.compactLocalize(localizationUser, localizationSeries, new AbortController().signal), /busy/);
  } finally { release(); }
  chat.lockConversation(conversation.id)();
  assert.equal(localize.localizeSettings({ ...localizationUser, id: 'other' }, localizationSeries).conversationId, undefined);
});

test('failed or cancelled compaction keeps the existing active session', async () => {
  const previous = localize.localizeConversation(localizationUser, localizationSeries).conversation;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(localize.compactLocalize(localizationUser, localizationSeries, controller.signal), { name: 'AbortError' });
  assert.equal(localize.localizeSettings(localizationUser, localizationSeries).conversationId, previous.id);
  assert.ok(chat.getConversation('u1', previous.id));
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response('Unavailable', { status: 503 });
  try {
    await assert.rejects(localize.compactLocalize(localizationUser, localizationSeries, new AbortController().signal), /503/);
    assert.equal(localize.localizeSettings(localizationUser, localizationSeries).conversationId, previous.id);
    assert.match(chat.listMessages(previous.id).at(-1)!.error, /503/);
    chat.lockConversation(previous.id)();
  } finally { globalThis.fetch = originalFetch; }
});

test('Localize Raw broadcasts incremental replies and late observers receive the accumulated text', async () => {
  const { conversation } = localize.localizeConversation(localizationUser, localizationSeries);
  const events: any[] = [];
  const snapshots: any[] = [];
  const unsubscribe = chat.subscribeConversation(conversation.id, event => {
    events.push(event);
    snapshots.push(chat.conversationSnapshot('u1', conversation.id));
  });
  try {
    const result = await localize.localizeReply(localizationUser, conversation.id, 'Page 3', [], new AbortController().signal);
    assert.equal(result.critique, 'Hello there');
    assert.deepEqual(events.filter(e => e.type === 'chunk' && e.event.type === 'delta').map(e => e.event.text), ['Hello ', 'there']);
    assert.ok(snapshots.some(s => s.liveReply?.reasoning === 'hmm ' && s.liveReply?.content === 'Hello '));
    const final = snapshots.at(-1);
    assert.equal(final.liveReply, undefined);
    assert.equal(final.messages.at(-1).content, 'Hello there');
    assert.equal(final.messages.at(-1).id, result.messageId);
    assert.equal(chat.conversationSnapshot('someone-else', conversation.id), undefined);
  } finally { unsubscribe(); }
});

test('conversation event streams enforce ownership and reconnect with a partial reply', async () => {
  const { GET } = await import('../src/routes/api/chat/conversations/[id]/events/+server');
  const { conversation } = localize.localizeConversation(localizationUser, localizationSeries);
  const request = new Request(`http://localhost/api/chat/conversations/${conversation.id}/events`);
  const denied = await GET({ locals: { user: { ...localizationUser, id: 'other' } }, params: { id: conversation.id }, request } as any);
  assert.equal(denied.status, 404);
  chat.addMessage(conversation.id, { role: 'user', content: 'Page 4' });
  const live = chat.beginConversationReply(conversation.id, local.id);
  live.emit({ type: 'delta', text: 'Already streaming' });
  const response = await GET({ locals: { user: localizationUser }, params: { id: conversation.id }, request } as any);
  const reader = response.body!.getReader();
  try {
    const first = new TextDecoder().decode((await reader.read()).value);
    const snapshot = JSON.parse(first.slice('data: '.length).trim());
    assert.equal(snapshot.liveReply.content, 'Already streaming');
    assert.equal(snapshot.messages.at(-1).content, 'Page 4');
    live.emit({ type: 'delta', text: ' more' });
    const next = JSON.parse(new TextDecoder().decode((await reader.read()).value).slice('data: '.length).trim());
    assert.equal(next.type, 'chunk');
    assert.equal(next.replyId, snapshot.liveReply.id);
    assert.equal(next.event.text, ' more');
  } finally { await reader.cancel(); live.close(); }
});

test('a message sent in chat also broadcasts its reply to other tabs', async () => {
  const { POST } = await import('../src/routes/api/chat/conversations/[id]/messages/+server');
  const conversation = chat.createConversation('u1', local.id);
  const chunks: string[] = [];
  const unsubscribe = chat.subscribeConversation(conversation.id, event => {
    if (event.type === 'chunk' && event.event.type === 'delta') chunks.push(event.event.text);
  });
  try {
    const response = await POST({ locals: { user: localizationUser }, params: { id: conversation.id },
      request: new Request(`http://localhost/api/chat/conversations/${conversation.id}/messages`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ content: 'hi', modelId: local.id }),
      }) } as any);
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.match(body, /"type":"done"/);
    assert.deepEqual(chunks, ['Hello ', 'there']);
    assert.equal(chat.conversationSnapshot('u1', conversation.id)?.liveReply, undefined);
    assert.equal(chat.listMessages(conversation.id).filter(m => m.role === 'assistant').length, 1);
  } finally { unsubscribe(); }
});

test('localization hands off only above the model threshold and keeps archived replies separate', async () => {
  const user = localizationUser;
  const series = { ...localizationSeries, id: 'auto-compact' };
  assert.equal(localize.compactThreshold('strata-3', { modelId: 'strata-3' }), 200000);
  localize.setLocalizeModel(user, series, local.id);
  localize.setLocalizeCompactionModel(user, series, lan.id);
  const { conversation } = localize.localizeConversation(user, series);
  const signal = new AbortController().signal;
  const send = async (id: string) => {
    const release = chat.lockConversation(id);
    try { return await localize.localizeReply(user, id, 'Page', [], signal, series); }
    finally { release(); }
  };
  assert.equal(localize.localizeSettings(user, series).compactAbove, 0);
  assert.throws(() => localize.setCompactThreshold(user, series, local.id, -1));
  localize.setCompactThreshold(user, series, local.id, 200001);
  assert.equal((await send(conversation.id)).contextTokens, 200001);
  assert.match(chat.listMessages(conversation.id).at(-1)!.stats, /200,001 context tokens/);
  assert.equal(localize.localizeSettings(user, series).conversationId, conversation.id);
  localize.setCompactThreshold(user, series, local.id, 200000);
  assert.equal((await send(conversation.id)).critique, 'Hello there');
  const next = localize.localizeConversation(user, series).conversation;
  assert.notEqual(next.id, conversation.id);
  assert.equal(requests.at(-1).model, lan.slug);
  assert.match(chat.listMessages(next.id)[0].content, /handoff/);
  await send(conversation.id);
  assert.equal(localize.localizeSettings(user, series).conversationId, next.id);
  localize.setCompactThreshold(user, series, local.id, 0);
  await send(next.id);
  assert.equal(localize.localizeSettings(user, series).conversationId, next.id);
});
