import { MAX_MESSAGE_LENGTH, type BotAnswer, type BotSettings, type Card, type NewWorkspace, type RoomId } from "@ember/protocol";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";
import { api, apiWith, connect, cookieOf, createRoom, freshDeploy, origin, post, roomSql, shown, startDirect, workspaceSql, type Session } from "./support";

// Slack's Web API, answered for bots at /api/<method> (bots/slack-web.ts), so scripts and SDKs written
// for Slack work by swapping the address they call and the token they send, which is the bot's key.

/** Sets Ember up with a bot, which is in first run's general and random rooms, whose webhook delivers to `webhookUrl`, if it's given. */
async function withBot(webhookUrl?: string): Promise<{ administrator: Session; bot: BotSettings; general: RoomId; random: RoomId }> {
  const setUp = await api("/api/first_run", { method: "POST", body: JSON.stringify({ name: "Ada Lovelace", emailAddress: "ada@example.com", password: "analytical engine" }) });
  expect(setUp.status).toBe(201);
  const administrator = { user: shown(((await setUp.json()) as NewWorkspace).user), cookie: cookieOf(setUp) };
  const added = await api("/api/account/bots", { method: "POST", headers: { Cookie: administrator.cookie }, body: JSON.stringify({ name: "Build Bot", webhookUrl }) });
  expect(added.status, await added.clone().text()).toBe(201);
  const rooms = (await workspaceSql("SELECT id, name FROM rooms WHERE kind <> 'direct'")) as Array<{ id: RoomId; name: string }>;
  const roomNamed = (name: string) => rooms.find(({ name: known }) => known === name)!.id;
  return { administrator, bot: ((await added.json()) as BotAnswer).bot, general: roomNamed("general"), random: roomNamed("random") };
}

/** Sends `payload` to a method with the bot's key as its bearer token, as Slack's SDKs do. */
const send = (method: string, key: string, payload?: unknown, init: RequestInit = {}) =>
  api(`/api/${method}`, {
    ...init,
    method: init.method ?? "POST",
    headers: {
      Authorization: `Bearer ${key}`,
      ...(payload !== undefined && typeof payload !== "string" && !(payload instanceof FormData) && init.body === undefined ? { "Content-Type": "application/json" } : {}),
      ...(init.headers as Record<string, string> | undefined),
    },
    body: init.body ?? (payload === undefined || typeof payload === "string" || payload instanceof FormData || payload instanceof URLSearchParams ? (payload as BodyInit | undefined) : JSON.stringify(payload)),
  });

/** What a method answered: its status and its envelope, which Slack's have at 200 whatever they say. */
const envelopeOf = async (response: Response) => [response.status, await response.json()] as const;

/** What conversations.history answers for `channel` with `fields`, read as its envelope. */
async function historyOf(key: string, channel: string, fields: Record<string, string> = {}) {
  const response = await send("conversations.history", key, new URLSearchParams({ channel, ...fields }).toString(), {
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  return (await response.json()) as { ok: boolean; error?: string; channel?: string; messages?: HistoryMessage[]; response_metadata?: { next_cursor: string }; has_more?: boolean };
}

/** A message as conversations.history writes one. */
interface HistoryMessage {
  type: string;
  text: string;
  ts: string;
  user: string;
}

/** The buttons of the first buttons part among `cards`, which a click reports to the bot's webhook. */
const buttonsOf = (cards: Card[] | undefined) => cards?.flatMap(({ parts }) => parts).flatMap((part) => (part.kind === "buttons" ? part.buttons : [])) ?? [];

/** An actions block of Approve, which acts, and Logs, which links somewhere, as an alerting tool's card is. */
const APPROVAL_ACTIONS = {
  type: "actions",
  block_id: "deploy-42",
  elements: [
    { type: "button", text: { type: "plain_text", text: "Approve" }, action_id: "approve", value: '{"build":42}', style: "primary" },
    { type: "button", text: { type: "plain_text", text: "Logs" }, action_id: "logs", url: "https://ci.example.com/42" },
  ],
};

/** The fields a method takes, whose blocks ask `question` over those buttons. */
const approval = (question: string) => ({
  blocks: [{ type: "section", text: { type: "mrkdwn", text: question } }, APPROVAL_ACTIONS],
});

/** The buttons those blocks keep once the room reads them, acting ones included. */
const APPROVAL_BUTTONS = [
  { text: "Approve", action: { id: "approve", blockId: "deploy-42", value: '{"build":42}' }, style: "primary" },
  { text: "Logs", href: "https://ci.example.com/42" },
];

/** The buttons they keep where nothing can report a click: the one that links, only. */
const LINK_ONLY_BUTTONS = [{ text: "Logs", href: "https://ci.example.com/42" }];

/** Sends what curl sends: no browser headers at all, which the app's own API refuses as cross-site. */
const curlPost = (path: string, body: string, key: string) =>
  worker.fetch(new Request(`${origin}${path}`, { method: "POST", body, headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` } }), env as unknown as Env);

beforeEach(freshDeploy);

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Slack Web API auth", () => {
  it("tells the bot auth.test names, and refuses invalid_auth for a key no bot has", async () => {
    const { bot } = await withBot();
    expect(await envelopeOf(await send("auth.test", bot.key))).toEqual([200, { ok: true, user: "Build Bot", user_id: bot.id }]);
    for (const key of [`${bot.id}-wrongwrongxx`, bot.id, "", `${bot.id}-`, "nodashatall"]) {
      expect([key, await envelopeOf(await send("auth.test", key))]).toEqual([key, [200, { ok: false, error: "invalid_auth" }]]);
    }
    // No header at all is no key either.
    expect(await envelopeOf(await api("/api/auth.test", { method: "POST" }))).toEqual([200, { ok: false, error: "invalid_auth" }]);
    // And a token only a webhook's delivery gives a bot, which has no "-" in it, names nothing.
    expect(await envelopeOf(await send("auth.test", "d4f10a52b6c871e3"))).toEqual([200, { ok: false, error: "invalid_auth" }]);
  });

  it("takes the key whatever the request's body and headers are like, as curl sends them", async () => {
    const { administrator, bot, general } = await withBot();
    // Without the browser headers the app's own API asks for, since the key is what only the bot has.
    const response = await curlPost("/api/chat.postMessage", JSON.stringify({ channel: general, text: "Hello" }), bot.key);
    expect(await envelopeOf(response)).toEqual([200, expect.objectContaining({ ok: true })]);
    // From a page of another site, too, whose headers name it: the key can't be forged there.
    const crossSite = await send("chat.postMessage", bot.key, { channel: general, text: "Hello" }, { headers: { Origin: "https://elsewhere.example", "Sec-Fetch-Site": "cross-site" } });
    expect(await envelopeOf(crossSite)).toEqual([200, expect.objectContaining({ ok: true })]);
    expect(await historyOf(bot.key, general)).toMatchObject({ ok: true, messages: [{ text: "Hello" }, { text: "Hello" }] });
    // But a session carries no bot with it: without the key, nothing is answered.
    const cookieOnly = await api(`/api/chat.postMessage?channel=${general}&text=Hello`, { method: "POST", headers: { Cookie: administrator.cookie } });
    expect(await envelopeOf(cookieOnly)).toEqual([200, { ok: false, error: "invalid_auth" }]);
  });
});

describe("Slack Web API posting", () => {
  it("posts a payload's text to the room its id names, as the bot's message, and answers with where it is", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    const answer = (await (await send("chat.postMessage", bot.key, { channel: general, text: "Deploy *finished* :tada:" })).json()) as {
      ok: boolean;
      channel?: string;
      ts?: string;
      message?: HistoryMessage;
    };
    const { message } = await inRoom.next("message.created");
    expect(answer).toEqual({
      ok: true,
      channel: general,
      ts: message.id,
      message: { type: "message", text: "Deploy finished 🎉", ts: message.id, user: bot.id },
    });
    expect(message).toMatchObject({ roomId: general, creator: { id: bot.id }, body: "<p>Deploy <strong>finished</strong> 🎉</p>" });
  });

  it("keeps the buttons that act in the cards it posts while the bot's webhook takes the clicks, and drops them when it doesn't", async () => {
    const { administrator, bot, general } = await withBot("https://bots.example.com/hook");
    const inRoom = await connect(general, administrator);
    const posted = await send("chat.postMessage", bot.key, { channel: general, text: "Deploying", ...approval("Deploy *v42* to production?") });
    expect(await envelopeOf(posted)).toEqual([200, { ok: true, channel: general, ts: expect.any(String), message: expect.objectContaining({ text: "Deploy v42 to production?\nApprove · Logs" }) }]);
    const { message } = await inRoom.next("message.created");
    expect(buttonsOf(message.cards)).toEqual(APPROVAL_BUTTONS);

    // A bot with nowhere to report a click keeps only what links somewhere, as its webhook's payload keeps.
    const added = await api("/api/account/bots", { method: "POST", headers: { Cookie: administrator.cookie }, body: JSON.stringify({ name: "Plain Bot" }) });
    expect(added.status, await added.clone().text()).toBe(201);
    const plain = ((await added.json()) as BotAnswer).bot;
    const postedWithout = await send("chat.postMessage", plain.key, { channel: general, text: "Deploying", ...approval("Deploy *v42* to production?") });
    expect(await envelopeOf(postedWithout)).toEqual([200, { ok: true, channel: general, ts: expect.any(String), message: expect.objectContaining({ text: "Deploy v42 to production?\nLogs" }) }]);
    const { message: without } = await inRoom.next("message.created");
    expect(buttonsOf(without.cards)).toEqual(LINK_ONLY_BUTTONS);
  });

  it("takes a room's name for its channel, with or without its #, ignoring case", async () => {
    const { bot, general, random } = await withBot();
    // A bare name that reads as an id, which no room has, is the room of theirs the name names.
    for (const channel of ["#general", "General", "#GENERAL", general, "random"]) {
      const answer = (await (await send("chat.postMessage", bot.key, { channel, text: "Hello" })).json()) as { ok: boolean; channel?: string };
      const expected = channel === "random" ? random : general;
      expect([channel, answer.ok, answer.channel]).toEqual([channel, true, expected]);
    }
    const randomAnswer = (await (await send("chat.postMessage", bot.key, { channel: "#Random", text: "To random" })).json()) as { ok: boolean };
    expect(randomAnswer.ok).toBe(true);
    expect(await historyOf(bot.key, "#Random")).toMatchObject({ ok: true, channel: random, messages: [{ text: "To random" }, { text: "Hello" }] });
  });

  it("reads its fields from a form's, urlencoded or multipart, or a payload field's JSON, as its webhooks are sent", async () => {
    const { bot, general } = await withBot();
    const urlencoded = await send("chat.postMessage", bot.key, `text=From a form&channel=${general}`, {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(await envelopeOf(urlencoded)).toEqual([200, expect.objectContaining({ ok: true })]);

    const multipart = new FormData();
    multipart.set("channel", general);
    multipart.set("text", "From a multipart form");
    expect(await envelopeOf(await send("chat.postMessage", bot.key, multipart))).toEqual([200, expect.objectContaining({ ok: true })]);

    const payload = await send("chat.postMessage", bot.key, `payload=${encodeURIComponent(JSON.stringify({ channel: general, text: "From a webhook's payload" }))}`, {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(await envelopeOf(payload)).toEqual([200, expect.objectContaining({ ok: true })]);

    // A list a form writes as JSON, as Slack's forms take attachments.
    const attachments = await send(
      "chat.postMessage",
      bot.key,
      new URLSearchParams({ channel: general, text: "Nightly report", attachments: JSON.stringify([{ title: "web" }]) }).toString(),
      { headers: { "Content-Type": "application/x-www-form-urlencoded" } },
    );
    expect(await envelopeOf(attachments)).toEqual([200, expect.objectContaining({ ok: true })]);
    expect(await historyOf(bot.key, general)).toMatchObject({
      ok: true,
      messages: [{ text: "Nightly report\nweb" }, { text: "From a webhook's payload" }, { text: "From a multipart form" }, { text: "From a form" }],
    });
  });

  it("takes a form's or query's mrkdwn word for the boolean it says, as a JSON body's own goes", async () => {
    const { bot, general } = await withBot();
    const urlencoded = await send("chat.postMessage", bot.key, `channel=${general}&text=*literal*&mrkdwn=false`, {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(await envelopeOf(urlencoded)).toEqual([200, expect.objectContaining({ ok: true })]);

    const multipart = new FormData();
    multipart.set("channel", general);
    multipart.set("text", "_still literal_");
    multipart.set("mrkdwn", "false");
    expect(await envelopeOf(await send("chat.postMessage", bot.key, multipart))).toEqual([200, expect.objectContaining({ ok: true })]);

    // A query's word, too, which a GET's fields are, and a form's true keeps its formatting.
    const queried = await send("chat.postMessage?mrkdwn=false", bot.key, { channel: general, text: "~unstruck~" });
    expect(await envelopeOf(queried)).toEqual([200, expect.objectContaining({ ok: true })]);
    const trueWord = await send("chat.postMessage", bot.key, `channel=${general}&text=*bold*&mrkdwn=true`, {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
    expect(await envelopeOf(trueWord)).toEqual([200, expect.objectContaining({ ok: true })]);
    expect(await historyOf(bot.key, general)).toMatchObject({
      ok: true,
      messages: [{ text: "bold" }, { text: "~unstruck~" }, { text: "_still literal_" }, { text: "*literal*" }],
    });
  });

  it("answers in the envelope what it refuses, at 200, posting nothing", async () => {
    const { administrator, bot, general } = await withBot();
    const closed = await createRoom("Launch", { closedTo: [administrator.user.id], as: administrator });
    for (const [fields, error] of [
      [{ channel: general }, "no_text"],
      [{ channel: general, text: " \n\t" }, "no_text"],
      [{ channel: general, text: "x".repeat(MAX_MESSAGE_LENGTH + 1) }, "msg_too_long"],
      [{ channel: "0noroom0000000", text: "Hello" }, "channel_not_found"],
      [{ channel: "#nosuch", text: "Hello" }, "channel_not_found"],
      [{ text: "Hello" }, "channel_not_found"],
      [{ channel: closed.id, text: "Hello" }, "not_in_channel"],
    ] as const) {
      const response = await send("chat.postMessage", bot.key, fields);
      expect([fields, response.status, await response.json()]).toEqual([fields, 200, { ok: false, error }]);
    }
    // A body that is neither JSON nor a form names no fields to post with.
    const unreadable = await send("chat.postMessage", bot.key, '{"text": "unfinished"', { headers: { "Content-Type": "text/plain" } });
    expect(await envelopeOf(unreadable)).toEqual([200, { ok: false, error: "invalid_payload" }]);
    expect(await historyOf(bot.key, general)).toMatchObject({ ok: true, messages: [] });
  });

  it("posts to a thread its thread_ts names, only there, and answers message_not_found for one there isn't", async () => {
    const { bot, general } = await withBot();
    const posted = (await (await send("chat.postMessage", bot.key, { channel: general, text: "Deploying" })).json()) as { ts?: string };
    const replied = await send("chat.postMessage", bot.key, { channel: general, text: "Done", thread_ts: posted.ts });
    expect(await envelopeOf(replied)).toEqual([200, { ok: true, channel: general, ts: expect.any(String), message: expect.objectContaining({ text: "Done" }) }]);
    const replies = (await roomSql(general, "SELECT id, parent_id, in_room FROM messages WHERE parent_id IS NOT NULL")) as Array<{ id: string; parent_id: string; in_room: number }>;
    expect(replies).toEqual([expect.objectContaining({ parent_id: posted.ts, in_room: 0 })]);
    // The room's history reads the timeline, which a thread-only reply isn't in.
    expect(await historyOf(bot.key, general)).toMatchObject({ ok: true, messages: [{ text: "Deploying" }] });
    expect(await envelopeOf(await send("chat.postMessage", bot.key, { channel: general, text: "Done", thread_ts: "0nother00000000" }))).toEqual([
      200,
      { ok: false, error: "message_not_found" },
    ]);
  });

  it("posts to the DM someone started with the bot, which is a room it's in though its list has none", async () => {
    const { administrator, bot } = await withBot();
    const started = await startDirect(administrator, [bot.id]);
    expect(started.status).toBe(201);
    const { id: dm } = ((await started.json()) as { room: { id: RoomId } }).room;
    const answer = (await (await send("chat.postMessage", bot.key, { channel: dm, text: "Psst" })).json()) as { ok: boolean; channel?: string };
    expect(answer).toEqual({ ok: true, channel: dm, ts: expect.any(String), message: expect.objectContaining({ text: "Psst" }) });
    expect(await historyOf(bot.key, dm)).toMatchObject({ ok: true, messages: [{ text: "Psst" }] });
  });
});

describe("Slack Web API editing", () => {
  it("allows clearing text only when the retained attachments still show something", async () => {
    const { bot, general: channel } = await withBot();
    const posted = await send("chat.postMessage", bot.key, { channel, text: "Deploy", attachments: [{ title: "Queued" }] });
    const { ts } = await posted.json() as { ts: string };
    const cleared = await send("chat.update", bot.key, { channel, ts, text: "" });
    expect(await cleared.json()).toMatchObject({ ok: true, text: "Queued" });
    const empty = await send("chat.update", bot.key, { channel, ts, text: "", attachments: [] });
    expect(await empty.json()).toEqual({ ok: false, error: "no_text" });
    const plain = await send("chat.postMessage", bot.key, { channel, text: "Plain" });
    const plainTs = (await plain.json() as { ts: string }).ts;
    expect(await (await send("chat.update", bot.key, { channel, ts: plainTs, text: "" })).json()).toEqual({ ok: false, error: "no_text" });
    expect(await historyOf(bot.key, channel)).toMatchObject({ messages: [{ text: "Plain" }, { text: "Queued" }] });
  });

  it("keeps omitted text when clearing blocks and replacing attachments", async () => {
    const { bot, general: channel } = await withBot();
    const posted = await send("chat.postMessage", bot.key, { channel, text: "Deploy", attachments: [{ title: "Queued" }] });
    const { ts } = await posted.json() as { ts: string };
    const updated = await send("chat.update", bot.key, { channel, ts, blocks: [], attachments: [{ title: "Done" }] });
    expect(await updated.json()).toMatchObject({ ok: true, text: "Deploy\nDone" });
    const unchanged = await send("chat.update", bot.key, { channel, ts, blocks: "[]" });
    expect(await unchanged.json()).toMatchObject({ ok: true, text: "Deploy\nDone" });
    expect(await historyOf(bot.key, channel)).toMatchObject({ messages: [{ text: "Deploy\nDone" }] });
  });

  it("retains blocks when replacing or clearing only attachments", async () => {
    const { bot, general: channel } = await withBot();
    const blocks = [{ type: "section", text: { type: "mrkdwn", text: "*Deploy*" } }];
    const posted = await send("chat.postMessage", bot.key, { channel, blocks, attachments: [{ title: "Queued" }] });
    const { ts } = await posted.json() as { ts: string };
    const updated = await send("chat.update", bot.key, { channel, ts, attachments: [{ title: "Done" }] });
    expect(await updated.json()).toMatchObject({ ok: true, text: "Deploy\nDone" });
    const cleared = await send("chat.update", bot.key, { channel, ts, attachments: [] });
    expect(await cleared.json()).toMatchObject({ ok: true, text: "Deploy" });
    expect(await historyOf(bot.key, channel)).toMatchObject({ messages: [{ text: "Deploy" }] });
  });

  it("lets a bot replace its own message's text, and its cards when the fields bring blocks", async () => {
    const { bot, general } = await withBot();
    const posted = (await (await send("chat.postMessage", bot.key, { channel: general, text: "Deploying", attachments: [{ title: "web" }] })).json()) as { ts?: string };
    const updated = await send("chat.update", bot.key, { channel: general, ts: posted.ts, text: "Deployed to *production*" });
    expect(await envelopeOf(updated)).toEqual([200, { ok: true, channel: general, ts: posted.ts, text: "Deployed to production\nweb", message: expect.objectContaining({ text: "Deployed to production\nweb" }) }]);
    expect(await historyOf(bot.key, general)).toMatchObject({ ok: true, messages: [{ text: "Deployed to production\nweb" }] });

    const blocks = await send("chat.update", bot.key, { channel: general, ts: posted.ts, attachments: [], blocks: [{ type: "section", text: { type: "mrkdwn", text: "*Rolled* back" } }] });
    expect(await envelopeOf(blocks)).toEqual([200, { ok: true, channel: general, ts: posted.ts, text: "Rolled back", message: expect.objectContaining({ text: "Rolled back" }) }]);
    expect(await historyOf(bot.key, general)).toMatchObject({ ok: true, messages: [{ text: "Rolled back" }] });
    const cards = (await roomSql(general, "SELECT cards FROM messages WHERE id = ?", posted.ts!)) as Array<{ cards: string | null }>;
    expect(cards).toEqual([{ cards: expect.stringContaining("Rolled") }]);
  });

  it("keeps a card's acting buttons in an update while the bot's webhook takes the clicks, and drops them once it doesn't", async () => {
    const { administrator, bot, general } = await withBot("https://bots.example.com/hook");
    const posted = (await (await send("chat.postMessage", bot.key, { channel: general, text: "Deploying" })).json()) as { ts?: string };
    const inRoom = await connect(general, administrator);
    const updated = await send("chat.update", bot.key, { channel: general, ts: posted.ts, ...approval("Deploy *v42* to production?") });
    expect(await envelopeOf(updated)).toEqual([
      200,
      { ok: true, channel: general, ts: posted.ts, text: "Deploy v42 to production?\nApprove · Logs", message: expect.objectContaining({ text: "Deploy v42 to production?\nApprove · Logs" }) },
    ]);
    const { message } = await inRoom.next("message.updated");
    expect(buttonsOf(message.cards)).toEqual(APPROVAL_BUTTONS);

    // With the webhook gone, the same blocks keep the button that links only: nowhere reports a click.
    const taken = await api(`/api/account/bots/${bot.id}`, { method: "PATCH", headers: { Cookie: administrator.cookie }, body: JSON.stringify({ webhookUrl: "" }) });
    expect(taken.status, await taken.clone().text()).toBe(200);
    const stripped = await send("chat.update", bot.key, { channel: general, ts: posted.ts, ...approval("Rolled *back* to staging") });
    expect(await envelopeOf(stripped)).toEqual([
      200,
      { ok: true, channel: general, ts: posted.ts, text: "Rolled back to staging\nLogs", message: expect.objectContaining({ text: "Rolled back to staging\nLogs" }) },
    ]);
    const { message: without } = await inRoom.next("message.updated");
    expect(buttonsOf(without.cards)).toEqual(LINK_ONLY_BUTTONS);
  });

  it("counts an update that repeats the message as it is, its cards too, as no edit at all", async () => {
    const { bot, general } = await withBot();
    const posted = (await (await send("chat.postMessage", bot.key, { channel: general, text: "Deploy *v42*", attachments: [{ title: "web" }] })).json()) as { ts?: string };
    const asSaved = async () =>
      ((await roomSql(general, "SELECT updated_at, edited_at FROM messages WHERE id = ?", posted.ts!)) as Array<{ updated_at: string; edited_at: string | null }>)[0]!;
    expect((await asSaved()).edited_at).toBeNull();

    // The same fields again, as an alerting tool's repeated status card is, change nothing: the message
    // stays saved as it was, its update time included, and the room hears nothing of it.
    const before = await asSaved();
    const repeated = await send("chat.update", bot.key, { channel: general, ts: posted.ts, text: "Deploy *v42*", attachments: [{ title: "web" }] });
    expect(await envelopeOf(repeated)).toEqual([200, { ok: true, channel: general, ts: posted.ts, text: "Deploy v42\nweb", message: expect.objectContaining({ text: "Deploy v42\nweb" }) }]);
    expect(await asSaved()).toEqual(before);

    // A change still edits it.
    const changed = await send("chat.update", bot.key, { channel: general, ts: posted.ts, text: "Deploy *v43*", attachments: [{ title: "web" }] });
    expect(await envelopeOf(changed)).toEqual([200, { ok: true, channel: general, ts: posted.ts, text: "Deploy v43\nweb", message: expect.objectContaining({ text: "Deploy v43\nweb" }) }]);
    expect((await asSaved()).edited_at).not.toBeNull();
  });

  it("answers what it refuses: a message that isn't the bot's, and one there isn't", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    const adminMessage = await post(inRoom, "Ada's own");
    const posted = (await (await send("chat.postMessage", bot.key, { channel: general, text: "The bot's own" })).json()) as { ts?: string };
    for (const [method, ts, error] of [
      ["chat.update", adminMessage.id, "cant_update_message"],
      ["chat.delete", adminMessage.id, "cant_delete_message"],
      ["chat.delete", "0nother00000000", "message_not_found"],
    ] as const) {
      const response = await send(method, bot.key, { channel: general, ts, text: "Hello" });
      expect([method, ts, await envelopeOf(response)]).toEqual([method, ts, [200, { ok: false, error }]]);
    }
    // Slack asks for text or blocks before it says whose the message is.
    expect(await envelopeOf(await send("chat.update", bot.key, { channel: general, ts: posted.ts }))).toEqual([200, { ok: false, error: "no_text" }]);
    expect(await envelopeOf(await send("chat.update", bot.key, { channel: general, ts: "0nother00000000", text: "Hello" }))).toEqual([
      200,
      { ok: false, error: "message_not_found" },
    ]);
    expect(await envelopeOf(await send("chat.delete", bot.key, { channel: general, ts: posted.ts }))).toEqual([200, { ok: true, channel: general, ts: posted.ts }]);
    expect(await historyOf(bot.key, general)).toMatchObject({ ok: true, messages: [{ text: "Ada's own" }] });
  });
});

describe("Slack Web API reading", () => {
  it("lists the rooms the bot is in but its DMs, as Slack's channels are written", async () => {
    const { administrator, bot, general, random } = await withBot();
    const inner = await createRoom("Inner", { closedTo: [administrator.user.id, bot.id], as: administrator });
    const started = await startDirect(administrator, [bot.id]);
    const { id: dm } = ((await started.json()) as { room: { id: RoomId } }).room;
    const listed = (await (await send("conversations.list", bot.key, undefined, { method: "GET" })).json()) as { channels?: Array<Record<string, unknown>> };
    expect((listed.channels ?? []).map(({ id, name, is_channel, is_private }) => ({ id, name, is_channel, is_private }))).toEqual([
      { id: general, name: "general", is_channel: true, is_private: false },
      { id: inner.id, name: "Inner", is_channel: false, is_private: true },
      { id: random, name: "random", is_channel: true, is_private: false },
    ]);
    expect((listed.channels ?? [])[0]).toEqual({
      id: general,
      name: "general",
      name_normalized: "general",
      is_channel: true,
      is_group: false,
      is_im: false,
      is_mpim: false,
      is_private: false,
      is_shared: false,
      is_archived: false,
      is_member: true,
      created: expect.any(Number),
      creator: administrator.user.id,
    });
    // A POST reads the same, and a DM is in neither.
    const posted = (await (await send("conversations.list", bot.key, {})).json()) as { channels?: Array<{ id: RoomId }> };
    expect((posted.channels ?? []).map(({ id }) => id)).not.toContain(dm);
    expect(await envelopeOf(await send("conversations.list", `${bot.id}-wrongwrongxx`))).toEqual([200, { ok: false, error: "invalid_auth" }]);
  });

  it("includes requested history endpoints without replaying a cursor boundary", async () => {
    const { bot, general: channel } = await withBot();
    for (const text of ["Old", "Lower", "Upper", "New"]) await send("chat.postMessage", bot.key, { channel, text });
    const all = (await historyOf(bot.key, channel)).messages!;
    const latest = all[1]!.ts;
    const oldest = all[2]!.ts;
    const first = await historyOf(bot.key, channel, { latest, oldest, inclusive: "true", limit: "1" });
    expect(first).toMatchObject({ messages: [all[1]], has_more: true });
    const cursor = first.response_metadata!.next_cursor;
    const continuations: Record<string, string>[] = [{ cursor }, { cursor, oldest, latest, inclusive: "true" }];
    for (const options of continuations) {
      expect(await historyOf(bot.key, channel, options)).toMatchObject({ messages: [all[2]], has_more: false });
    }
    expect(await historyOf(bot.key, channel, { latest, oldest, inclusive: "false" })).toMatchObject({ messages: [], has_more: false });
    const single = await send("conversations.history", bot.key, { channel, oldest: all[0]!.ts, inclusive: true });
    expect(await single.json()).toMatchObject({ messages: [all[0]], has_more: false });
  });

  it("stops history and its pagination at the exclusive oldest timestamp", async () => {
    const { bot, general } = await withBot();
    for (const text of ["Old", "Boundary", "New", "Newest"]) await send("chat.postMessage", bot.key, { channel: general, text });
    const all = (await historyOf(bot.key, general)).messages!;
    const oldest = all[2]!.ts;
    const first = await historyOf(bot.key, general, { oldest, limit: "1" });
    expect(first).toMatchObject({ messages: [all[0]], has_more: true });
    const rest = await historyOf(bot.key, general, { oldest, cursor: first.response_metadata!.next_cursor });
    expect(rest).toMatchObject({ messages: [all[1]], has_more: false });
    expect(rest.response_metadata).toBeUndefined();
    expect(await historyOf(bot.key, general, { cursor: first.response_metadata!.next_cursor })).toEqual(rest);
    expect(await historyOf(bot.key, general, { oldest: all[0]!.ts })).toMatchObject({ messages: [], has_more: false });
    expect(await historyOf(bot.key, general, { oldest: "bad value" })).toMatchObject({ error: "invalid_ts_oldest" });
  });

  it("continues history after the bot deletes the last message on the previous page", async () => {
    const { bot, general, random } = await withBot();
    for (const text of ["Older", "Boundary"]) await send("chat.postMessage", bot.key, { channel: general, text });
    const first = await historyOf(bot.key, general, { limit: "1" });
    const ts = first.messages![0]!.ts;
    const deleted = await send("chat.delete", bot.key, { channel: general, ts });
    expect(await deleted.json()).toMatchObject({ ok: true });
    expect(await roomSql(general, "SELECT id FROM messages WHERE id = ?", ts)).toEqual([]);
    const cursor = first.response_metadata!.next_cursor;
    expect(await historyOf(bot.key, random, { cursor })).toEqual({ ok: false, error: "invalid_cursor" });
    expect(await historyOf(bot.key, general, { latest: ts })).toEqual({ ok: false, error: "invalid_ts_latest" });
    const next = await historyOf(bot.key, general, { cursor });
    expect(next).toMatchObject({ ok: true, messages: [{ text: "Older" }], has_more: false });
  });

  it("recognizes channel mentions on posts and retains them on edits", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    await send("chat.postMessage", bot.key, { channel: general, text: "<!channel> Deploying" });
    const { message } = await inRoom.next("message.created");
    expect(message.notifies).toBe("channel");
    await send("chat.update", bot.key, { channel: general, ts: message.id, text: "<!channel> Deployed" });
    expect((await inRoom.next("message.updated")).message.notifies).toBe("channel");
  });

  it("continues history past 200 messages by latest or cursor without replaying the boundary", async () => {
    const { administrator, bot, general } = await withBot();
    // Initialize the room’s SQLite schema before seeding older messages.
    await historyOf(bot.key, general);
    await roomSql(
      general,
      `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 201)
       INSERT INTO messages (id, room_id, client_message_id, creator_id, creator_name, body, plain_text, created_at, updated_at)
       SELECT printf('0000-%04d', i), ?, 'old-' || i, ?, 'Ada', '<p>Old</p>', 'Old', '2020-01-01T00:00:00.000Z', '2020-01-01T00:00:00.000Z' FROM n`,
      general,
      administrator.user.id,
    );
    await send("chat.postMessage", bot.key, { channel: general, text: "Newest" });
    const first = await historyOf(bot.key, general, { limit: "200" });
    expect(first.messages).toHaveLength(200);
    expect(first.has_more).toBe(true);
    const bounded = await historyOf(bot.key, general, { limit: "200", oldest: "0000-0002" });
    expect(bounded.messages).toEqual(first.messages);
    expect(bounded.has_more).toBe(false);
    expect(bounded.response_metadata).toBeUndefined();
    const latest = first.messages!.at(-1)!.ts;
    const rest = await historyOf(bot.key, general, { latest, limit: "200" });
    expect(rest.messages?.map(({ ts }) => ts)).toEqual(["0000-0002", "0000-0001"]);
    expect(rest.has_more).toBe(false);
    expect(await historyOf(bot.key, general, { cursor: first.response_metadata!.next_cursor })).toEqual(rest);
    expect(await historyOf(bot.key, general, { cursor: "missing" })).toEqual({ ok: false, error: "invalid_cursor" });
    expect(await historyOf(bot.key, general, { latest: "missing" })).toEqual({ ok: false, error: "invalid_ts_latest" });

    // Even a full five pages of deleted rows must give the client a way forward.
    await roomSql(general, "UPDATE messages SET deleted = 1 WHERE room_id = ? AND id BETWEEN '0000-0002' AND '0000-0201'", general);
    const empty = await historyOf(bot.key, general, { latest: first.messages![0]!.ts });
    expect(empty).toMatchObject({ messages: [], has_more: true });
    const final = await historyOf(bot.key, general, { cursor: empty.response_metadata!.next_cursor });
    expect(final).toMatchObject({ messages: [{ ts: "0000-0001" }], has_more: false });
  });

  it("reads a room's history, newest first as Slack reads it, as its plain text, with whose each is, and its limit honored", async () => {
    const { administrator, bot, general } = await withBot();
    const inRoom = await connect(general, administrator);
    await post(inRoom, "First, from Ada");
    await send("chat.postMessage", bot.key, { channel: general, text: "Second, from the bot" });
    await send("chat.postMessage", bot.key, { channel: general, text: "Third, from the bot" });
    const read = await historyOf(bot.key, general);
    expect(read).toEqual({
      ok: true,
      channel: general,
      has_more: false,
      messages: [
        { type: "message", text: "Third, from the bot", ts: expect.any(String), user: bot.id },
        { type: "message", text: "Second, from the bot", ts: expect.any(String), user: bot.id },
        { type: "message", text: "First, from Ada", ts: expect.any(String), user: administrator.user.id },
      ],
    });

    const lastTwo = await historyOf(bot.key, general, { limit: "2" });
    expect(lastTwo.messages?.map(({ text }) => text)).toEqual(["Third, from the bot", "Second, from the bot"]);
    expect(lastTwo.has_more).toBe(true);
    const next = lastTwo.response_metadata!.next_cursor;
    expect((await historyOf(bot.key, general, { cursor: next })).messages).toEqual(read.messages!.slice(2));
    // A JSON body's limit, which a number holds, too.
    const jsonLimit = (await (await send("conversations.history", bot.key, { channel: general, limit: 1 })).json()) as { messages?: HistoryMessage[]; has_more?: boolean };
    expect(jsonLimit.messages?.map(({ text }) => text)).toEqual(["Third, from the bot"]);
    expect(jsonLimit.has_more).toBe(true);
    // As its scripts also read it: a GET, whose fields the query carries.
    const got = await api(`/api/conversations.history?channel=${general}&limit=2`, { method: "GET", headers: { Authorization: `Bearer ${bot.key}` } });
    expect(await envelopeOf(got)).toEqual([200, { ok: true, channel: general, has_more: true, response_metadata: { next_cursor: next }, messages: [expect.objectContaining({ text: "Third, from the bot" }), expect.objectContaining({ text: "Second, from the bot" })] }]);

    const closed = await createRoom("Launch", { closedTo: [administrator.user.id], as: administrator });
    expect(await envelopeOf(await send("conversations.history", bot.key, { channel: closed.id }))).toEqual([200, { ok: false, error: "not_in_channel" }]);
  });
});

describe("Slack Web API failures", () => {
  it("answers an exception with its envelope, at 500, and leaves the methods' addresses to no other request", async () => {
    const { bot, general } = await withBot();
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = { getByName: () => ({ slackBot: () => Promise.reject(new Error("Workspace unavailable")) }) } as unknown as Env["WORKSPACE"];
    const response = await apiWith({ WORKSPACE: broken }, "/api/chat.postMessage", {
      method: "POST",
      body: JSON.stringify({ channel: general, text: "Hello" }),
      headers: { Authorization: `Bearer ${bot.key}` },
    });
    expect([response.status, await response.json()]).toEqual([500, { ok: false, error: "internal_error" }]);
    expect(errors).toHaveBeenCalledWith("POST /api/chat.postMessage failed:", expect.any(Error));
    // Only the methods the API takes are its: anything else at /api answers Ember's own 404.
    expect((await api("/api/chat.postMessage", { method: "GET" })).status).toBe(404);
    expect((await api("/api/chat.delete", { method: "GET" })).status).toBe(404);
    expect((await api("/api/auth.test/x", { method: "POST" })).status).toBe(404);
    expect((await api("/api/conversations.list/x", { method: "POST" })).status).toBe(404);
    // But history reads by GET too, whose query is its fields, so without a key it answers invalid_auth.
    expect(await envelopeOf(await api("/api/conversations.history", { method: "GET" }))).toEqual([200, { ok: false, error: "invalid_auth" }]);
  });
});
