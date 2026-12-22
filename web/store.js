// App state, the server connection, and API calls. Components read `store.state` and re-render on `store.subscribe`.
import { onRoute, popRoute, pushRoute, routeUnder } from "./back.js";
import { sessionForest, unfolded } from "./session-tree.js";
import { liveMessage } from "./live.js";
import { cutWhole } from "./cut.js";
import { fingerprint } from "./text-hash.js";
import * as disk from "./session-cache.js";

/** A random id. crypto.randomUUID only exists on https and localhost pages; plain-http network addresses lack it. */
export function uid() {
    if (typeof crypto.randomUUID === "function") {
        return crypto.randomUUID();
    }

    const bytes = crypto.getRandomValues(new Uint8Array(16));

    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");

    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** How many transcript rows a session shows when opened; "Show earlier messages" adds this many more. */
export const TRANSCRIPT_ROWS = 60;

const TAB_KEY = "pocket.tab";
const UNREAD_KEY = "pocket.unread";

/** Sessions this browser has marked unread, like the pinned list beside it (`pocket.unread`). */
function unreadOf() {
    try {
        const ids = JSON.parse(localStorage.getItem(UNREAD_KEY) ?? "[]");

        return Array.isArray(ids) ? ids : [];
    } catch {
        return [];
    }
}

const TAB = sessionStorage.getItem(TAB_KEY) ?? uid();

sessionStorage.setItem(TAB_KEY, TAB);

const emptyView = () => ({
    conversation: null,
    entries: new Map(),
    order: [],
    live: { busy: false },
    inbox: [],
    agent: null,
    stats: { cost: 0 },
    approvals: [],
    artifacts: [],
    subagents: [],
    authors: {},
    reactions: {},
    pins: [],
    turns: { on: false, asks: [] },
    decisions: {},
    schedules: [],
    goal: null,
    watch: null,
    branch: null,
    subagentsHeld: null,
    held: [],
    /** The run of the server whose entries these are, and the one that may be kept and named (`have`), or null. */
    run: null,
    build: null,
});

/** Where this browser keeps the sessions whose linked sessions are folded away (`toggleFoldedLinked`). */
const FOLDED_LINKED_KEY = "noid.foldedLinked";

export const store = {
    state: {
        me: undefined, // undefined: unknown, null: signed out
        users: [],
        models: [],
        /** This tab's shared model refresh state and last result (`model-refresh.js`). */
        modelRefresh: { loading: false, result: null, error: null },
        guard: null,
        server: null,
        sessions: [],
        /** This person's favorite folders, in shortcut order, sent by the server to every signed-in device. */
        folderFavorites: [],
        /** False until the server's first session list arrives: an empty list until then means "not here yet". */
        sessionsLoaded: false,
        /** Sessions on their way into the archive (true) or out of it (false), by id, until the list catches up (`sessions.js`). */
        moving: {},
        /** Sessions marked unread in this browser: an id each, until opened again. */
        unread: unreadOf(),
        conversationId: routeConversation(),
        /** Sessions whose linked sessions are folded away in the list: this browser's choice (`toggleFoldedLinked`). */
        foldedLinked: readFoldedLinked(),
        view: emptyView(),
        ...peopleFor(routeConversation()),
        history: null,
        /** The id of the oldest transcript entry shown, or null for the newest `TRANSCRIPT_ROWS` rows. */
        transcriptFrom: null,
        missing: null,
        connection: "connecting",
        notices: [],
        sheet: null,
        drawer: false,
        auth: null,
        /** A transcript message the next chat message discusses: `{ entryId, text }`. */
        chatQuote: null,
        /** Text to put into the message box to Pi: `{ text, n }`, picked up by the composer. */
        composerInsert: null,
        /** Pi's prompt templates for a conversation's folder: `{ conversationId, at, list }`. */
        templates: null,
        /** Whether Pi trusts a conversation's project, for its own skills (`trust.js`): `{ conversationId, cwd, info }`. */
        trust: null,
        /** The conversation whose subagents bar shows a row for each subagent (`subagents.js`); null for none. */
        subagentsOpen: null,
        /**
         * What shows in the conversation's place: `"subagents"`, the subagents board (`subagents-board.js`), or
         * `"running"`, the Running now board (`running-board.js`); false for neither.
         */
        board: false,
        /** Every subagent in every session, while the board shows; null until the server's first list arrives. */
        boardAgents: null,
        /** An extension's page in the conversation's place, as the board shows (`extension-ui.js`): `{ module, id }`. */
        page: null,
        /** noid: a tool of the shared computer in the conversation's place (`tool-page.js`): `{ kind, cwd }`. */
        tool: null,
        /** noid: Settings, over the app (`sheets/settings.js`): `{ page }`, the page shown, or null on a phone's list. */
        settings: null,
        /** Counts changes to what extensions' browser modules add (`extension-ui.js`), so what shows them draws again. */
        extensionsRev: 0,
        /** Counts the lists of files for @ mentions that arrived; the lists themselves are kept in `files.js`. */
        filesLoaded: 0,
        /** `!` commands this tab started that have no entry yet: `{ taskId, command, conversationId, at }`. */
        pendingShells: [],
        /** The session's browser page as the server last told: address, title, loading, size (`browser.js`). */
        browser: null,
        /** The Browser panel shows; kept per tab, so the reload after a live edit keeps it. */
        /** The artifact open beside the chat (`artifact-panel.js`): its conversation, id, and version unless the newest. */
        artifactOpen: JSON.parse(sessionStorage.getItem("noid.artifact") ?? "null"),
        browserOpen: sessionStorage.getItem("pocket.browser") === "1",
        /** noid: the Browser in the conversation's place on wide screens, not a panel beside it (this tab). */
        browserPage: sessionStorage.getItem("noid.browser-page") === "1",
        /** The Files tile shows (`files-panel.js`); kept per tab, like the browser's. */
        filesOpen: sessionStorage.getItem("pocket.files") === "1",
        /** The Files tile's tab: `files` or `changes`. */
        filesTab: sessionStorage.getItem("pocket.filesTab") === "changes" ? "changes" : "files",
        /** The last file asked to open in the Files tile: `{ path, line, n }`, `n` telling requests apart. */
        filesTarget: null,
        /** When someone last asked for the Files tile, and for which tab: `{ tab, at }`. */
        filesAsk: null,
        /** The People panel shows beside the conversation on wide screens; kept per tab, like the browser's. */
        peopleOpen: sessionStorage.getItem("pocket.people") === "1",
        /** The last request to show the People panel: which tab and chat message, and a count that tells requests apart. */
        peopleAsk: { tab: null, highlight: null, n: 0 },
    },
    listeners: new Set(),
    /**
     * Change the state: by a patch, or by what a function of the state returns. The function runs first, so a change
     * it makes on the way (a notice, say) is kept, not overwritten by the state as it was before.
     */
    set(patch) {
        const change = typeof patch === "function" ? patch(this.state) : patch;

        this.state = { ...this.state, ...change };

        for (const listener of this.listeners) {
            listener(this.state);
        }
    },
    subscribe(listener) {
        this.listeners.add(listener);

        return () => this.listeners.delete(listener);
    },
};

// ─── Marked-unread sessions (this browser) ──────────────────────────────────────

export const isUnread = (id) => store.state.unread.includes(id);

/** Mark a session unread, or clear it again, in this browser only. Opening the session clears it (`opened`). */
export function setUnread(id, unread) {
    const next = unread
        ? [...new Set([...store.state.unread, id])]
        : store.state.unread.filter((each) => each !== id);

    localStorage.setItem(UNREAD_KEY, JSON.stringify(next));
    store.set({ unread: next });
}

/** Opening a session is reading it, however it opens (a tap, back, a link, a notification): its mark goes. */
function opened(id) {
    if (id !== null && isUnread(id)) {
        setUnread(id, false);
    }
}

opened(store.state.conversationId);

function routeConversation() {
    const match = /^\/s\/(\d+)/.exec(location.pathname);

    return match ? Number(match[1]) : null;
}

// ─── People: presence, typing, and the side chat ───────────────────────────────────

const CHAT_LIMIT = 500;

// A function declaration, not a const: the store's initial state calls it before this line runs.
function readKey(id) {
    return `pocket.chatRead.${id}`;
}

/** Fresh people state for a conversation: no one known yet, and how far this browser has read its chat. */
function peopleFor(id) {
    return {
        chat: [],
        presence: [],
        notes: null,
        chatQuote: null,
        chatRead: id === null ? 0 : chatReadStored(id),
    };
}

/**
 * How far this browser has read a conversation's chat: the time of the newest message seen, as storage has it (another
 * tab's read counts before its event arrives).
 */
export function chatReadStored(id) {
    return Number(localStorage.getItem(readKey(id)) ?? 0);
}

/** Someone else chatted in a session after this browser last read its chat. */
export function sessionUnread(session, state = store.state) {
    // Storage only for a session someone else chatted in.
    if (session.chatAt === undefined || session.chatBy === state.me?.id) {
        return false;
    }

    const read = session.id === state.conversationId ? state.chatRead : chatReadStored(session.id);

    return session.chatAt > read;
}

/** noid: the bot whose session `id` is, if it is a bot's. */
export function sessionBot(id = store.state.conversationId, state = store.state) {
    return state.sessions.find((session) => session.id === id)?.bot;
}

/**
 * Sessions in "workspace" order, as Alt+1…9 and the rail number them: pinned ones first (in the order they were
 * pinned), then the rest, newest first, each followed by the linked sessions under it, as the list shows them
 * (`session-tree.js`). Archived sessions are left out.
 */
export function workspaceOrder(state = store.state) {
    // Linked sessions folded away are out of the order too: the numbers and Alt+arrows follow what shows.
    return orderOf(state, foldsNow(state));
}

/**
 * Every session that is not archived, in workspace order, folded ones too: for finding a session (the launcher), where a
 * fold must not hide one that waits.
 */
export function sessionOrder(state = store.state) {
    return orderOf(state, new Set());
}

/** Sessions in workspace order, with the linked sessions under `folds` left out. */
function orderOf(state, folds) {
    const active = state.sessions.filter((session) => !session.archived);
    const { roots, rows } = sessionForest(active, { pinned: state.pinned });
    const family = (root) => unfolded(rows.get(root.id), folds).map((row) => row.session);
    const pinned = state.pinned.map((id) => roots.find((root) => root.id === id)).filter(Boolean);

    return [
        ...pinned.flatMap(family),
        ...roots.filter((root) => !pinned.includes(root)).flatMap(family),
    ];
}

function readFoldedLinked() {
    try {
        const kept = JSON.parse(localStorage.getItem(FOLDED_LINKED_KEY) ?? "[]");

        return Array.isArray(kept) ? kept.filter((id) => Number.isSafeInteger(id)) : [];
    } catch {
        return [];
    }
}

/**
 * The folds that apply now: a session whose linked sessions are folded, but not one above the open session, which
 * always shows.
 */
export function foldsNow(state = store.state) {
    const folds = new Set(state.foldedLinked);

    if (folds.size === 0) {
        return folds;
    }

    for (const id of holdsOpen(state)) {
        folds.delete(id);
    }

    return folds;
}

/** The last `holdsOpen` answer, for the sessions and open session it was for: the list asks on every draw. */
let heldOpen = { sessions: undefined, conversationId: undefined, above: new Set() };

/** The sessions above the open one, linked session by linked session: their folds stay open. */
export function holdsOpen(state = store.state) {
    if (heldOpen.sessions === state.sessions && heldOpen.conversationId === state.conversationId) {
        return heldOpen.above;
    }

    const byId = new Map(state.sessions.map((session) => [session.id, session]));
    const above = new Set();

    for (
        let at = byId.get(state.conversationId)?.linkedFrom?.id;
        at !== undefined && !above.has(at);
        at = byId.get(at)?.linkedFrom?.id
    ) {
        above.add(at);
    }

    heldOpen = { sessions: state.sessions, conversationId: state.conversationId, above };

    return above;
}

/** Fold a session's linked sessions away in the list, or show them again; kept for this browser, its other tabs too. */
export function toggleFoldedLinked(id) {
    const known = new Set(store.state.sessions.map((session) => session.id));
    // Sessions that are gone are let go of as the choice is saved; noid: only once the list is in, so a fold made
    // before it arrives keeps the others.
    const next = store.state.foldedLinked.filter(
        (each) => each !== id && (!store.state.sessionsLoaded || known.has(each)),
    );

    if (!store.state.foldedLinked.includes(id)) {
        next.push(id);
    }

    try {
        localStorage.setItem(FOLDED_LINKED_KEY, JSON.stringify(next));
    } catch {
        // Storage refused (a private window): the fold holds until the page reloads.
    }

    store.set({ foldedLinked: next });
}

// Another tab of this browser folded or unfolded: this one follows.
addEventListener("storage", (event) => {
    if (event.key === FOLDED_LINKED_KEY) {
        store.set({ foldedLinked: readFoldedLinked() });
    }
});

/** Server features the web app may use. `collab` 2 adds roles, take turns, reactions, pins, notes, mentions, push. */
export const collab = () => (store.state.server?.collab ?? 0) >= 2;
/** Viewers read and chat; they never steer Pi. */
export const canSteer = () => store.state.me?.role !== "viewer";

/**
 * Whether this person may allow a waiting call, or answer a question, as the server's `cannotAllow` decides: a question
 * is for the person Pi works for (the owner when nobody is known); under the "others" rule, a call is someone else's to
 * allow when this person's own message led to it, and the owner's when nobody is known to have asked.
 */
export function mayAllow(approval) {
    const { me, server, users } = store.state;

    if (!canSteer()) {
        return false;
    }

    if (approval.form) {
        const owner = users?.find?.((each) => each.role === "owner")?.id;

        return (approval.requestedBy ?? owner) === me?.id;
    }

    return (
        server?.approvalRule !== "others" ||
        me?.role === "owner" ||
        (approval.requestedBy !== undefined && approval.requestedBy !== me?.id)
    );
}

/**
 * Whether this person may turn take turns on or off here, as the server decides: anyone who steers while it is off; the
 * driver, the owner, or anyone when nobody drives or the driver has left, while it is on.
 */
export function canToggleTurns() {
    const { me, presence, view } = store.state;
    const turns = view.turns;

    return (
        canSteer() &&
        (!turns?.on ||
            turns.driver === me?.id ||
            me?.role === "owner" ||
            !turns.driver ||
            !presence.some((person) => person.id === turns.driver))
    );
}

/** People invited to one session cannot start sessions or invite others. */
export const scoped = () => Array.isArray(store.state.me?.sessions);

/** The notices that announce chat messages, here or a mention elsewhere, by id: their session's. Reading its chat takes them down. */
const chatNotices = new Map();

/** Everything in the chat counts as read: called while the chat is open. */
export function markChatRead() {
    const { chat, chatRead, conversationId } = store.state;

    for (const [id, conversation] of chatNotices) {
        if (conversation === conversationId) {
            dismiss(id);
            chatNotices.delete(id);
        }
    }

    const last = chat.at(-1)?.at ?? 0;

    if (last <= chatRead || conversationId === null) {
        return;
    }

    setChatReadAt(conversationId, last);
}

/**
 * Set how far this browser read a session's chat, from the session list: `at` is the time of the newest message read, or
 * 0 for none (the way back from an undo). The open session's own mark follows when it is the one.
 */
export function setChatReadAt(id, at) {
    if (at > 0) {
        localStorage.setItem(readKey(id), String(at));
    } else {
        localStorage.removeItem(readKey(id));
    }

    // Other sessions' reads are in storage alone (`sessionUnread`): the list draws again all the same.
    store.set((state) => (id === state.conversationId ? { chatRead: at } : {}));
}

function applyChat(data) {
    const state = store.state;

    if (data.conversationId !== state.conversationId) {
        return;
    }

    const known = new Set(state.chat.map((message) => message.id));
    // New messages, and lines changed in place (an event said or counted again), which go last.
    const incoming = new Set(data.messages.map((message) => message.id));
    const kept = data.full ? [] : state.chat.filter((message) => !incoming.has(message.id));

    store.set({ chat: [...kept, ...data.messages].slice(-CHAT_LIMIT) });

    // The People panel stays open for long: on its Pinned or Notes tab, new messages still count and show a notice.
    if (chatLogs > 0) {
        markChatRead();

        return;
    }

    // A full list comes on connect: only live messages from others pop up.
    const fresh = data.full
        ? []
        : data.messages.filter(
              (message) =>
                  !known.has(message.id) &&
                  message.userId !== state.me?.id &&
                  message.kind !== "event",
          );

    if (fresh.length === 0) {
        return;
    }

    const open = () => openSheet({ type: "chat" });
    const announce = (message) =>
        chatNotices.set(notify("info", message, open), store.state.conversationId);

    if (fresh.length > 1) {
        return announce(`${fresh.length} new chat messages`);
    }

    const [message] = fresh;
    const name = state.users.find((user) => user.id === message.userId)?.name ?? message.name;
    const text = message.text.replace(/\s+/g, " ");
    const mentioned = message.mentions?.includes(state.me?.id);

    announce(
        `${name}${mentioned ? " mentioned you" : ""}: ${text.length > 120 ? `${cutWhole(text, 119)}…` : text}`,
    );
}

let typingSent = { where: null, at: 0, conversationId: null };

/** Tell others this person is typing ("chat" or "pi") or stopped (null). Renewed at most every few seconds. */
export function typing(where) {
    const id = store.state.conversationId;

    if (!store.state.server?.chat || id === null) {
        return;
    }

    const now = Date.now();
    const same = typingSent.conversationId === id && typingSent.where === where;

    if (same && (where === null || now - typingSent.at < 3000)) {
        return;
    }

    typingSent = { where, at: now, conversationId: id };
    api(`c/${id}/typing`, { where }).catch(() => {});
}

class ApiError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

/** Call the server's API: a GET without `body`, a POST with one, or `options.method`; `options.signal` stops it. */
export async function api(path, body, options = {}) {
    const init = {
        method: body === undefined && !options.method ? "GET" : (options.method ?? "POST"),
        headers: { "X-Pocket": "1" },
        ...(options.signal ? { signal: options.signal } : {}),
    };

    if (body !== undefined) {
        if (body instanceof Blob) {
            init.body = body;
            init.headers["content-type"] = body.type || "application/octet-stream";
        } else {
            init.body = JSON.stringify(body);
            init.headers["content-type"] = "application/json";
        }
    }

    let response;

    try {
        response = await fetch(`/api/${path}`, init);
    } catch (error) {
        // The browser's own words for a lost network ("Failed to fetch", "Load failed") say nothing to a person.
        if (error?.name === "TypeError") {
            throw new Error("Cannot reach the server. Check the connection and try again.", {
                cause: error,
            });
        }

        throw error;
    }

    const text = await response.text();
    let data;

    try {
        data = text ? JSON.parse(text) : {};
    } catch {
        data = { error: text };
    }

    if (!response.ok) {
        throw new ApiError(response.status, data.error ?? `HTTP ${response.status}`);
    }

    return data;
}

let nextNotice = 1;
/** Each notice's countdown, by id: what is left of it, and its timer while it runs. */
const countdowns = new Map();

/**
 * Show a short notice, and return its id. With `action`, tapping it runs the action as well as dismissing it. It stays longer when it
 * offers something (an Undo) or says what went wrong, and its countdown holds while a pointer or the focus is on it.
 */
export function notify(level, message, action) {
    const id = nextNotice++;
    const life = level === "error" ? 9000 : action ? 7000 : 4500;

    store.set((state) => ({
        notices: [...state.notices, { id, level, message, action, life }].slice(-4),
    }));
    countdowns.set(id, {
        left: life,
        since: Date.now(),
        timer: setTimeout(() => dismiss(id), life),
    });

    return id;
}

/** Hold a notice's countdown (`held`), or let it go on with what was left. */
export function holdNotice(id, held) {
    const countdown = countdowns.get(id);

    if (!countdown || held === (countdown.timer === null)) {
        return;
    }

    if (held) {
        clearTimeout(countdown.timer);
        countdown.timer = null;
        countdown.left -= Date.now() - countdown.since;
    } else {
        countdown.since = Date.now();
        countdown.timer = setTimeout(() => dismiss(id), Math.max(countdown.left, 1000));
    }
}

export function dismiss(id) {
    clearTimeout(countdowns.get(id)?.timer);
    countdowns.delete(id);
    chatNotices.delete(id);
    store.set((state) => ({ notices: state.notices.filter((notice) => notice.id !== id) }));
}

/** Run an action and show its error, if any, as a notice. */
export async function attempt(action) {
    try {
        return await action();
    } catch (error) {
        notify("error", error.message ?? String(error));

        return undefined;
    }
}

/**
 * The unsent words of whoever was signed in: drafts, pastes, the request ids kept with them, notes edits, and answers to Pi's questions. On a browser people
 * share, the next one to sign in must not find them (pi-pocket 62d89658).
 */
function forgetUnsent() {
    try {
        for (const key of Object.keys(localStorage)) {
            if (/^pocket\.(?:draft|pastes|sendRequest|notesDraft|askAnswers)\./.test(key)) {
                localStorage.removeItem(key);
            }
        }
    } catch {
        // Storage this page cannot reach holds nothing to forget.
    }
}

/** End this browser's sign-in, and go to the sign-in page. */
export function signOut() {
    return attempt(async () => {
        // What this browser kept of this person's sessions goes with their sign-in, and nothing saves it again: not a save
        // of this tab still to come, nor one of the other tabs, which hear of it through the storage event.
        deviceCacheStopped = true;

        try {
            localStorage.setItem(SIGNED_OUT_KEY, String(Date.now()));
        } catch {
            // Storage refused: the other tabs find out at their next request.
        }

        await disk.clear().catch(() => {});
        await api("logout", {});
        forgetUnsent();
        location.href = "/";
    });
}

let source;

// ─── Sessions this tab keeps, to show again at once (pi-pocket 6ea6d3e5, 2cf83526) ─────────────────────────────────

/**
 * What the sessions this tab keeps in its memory may take in all, as the length of their JSON: once parsed they take
 * about 1.6 times that, so about 25 MB. The device keeps more (`DEVICE_CHARS`): a session that went from memory loads
 * from there in a moment.
 */
const KEPT_CHARS = 16_000_000;
/**
 * What the sessions this browser keeps on the device (`session-cache.js`, IndexedDB) may take in all, as the length of
 * their JSON: about 100 MB. Shared by every tab of the browser; the sessions used longest ago go first.
 */
const DEVICE_CHARS = 100_000_000;
/**
 * The shape of what the device keeps of a session (`keptRecord`). The web app reloads with new code while the server
 * runs on, so a record saved by older code may be read by newer: one whose shape changes bumps this, and records of
 * another shape are not used.
 */
const KEPT_FORMAT = 1;

/**
 * The views of sessions this tab left, by conversation id, least recently shown first: `{ view, size }`, with `size` as
 * `keptSize` measures it (undefined until the next `trimKept`).
 */
const keptViews = new Map();
/** Each entry's JSON length, measured once: an entry does not change (a new one replaces it). */
const entrySizes = new WeakMap();
let trimming;
/** Sessions kept in memory since the last `settleKept`, to save on the device too. */
const unsaved = new Set();
/** The session whose view the server sent since the tab showed it: not one only kept, which may be old. */
let synced = null;

/**
 * Whether a view can be kept: one this run of the server sent whole (`build`). A light entry (`partial`) would have to
 * come again, and another run of the server may give the same ids to other entries.
 */
function keepable(view) {
    return (
        view.conversation != null &&
        view.build != null &&
        view.build === store.state.server?.build &&
        loadedFrom(view) < view.order.length &&
        ![...view.entries.values()].some((entry) => entry.partial)
    );
}

/** A view as it is kept: its newest entries (one whose earlier messages were all loaded, as Find does, keeps fewer). */
function keptRecord(view) {
    return { view: newestOf(view), size: undefined };
}

/** Keep the view of the session this tab leaves, to show it again at once (`keptView`), here and on the device. */
function keepView(view) {
    const id = view.conversation?.id;

    if (id === undefined) {
        return;
    }

    keptViews.delete(id);

    if (!keepable(view)) {
        return;
    }

    keptViews.set(id, keptRecord(view));
    unsaved.add(id);
    // Measured and saved after the switch has drawn: not in the tap's time. A switch does not put off one already
    // planned, so quick switches one after another still trim what is kept (pi-pocket 70f629a6).
    trimming ??= setTimeout(() => {
        trimming = undefined;
        settleKept();
    }, 500);
}

function settleKept() {
    // Saved first: what goes from memory may stay on the device, which has more room.
    for (const id of unsaved) {
        const kept = keptViews.get(id);

        if (kept !== undefined) {
            void saveToDevice(kept);
        }
    }

    unsaved.clear();
    trimKept();
}

/** Drop the views kept longest without a visit until what is kept fits in `KEPT_CHARS`. */
function trimKept() {
    let total = 0;

    for (const kept of keptViews.values()) {
        kept.size ??= keptSize(kept.view);
        total += kept.size;
    }

    for (const [oldest, kept] of keptViews) {
        if (total <= KEPT_CHARS) {
            break;
        }

        keptViews.delete(oldest);
        total -= kept.size;
    }
}

/** What a kept view takes, as JSON: its entries, its order's ids, and the rest of the view (authors grows with it). */
function keptSize(view) {
    const { entries, order, ...rest } = view;
    let size = order.length * 8 + JSON.stringify(rest).length;

    for (const entry of entries.values()) {
        let each = entrySizes.get(entry);

        if (each === undefined) {
            each = JSON.stringify(entry).length;
            entrySizes.set(entry, each);
        }

        size += each;
    }

    return size;
}

/** Entries a view keeps when it is left: at most this many of the newest, which is still more than it opens with. */
const KEPT_PER_SESSION = 1500;

/** The view with only its newest entries (`KEPT_PER_SESSION`), or as it is when it has no more. */
function newestOf(view) {
    if (view.entries.size <= KEPT_PER_SESSION) {
        return view;
    }

    const entries = new Map();

    for (const id of view.order.slice(-KEPT_PER_SESSION)) {
        const entry = view.entries.get(id);

        if (entry !== undefined) {
            entries.set(id, entry);
        }
    }

    return { ...view, entries };
}

/**
 * Forget every view this tab kept, here and on the device, and keep the one it shows from being kept or named (`build`
 * null, as for a view mixed from two runs): this person's access changed (a role, the sessions shared with them),
 * another person signed in, the server started again, or a session left the list. Until the server answers again, a
 * kept view could show what they may no longer see.
 */
function forgetKept() {
    keptViews.clear();
    unsaved.clear();
    lastSaved = null;
    // A read ahead from the device that is under way keeps nothing it read before this.
    warmedFor = null;
    void disk.clear().catch(() => {});

    const { view } = store.state;

    if (view.build != null) {
        store.set({ view: { ...view, build: null } });
    }
}

/** The view this tab kept of a session, taken out to show (it is kept again when the tab leaves), or an empty one. */
function keptView(id) {
    const kept = keptViews.get(id);

    keptViews.delete(id);
    synced = null;

    return kept?.view ?? emptyView();
}

// ─── Sessions kept on the device ───────────────────────────────────────────────────────────────────────────────────

/** Set at sign-out, in this tab or another: the device keeps nothing more (pi-pocket e4d66262). */
let deviceCacheStopped = false;
const SIGNED_OUT_KEY = "pocket.signedOut";

addEventListener("storage", (event) => {
    if (event.key === SIGNED_OUT_KEY) {
        deviceCacheStopped = true;
    }
});

// The server no longer knows this browser's sign-in (it expired, or the owner took it back): what it kept goes too, as at
// a sign-out. Signing in again loads the page anew.
store.subscribe((state) => {
    if (state.me === null && !deviceCacheStopped) {
        deviceCacheStopped = true;
        keptViews.clear();
        void disk.clear().catch(() => {});
    }
});

/** Whether this browser keeps sessions on the device: the server allows it (`PI_POCKET_SESSION_CACHE`), and it can. */
const onDevice = () =>
    !deviceCacheStopped &&
    store.state.server?.deviceCache === true &&
    typeof indexedDB !== "undefined";

/**
 * Whose sessions these are, and what they may see: a person's id, role, and shared sessions. What the device kept for
 * another, or before this person's rights changed, is not shown.
 */
const ownerOf = (me) => fingerprint(JSON.stringify([me.id, me.role, me.sessions ?? null]));

/** The view the device last saved for the session shown: not saved again unchanged. */
let lastSaved = null;

/** Save a kept session on the device: `kept` as `keptRecord` makes it. A failure keeps nothing there, which is fine. */
async function saveToDevice(kept) {
    const me = store.state.me;

    if (!onDevice() || !me) {
        return;
    }

    kept.size ??= keptSize(kept.view);

    try {
        await disk.save(
            kept.view.conversation.id,
            { format: KEPT_FORMAT, view: kept.view },
            { owner: ownerOf(me), build: kept.view.build, size: kept.size },
            DEVICE_CHARS,
        );
    } catch {
        // Storage full, refused, or closed: the next save tries again.
    }
}

/**
 * Save the session shown, once it settles: a reload, or a tab the system closed in the background, then opens it at once.
 * Only a whole view this run of the server sent, and only when it changed since the last save.
 */
function saveShown() {
    const { view, conversationId } = store.state;

    if (
        !onDevice() ||
        view.conversation?.id !== conversationId ||
        !keepable(view) ||
        lastSaved === view
    ) {
        return;
    }

    lastSaved = view;
    void saveToDevice(keptRecord(view));
}

let savingShown;
let savedFor = null;

// A few seconds after the shown session last changed, and as the page goes to the background, where a phone may close it.
store.subscribe((state) => {
    if (state.view !== savedFor) {
        savedFor = state.view;
        clearTimeout(savingShown);
        savingShown = setTimeout(
            () =>
                typeof requestIdleCallback === "function"
                    ? requestIdleCallback(saveShown, { timeout: 2000 })
                    : saveShown(),
            3000,
        );
    }
});
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
        saveShown();
    } else if (store.state.connection === "closed" || source?.silent?.(1.5)) {
        // Back from the background: a closed connection would wait out its pause, and a stream that missed its ping died
        // there, though it never said so.
        reconnectNow();
    }
});
// A phone back on the network reconnects now, not after the pause that grew while it was off.
addEventListener("online", () => {
    if (store.state.connection === "closed") {
        reconnectNow();
    }
});

/**
 * How long a switch to a session waits for the device's copy before it connects without one: a large session's read
 * on a slow phone takes a few hundred ms (an 8 MB one, some 25 ms on a desktop), while a device that never answers
 * is waited for once (`session-cache.js`).
 */
const DEVICE_WAIT_MS = 400;

/**
 * A session the device kept, as `keptView` gives one from memory, if it is this person's, from this run of the server,
 * and the session still shown: undefined otherwise. The server still checks that the person may see it, and says it is
 * missing if not. A device slow to answer counts as nothing kept, and what it brings after is not used: the server
 * sends the whole view by then.
 */
async function deviceView(id) {
    if (!onDevice() || !store.state.me) {
        return undefined;
    }

    const late = Symbol("late");
    let timer;
    const found = await Promise.race([
        readDevice(id),
        new Promise((resolve) => {
            timer = setTimeout(resolve, DEVICE_WAIT_MS, late);
        }),
    ]);

    clearTimeout(timer);

    return found === late ? undefined : adopt(id, found);
}

/** What the device kept of a session, unchecked (`adopt` checks it): undefined if nothing, or it cannot be read. */
function readDevice(id) {
    return typeof indexedDB === "undefined"
        ? Promise.resolve(undefined)
        : disk.read(id).catch(() => undefined);
}

/** Whether what the device kept of session `id` may be used: this person's, with the same rights, of this run. */
function usable(found, id) {
    const { me, server } = store.state;

    return (
        found !== undefined &&
        onDevice() &&
        me != null &&
        found.record?.format === KEPT_FORMAT &&
        found.info.owner === ownerOf(me) &&
        found.info.build === server?.build &&
        found.record.view?.build === server.build &&
        found.record.view.run === server.build &&
        found.record.view.conversation?.id === id &&
        found.record.view.entries instanceof Map &&
        Array.isArray(found.record.view.order)
    );
}

/**
 * The session each subagent this tab has seen works for, by the subagent's conversation id: from its session's
 * subagents bar, or the subagents board. A subagent is never in the session list; its session is.
 */
const subagentOf = new Map();
let subagentsSeen = null;
let boardSeen = null;

store.subscribe((state) => {
    const { view, boardAgents } = state;

    if (view.subagents !== subagentsSeen) {
        subagentsSeen = view.subagents;

        for (const agent of view.conversation == null ? [] : (view.subagents ?? [])) {
            subagentOf.set(agent.conversationId, view.conversation.id);
        }
    }

    if (boardAgents !== boardSeen) {
        boardSeen = boardAgents;

        for (const agent of boardAgents ?? []) {
            subagentOf.set(agent.conversationId, agent.id);
        }
    }
});

/** Whether the session list has session `id`, or, for a subagent, the session it works for (a subagent's, in turn). */
function listed(id) {
    const { sessions } = store.state;
    const seen = new Set();

    for (let at = id; at !== undefined && !seen.has(at); at = subagentOf.get(at)) {
        if (sessions.some((session) => session.id === at)) {
            return true;
        }

        seen.add(at);
    }

    return false;
}

/**
 * A session the device kept (`readDevice`), as `deviceView` gives it, once it is checked: over an empty view, so a field
 * that newer code added has its first value.
 */
function adopt(id, found) {
    const { conversationId, view, sessionsLoaded } = store.state;

    // Once the list is in, only a session it has, or a subagent of one: one it no longer has is not this person's to see.
    if (
        !usable(found, id) ||
        conversationId !== id ||
        view.conversation != null ||
        (sessionsLoaded && !listed(id))
    ) {
        return undefined;
    }

    keptViews.set(id, { view: { ...emptyView(), ...found.record.view }, size: found.info.size });

    return keptView(id);
}

/** Whose and which run's sessions `warmFromDevice` last read ahead, so it does so once for each. */
let warmedFor = null;

/**
 * Read ahead into memory the sessions the device kept that were used last, as many as memory keeps (`KEPT_CHARS`), one
 * at a time while the page is idle: after a reload, going to one of them shows it at once, as before the reload.
 */
async function warmFromDevice() {
    const { me, server } = store.state;

    if (!onDevice() || !me || !server?.build) {
        return;
    }

    const key = `${server.build}:${ownerOf(me)}`;

    if (warmedFor === key) {
        return;
    }

    warmedFor = key;

    let infos;

    try {
        infos = await disk.list();
    } catch {
        return;
    }

    // The ones used last that fit, then read oldest first: memory drops the one first in its order first.
    const chosen = [];
    let total = 0;

    for (const kept of keptViews.values()) {
        total += kept.size ?? 0;
    }

    // Only sessions the list has: one it no longer has is not this person's to see.
    const listed = new Set(store.state.sessions.map((session) => session.id));

    for (const info of infos
        .filter((each) => listed.has(each.id))
        .sort((a, b) => b.usedAt - a.usedAt)) {
        if (total + info.size > KEPT_CHARS) {
            break;
        }

        chosen.push(info);
        total += info.size;
    }

    const read = [];

    for (const info of chosen.reverse()) {
        await new Promise((resolve) =>
            typeof requestIdleCallback === "function"
                ? requestIdleCallback(resolve, { timeout: 1000 })
                : setTimeout(resolve, 50),
        );

        if (warmedFor !== key) {
            return;
        }

        let found;

        try {
            found = await disk.read(info.id, false);
        } catch {
            return;
        }

        if (usable(found, info.id)) {
            read.push([
                info.id,
                { view: { ...emptyView(), ...found.record.view }, size: found.info.size },
            ]);
        }
    }

    // Forgotten meanwhile (`forgetKept`: a session no longer shared, another person): what was read stays out.
    if (warmedFor !== key || read.length === 0) {
        return;
    }

    // Before what the tab kept itself meanwhile, which is newer; never the one it shows.
    const own = [...keptViews];

    keptViews.clear();

    for (const [id, kept] of read) {
        if (id !== store.state.conversationId) {
            keptViews.set(id, kept);
        }
    }

    for (const [id, kept] of own) {
        keptViews.delete(id);
        keptViews.set(id, kept);
    }

    trimKept();
}

/** Drop what the device kept of one session (the server says it is missing, or it did not go on from what it had). */
function dropFromDevice(id) {
    if (typeof indexedDB !== "undefined") {
        void disk.drop((info) => info.id === id).catch(() => {});
    }
}

/** Drop what the device kept that this server cannot use: another person's, older rights, or another run's. */
function tidyDevice(me, server) {
    if (typeof indexedDB === "undefined") {
        return;
    }

    if (server?.deviceCache !== true || !me) {
        void disk.clear().catch(() => {});

        return;
    }

    const owner = ownerOf(me);

    void disk.drop((info) => info.owner !== owner || info.build !== server.build).catch(() => {});
}

/**
 * What this tab has of the session it shows, for the server (`have` in `/api/events`): the order's ids up to the last
 * one it has, as a fingerprint, and from where on it has their entries. The server checks it (`Room.push`), and then
 * leaves those out of the view it sends. Null with nothing to name.
 */
function haveOf(view) {
    // A light entry (`partial`) is not had: the server sends it whole after it, and would not if it were named.
    if (
        view.conversation?.id !== store.state.conversationId ||
        view.build == null ||
        view.build !== store.state.server?.build ||
        [...view.entries.values()].some((entry) => entry.partial)
    ) {
        return null;
    }

    const from = loadedFrom(view);
    const count = view.order.length;

    return from >= count
        ? null
        : `${from}.${count}.${fingerprint(view.order.join(","))}.${view.build}`;
}

/**
 * Whether a view that goes on from `orderFrom` goes on from what this tab has: the same session, with that much order.
 * A full one goes on from what this tab kept (`have`); an update from the order the tab has, all of it.
 */
function goesOn(view, data) {
    return (
        view.conversation?.id === data.conversation.id &&
        (data.full
            ? view.run === store.state.server?.build && view.order.length >= data.orderFrom
            : view.order.length === data.orderFrom)
    );
}

function applyView(data) {
    // One of a session this tab has left, sent before its connection closed: not the one it shows.
    if (data.conversation.id !== store.state.conversationId) {
        return;
    }

    // A view that goes on from what this tab kept must go on from what it has. If it does not, which should not happen,
    // the session opens again from the start.
    if (data.orderFrom !== undefined && !goesOn(store.state.view, data)) {
        keptViews.delete(data.conversation.id);
        dropFromDevice(data.conversation.id);
        store.set({ view: emptyView() });
        connect();

        return;
    }

    if (data.full) {
        synced = data.conversation.id;
    }

    store.set((state) => ({ view: mergeView(state.view, data), missing: null }));
}

/**
 * Whether the session `id` shows with a view the server sent since the tab showed it: not one this tab or the device
 * kept, which may be old (pi-pocket f8b1fd22).
 */
export const viewSynced = (id) => synced === id && store.state.view.conversation?.id === id;

/**
 * A view after an update from the server: the full view, or what changed since the last one. A full view of the same
 * conversation, as after a reconnect, keeps the entries loaded before (`loadEarlier`): it brings only the newest.
 */
function mergeView(current, data) {
    const same = current.conversation?.id === data.conversation.id;
    const base = data.full || !same ? emptyView() : current;
    const build = store.state.server?.build;
    // Another run of the server may hold other entries under the same ids (another data folder, a restored backup): a
    // full view from it keeps none of the entries the tab had.
    const sameRun = same && current.run === build;

    // Nothing came after what this tab kept (`have`): the same order and Map, as for an update that brings none.
    const nothingNew =
        data.full &&
        same &&
        data.orderFrom === current.order.length &&
        data.order.length === 0 &&
        data.entries.length === 0;
    // Most updates while Pi writes bring no entries: the same Map then, so what is built from it (the transcript's rows)
    // is not built again for each of them.
    const unchanged =
        nothingNew || (!data.full && same && data.entries.length === 0 && !data.order);
    const entries = unchanged
        ? current.entries
        : new Map(data.full && sameRun ? current.entries : base.entries);

    // A light one held from before (the tab left before the whole one came) goes: past the newest rows, the server
    // counts it as sent, so only `loadEarlier` brings it whole, and it asks for what is missing.
    if (data.full && sameRun && !unchanged) {
        for (const [id, entry] of entries) {
            if (entry.partial) {
                entries.delete(id);
            }
        }
    }

    for (const entry of data.entries) {
        // A light one (`partial`) does not replace the whole one this tab has, as after a reconnect: it is sent whole
        // again right after.
        const had = entries.get(entry.id);

        if (entry.partial && had !== undefined && !had.partial) {
            continue;
        }

        entries.set(entry.id, entry);
    }

    // Only the end of the order comes after what this tab kept (`have`): it goes on from `orderFrom`.
    const order = nothingNew
        ? current.order
        : data.order === undefined
          ? base.order
          : data.orderFrom === undefined
            ? data.order
            : current.order.slice(0, data.orderFrom).concat(data.order);

    if (data.order && !nothingNew) {
        const keep = new Set(order);

        for (const id of entries.keys()) {
            if (!keep.has(id)) {
                entries.delete(id);
            }
        }
    }

    return {
        ...base,
        conversation: data.conversation,
        entries,
        order,
        run: data.full ? build : base.run,
        // The run of the server that sent these entries, for what this tab tells the next one it has (`have`). A view
        // this tab forgot (`forgetKept`) stays so: it is neither kept nor named.
        build: !data.full
            ? base.build
            : !sameRun || current.build === build || data.orderFrom !== undefined
              ? build
              : null,
        live: mergeLive(base.live, data.live),
        agent: data.agent,
        stats: data.stats,
        approvals: data.approvals,
        // The server sends these again only when they change: a missing one keeps its last value.
        inbox: data.inbox ?? base.inbox,
        artifacts: data.artifacts ?? base.artifacts,
        subagents: data.subagents ?? base.subagents,
        authors: data.authors ?? base.authors,
        reactions: data.reactions ?? base.reactions,
        pins: data.pins ?? base.pins,
        turns: data.turns ?? base.turns,
        decisions: data.decisions ?? base.decisions,
        schedules: data.schedules ?? base.schedules,
        // No goal is null, which the server sends too: only a missing field keeps the last value.
        goal: data.goal === undefined ? base.goal : data.goal,
        // The session's PR watch, or null: the same.
        watch: data.watch === undefined ? base.watch : data.watch,
        // Why subagents' reports wait (a spend limit), or null when none do: the subagents bar says it.
        subagentsHeld: data.subagentsHeld === undefined ? base.subagentsHeld : data.subagentsHeld,
        // What a Stop held out of the queue: it waits until someone sends it.
        held: data.held ?? base.held,
        // What the folder has checked out: `{ branch }` or `{ detached }`, and null outside a repository.
        branch: data.branch === undefined ? base.branch : data.branch,
    };
}

let reconnecting = false;

/**
 * The live run from an update, whose message may come as what changed (`liveMessage`). One that does not fit what this
 * tab has, which should not happen, keeps the message as it was and connects again for a full view.
 */
function mergeLive(current, live) {
    if (live.generation?.message?.keep === undefined) {
        return live;
    }

    const had = current.generation?.message;
    let message = liveMessage(had, live.generation.message);

    if (message === null) {
        message = had;

        // One batch of events may hold several such updates: connect once.
        if (!reconnecting) {
            reconnecting = true;
            setTimeout(() => {
                reconnecting = false;
                connect();
            });
        }
    }

    return { ...live, generation: { ...live.generation, message } };
}

/** The `moving` marks that a session list has not caught up with yet: it still shows those sessions where they were. */
export function stillMoving(moving, sessions) {
    const next = { ...moving };

    for (const session of sessions) {
        if (next[session.id] === Boolean(session.archived)) {
            delete next[session.id];
        }
    }

    return next;
}

/** Who hears extensions' events: `extension-ui.js`, which imports this module and so cannot be imported here. */
const extensionListeners = new Set();

/** Hear the events extension modules send their browser modules: `{ module, event, data }`. */
export function onExtensionEvent(listener) {
    extensionListeners.add(listener);

    return () => extensionListeners.delete(listener);
}

/** What the server sends, by event name. Both transports deliver the same events. */
const handlers = {
    hello: (data) => {
        const state = store.state;

        // A server that started again may give the same ids to other entries; and this person's rights may have changed
        // (a role, the sessions shared with them), or another person signed in: what this tab kept goes, and the view it
        // shows is not kept when it leaves.
        if (
            (state.server != null && data.server?.build !== state.server.build) ||
            (state.me && ownerOf(state.me) !== ownerOf(data.user))
        ) {
            forgetKept();
        }

        tidyDevice(data.user, data.server);
        store.set({
            me: data.user,
            users: data.users,
            folderFavorites: data.folderFavorites ?? [],
            models: data.models,
            guard: data.guard,
            server: data.server,
            // Every theme folder (`theme.js`): an older server lists none.
            themeList: Array.isArray(data.themes) ? data.themes : [],
            // This connection's id, which peek lists name (`peeks.js`). `GET /api/me` answers without one.
            ...(data.connection === undefined ? {} : { streamId: data.connection }),
        });
        // The sessions used last, from the device into memory, once the page settles: after a reload they open at once.
        setTimeout(() => void warmFromDevice(), 1500);
    },
    sessions: (sessions) => {
        const before = store.state.sessions;

        // A session gone from the list (deleted, or no longer shared with this person): nothing kept stays, its
        // subagents' views included, and the view shown is not kept when the tab leaves it, though the list may come
        // before the server says it is missing (a reconnect) (pi-pocket 3cabe340).
        if (sessions !== before) {
            const listed = new Set(sessions.map((session) => session.id));

            if (before.some((each) => !listed.has(each.id))) {
                forgetKept();
            }
        }

        store.set((state) => ({
            sessions,
            sessionsLoaded: true,
            moving: stillMoving(state.moving, sessions),
        }));
    },
    "folder-favorites": (folderFavorites) => store.set({ folderFavorites }),
    models: (models) => store.set({ models }),
    // A theme folder came, went, or changed (`theme.js` loads its new version).
    themes: (themeList) => store.set({ themeList }),
    // Every subagent in every session, while this tab shows the subagents board (`subagents-board.js`).
    subagents: (agents) => store.state.board === "subagents" && store.set({ boardAgents: agents }),
    view: applyView,
    chat: applyChat,
    presence: (data) =>
        data.conversationId === store.state.conversationId && store.set({ presence: data.people }),
    notes: (data) =>
        data.conversationId === store.state.conversationId &&
        store.set({ notes: { text: data.text, rev: data.rev, by: data.by, at: data.at } }),
    browser: (data) =>
        data.conversationId === store.state.conversationId && store.set({ browser: data }),
    // Pi shows an artifact it published (`artifact-panel.js`).
    "artifact-open": (data) =>
        void import("./artifact-panel.js").then(({ showArtifact }) => showArtifact(data)),
    // Another session as its peek tile shows it (`peeks.js`): kept after it scrolls away, as the tile's last look.
    peek: (data) =>
        store.set((state) => ({ peeks: { ...state.peeks, [data.conversationId]: data } })),
    users: (users) => store.set({ users }),
    // Pi's lessons changed somewhere: a Memory sheet or menu that shows them fetches them again (`sheets/memory.js`).
    memory: () => store.set((state) => ({ memoryRev: (state.memoryRev ?? 0) + 1 })),
    // Not this person's to see (any more), or gone: nothing of it stays in this tab, kept or shown.
    missing: (data) => {
        keptViews.delete(data.conversationId);
        dropFromDevice(data.conversationId);
        store.set((state) => ({
            // Said of a session this tab has since left, it is not what the tab shows.
            ...(state.conversationId === data.conversationId ? { missing: data.message } : {}),
            ...(state.view.conversation?.id === data.conversationId ? { view: emptyView() } : {}),
        }));
    },
    // An event an extension module sent its browser module (`extension-ui.js`).
    ext: (data) => {
        for (const listener of extensionListeners) {
            listener(data);
        }
    },
    // A notice may link to a conversation, such as a mention elsewhere: tapping it goes there.
    notice: (data) => {
        const id = notify(
            data.level,
            data.message,
            data.link
                ? () =>
                      navigate(data.link.conversationId, {
                          sheet: data.link.sheet ? { type: data.link.sheet } : null,
                      })
                : undefined,
        );

        // A mention's: reading that chat takes it down.
        if (data.link?.sheet === "chat") {
            chatNotices.set(id, data.link.conversationId);
        }
    },
    auth: (data) => handleAuth(data),
    closing: () => store.set({ connection: "closed" }),
    reload: () => {
        // A web file changed on the server. Message drafts live in localStorage and survive the reload; an unsaved notes
        // draft, attachments not yet sent, and an open provider sign-in do not.
        setTimeout(() => location.reload(), 150);
    },
};

/**
 * What this code understands of the server's updates, sent with each connection. 2: it keeps the queue when an update
 * leaves it out. 3: it takes the message being written as what changed (`mergeLive`). 4: a full view brings only the
 * entries of the newest rows, and it loads earlier ones as it shows them (`loadEarlier`). 5: those entries come light
 * (`partial`) at first, whole in the update after. 6: it names what it kept of the session it opens (`have`), and takes a
 * view that leaves that out (`orderFrom`). The server sends a tab below 3 the whole message with each update, and one
 * whose code names none (as a tab asleep through an update keeps) the queue too.
 */
const PROTOCOL = 6;
const TRANSPORT_KEY = "pocket.transport";
const local = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/.test(location.hostname);
/** After an event stream stalls on this address, poll for a day, then try the stream again: one slow start is not forever. */
const POLL_FOR_MS = 24 * 60 * 60_000;

const pollHere = () => {
    const saved = localStorage.getItem(TRANSPORT_KEY) ?? "";

    // Saved before the choice had a time: a choice made now.
    if (saved === "poll") {
        localStorage.setItem(TRANSPORT_KEY, `poll:${Date.now()}`);
    }

    const [mode, at] = (localStorage.getItem(TRANSPORT_KEY) ?? "").split(":");

    return mode === "poll" && Date.now() - Number(at) < POLL_FOR_MS;
};

/**
 * A new stream hears the server's first ping at once. One that hears nothing at all for this long (times the tries in a
 * row) is stuck before it began, as on a half-open connection: it is made again.
 */
const FIRST_DATA_MS = 10_000;

/** Event stream reconnects in a row that the browser gave up on, for the pause before the next one. */
let streamRetries = 0;
/** The server's ping period, from the last stream that heard a ping: a new stream is watched from its start. */
let pingPeriod = 0;
/** Streams in a row on this page that went quiet after a whole first batch and at most one ping (`streamEvents`). */
let quietStreams = 0;

const connected = () => store.state.connection !== "open" && store.set({ connection: "open" });

/** Connect again at once, with the pauses between tries starting over; not for a tab that is signed out. */
function reconnectNow() {
    if (!store.state.me) {
        return;
    }

    streamRetries = 0;
    connect();
}

export function connect() {
    source?.close();
    store.set({ connection: "connecting" });
    source = pollHere() && !local ? pollEvents() : streamEvents(eventsQuery());
}

/** What a new connection asks for: this tab, what its code understands, the session it shows, and what it kept of it. */
function eventsQuery() {
    const id = store.state.conversationId;
    const have = id === null ? null : haveOf(store.state.view);
    const shows = id === null ? "" : `&c=${id}`;
    const kept = have === null ? "" : `&have=${have}`;

    return `tab=${encodeURIComponent(TAB)}&p=${PROTOCOL}${shows}${kept}`;
}

// A page kept for Back and Forward stays alive, frozen, and so would its stream: each holds one of the few connections a
// browser makes to a server, and after a handful nothing else loads. It closes on leaving and reconnects on return.
addEventListener("pagehide", () => {
    source?.close();
    source = null;
});
addEventListener("pageshow", (event) => {
    if (event.persisted) {
        connect();
    }
});

/** Server-sent events: one long response the server writes to as things change. */
function streamEvents(query) {
    const events = new EventSource(`/api/events?${query}`);
    /** The first batch arrived whole: the session's view, or the session list when no session is open. */
    let settled = false;
    const settles = query.includes("&c=") ? ["view", "missing"] : ["sessions"];
    /** When this stream last said anything, and how often the server pings it: unknown until a first ping. */
    let heardAt = Date.now();
    let pingMs = pingPeriod;
    let pings = 0;
    let heardAny = false;
    let watchdog;
    const connection = {
        close() {
            clearTimeout(fallback);
            clearTimeout(firstData);
            clearInterval(watchdog);
            events.close();
        },
        /** No error comes when a stream goes half-open or the phone suspended the page: only a missed ping shows it. */
        silent: (missed) => pingMs > 0 && Date.now() - heardAt > pingMs * missed,
    };
    // Some tunnels hold the stream back. A Cloudflare quick tunnel passes it on in 64 KiB blocks and keeps the rest, so
    // a long session's first view can stop partway after its small first events got through. The stream counts as
    // working only once that first batch is whole; otherwise poll instead, and remember that for this address.
    const fallback = local
        ? undefined
        : setTimeout(() => {
              if (settled || source !== connection) {
                  return;
              }

              localStorage.setItem(TRANSPORT_KEY, `poll:${Date.now()}`);
              connect();
          }, 6000);
    // Away from this computer the fallback above polls first; here, or with a fallback that has nothing to do, a
    // stream that never hears its first ping must not leave the tab at "connecting".
    const firstData = setTimeout(
        () => {
            if (heardAny || source !== connection) {
                return;
            }

            streamRetries++;
            connect();
        },
        Math.min(60_000, FIRST_DATA_MS * (streamRetries + 1)),
    );

    // A stream that dies before its first ping (a phone locked within one period) is watched too.
    const watch = () => {
        watchdog = setInterval(() => {
            if (source === connection && connection.silent(2.5)) {
                // A whole first batch, then no ping after the first: the path holds small events back (a tunnel, an
                // older server), so a new stream would go quiet too. Poll instead, as the first-batch fallback does,
                // but only the second time in a row: one can be a healthy path cut off (a network change, a lock).
                if (!local && settled && pings <= 1 && ++quietStreams >= 2) {
                    localStorage.setItem(TRANSPORT_KEY, `poll:${Date.now()}`);
                }

                connect();
            }
        }, pingMs);
    };

    if (pingMs > 0) {
        watch();
    }

    events.addEventListener("ping", (event) => {
        const every = Number(JSON.parse(event.data).every);

        if (every > 0 && every !== pingMs) {
            pingMs = pingPeriod = every;
            clearInterval(watchdog);
            watch();
        }

        pings++;
        heardAny = true;

        if (pings > 1) {
            quietStreams = 0;
        }

        heardAt = Date.now();
    });

    for (const [name, handler] of Object.entries(handlers)) {
        events.addEventListener(name, (event) => {
            heardAt = Date.now();
            heardAny = true;

            if (source !== connection) {
                return;
            }

            if (settles.includes(name)) {
                settled = true;
            }

            handler(JSON.parse(event.data));
        });
    }

    events.onopen = () => {
        if (source !== connection) {
            return;
        }

        streamRetries = 0;
        connected();
    };

    events.onerror = async () => {
        if (source !== connection) {
            return;
        }

        store.set({ connection: "closed" });

        // EventSource retries by itself after a network error; a 401 needs a sign-in instead.
        try {
            await api("me");
        } catch (error) {
            if (error.status === 401) {
                connection.close();
                store.set({ me: null });

                return;
            }
        }

        // It gives up for good when a retry gets an answer other than 200, such as a tunnel's 502 while the server
        // restarts. Start a new stream after a pause that grows with each try.
        if (events.readyState === EventSource.CLOSED && source === connection) {
            // A stream that failed was not held back: no reason to switch this address to polling.
            clearTimeout(fallback);
            streamRetries++;
            setTimeout(
                () => source === connection && connect(),
                Math.min(10_000, 1000 * streamRetries),
            );
        }
    };

    return connection;
}

/** A first poll waits for its session's first view to be built, which can take long on a large session. */
const FIRST_POLL_MS = 60_000;
/** A poll that hears nothing past its hold, and a margin for a slow link, hangs on a half-open connection. */
const pollStallMs = (hold) => hold * 1.5 + 2000;

/** Read a poll's answer, with `progress` called as each part of it comes. */
async function readJson(response, progress) {
    const reader = response.body.getReader();
    const parts = [];

    for (;;) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        parts.push(value);
        progress();
    }

    return JSON.parse(await new Blob(parts).text());
}

/** Long polling: each request waits for events and returns them; the next one acknowledges what arrived. */
function pollEvents() {
    let session = null;
    let ack = 0;
    /** How long the server holds a poll with nothing to say: it says so in each answer. */
    let hold = 25_000;
    let stopped = false;
    let request = null;
    const connection = {
        close() {
            stopped = true;
            request?.abort();

            if (session) {
                fetch(`/api/poll?session=${session}&close=1`, { keepalive: true }).catch(() => {});
            }
        },
    };

    (async () => {
        let failures = 0;

        while (!stopped) {
            request = new AbortController();
            // A request that hears nothing for too long is given up and asked again: the next one, on a new
            // connection, gets what this one would have brought, as it acknowledges no more.
            let stall;

            const quiet = (ms) => {
                clearTimeout(stall);
                const asking = request;

                stall = setTimeout(() => asking.abort(), ms);
            };

            // Until its headers come, the server may build a whole first view (a session it no longer knows), which a
            // retry would start again: each try in a row waits twice as long.
            quiet(
                (session === null ? FIRST_POLL_MS : pollStallMs(hold)) * 2 ** Math.min(failures, 4),
            );

            try {
                // A poll the server no longer knows (it started again, or this tab fell far behind) attaches afresh: it
                // names what the tab has now.
                const response = await fetch(
                    `/api/poll?${eventsQuery()}${session ? `&session=${session}&ack=${ack}` : ""}`,
                    { signal: request.signal, cache: "no-store" },
                );

                if (response.status === 401) {
                    clearTimeout(stall);
                    stopped = true;
                    store.set({ me: null });

                    return;
                }

                if (!response.ok) {
                    throw new Error(`HTTP ${response.status}`);
                }

                quiet(pollStallMs(hold));
                const data = await readJson(response, () => quiet(pollStallMs(hold)));

                clearTimeout(stall);

                if (stopped || source !== connection) {
                    return;
                }

                if (data.hold > 0) {
                    hold = data.hold;
                }

                if (data.session !== session) {
                    // A new session (first poll, or the server restarted): it starts with hello and a full view.
                    session = data.session;
                    ack = 0;
                }

                failures = 0;
                connected();

                for (const item of data.events) {
                    if (item.seq <= ack) {
                        continue;
                    }

                    ack = item.seq;
                    handlers[item.event]?.(item.data);
                }
            } catch {
                clearTimeout(stall);

                if (stopped) {
                    return;
                }

                failures++;

                if (store.state.connection === "open") {
                    store.set({ connection: "closed" });
                }

                await new Promise((resolve) =>
                    setTimeout(resolve, Math.min(10_000, 1000 * failures)),
                );
            }
        }
    })();

    return connection;
}

/** Sign-ins that ended, or whose dialog was closed here: what the server still says about them shows nothing. */
const endedSignIns = new Set();

/** The dialog of a sign-in (`AuthDialog`), as the server's words about it come. */
function handleAuth(data) {
    if (endedSignIns.has(data.flowId)) {
        return;
    }

    if (data.step === "done") {
        endedSignIns.add(data.flowId);
    }

    store.set((state) => {
        const flow =
            state.auth?.flowId === data.flowId
                ? state.auth
                : {
                      flowId: data.flowId,
                      providerId: data.providerId,
                      // Its id when the server sends no name (one not restarted since an update).
                      providerName: data.providerName ?? data.providerId,
                      events: [],
                      prompt: null,
                      done: null,
                  };

        if (data.step === "prompt") {
            return { auth: { ...flow, prompt: { id: data.promptId, ...data.prompt } } };
        }

        if (data.step === "prompt-closed") {
            return { auth: flow.prompt?.id === data.promptId ? { ...flow, prompt: null } : flow };
        }

        if (data.step === "event") {
            return { auth: { ...flow, events: [...flow.events, data.event] } };
        }

        if (data.step === "done") {
            if (data.ok) {
                notify("info", `Signed in to ${data.providerName ?? data.providerId}.`);
            }

            return { auth: data.ok ? null : { ...flow, prompt: null, done: data } };
        }

        return {};
    });
}

/**
 * A sign-in's question was answered, and the server took the answer. The server's next words may have come first (the
 * next question, or the end, which closes the dialog or shows why it failed): the dialog waits for the provider only
 * while it still shows that sign-in asking that question.
 */
export function signInAnswered(flowId, promptId) {
    store.set((state) =>
        state.auth?.flowId === flowId && state.auth.prompt?.id === promptId
            ? { auth: { ...state.auth, prompt: null } }
            : {},
    );
}

/** A sign-in's dialog was closed: it stays closed, whatever the server still says about that sign-in. */
export function closeSignIn(flowId) {
    endedSignIns.add(flowId);
    store.set((state) => (state.auth?.flowId === flowId ? { auth: null } : {}));
}

export function navigate(conversationId, { replace = false, sheet = null, back = false } = {}) {
    const path = conversationId === null ? "/" : `/s/${conversationId}`;

    if (location.pathname !== path || store.state.conversationId !== conversationId) {
        if (back) {
            popRoute(path);
        } else {
            pushRoute(path, { replace });
        }
    }

    // The subagents board and extensions' pages show in the conversation's place: going to one, even the one under it,
    // closes them.
    if (store.state.board || store.state.page || store.state.tool) {
        store.set({ board: false, boardAgents: null, page: null, tool: null });
    }

    // Its row tapped again counts too.
    opened(conversationId);

    if (store.state.conversationId === conversationId && source) {
        if (sheet) {
            openSheet(sheet);
        }

        return;
    }

    keepView(store.state.view);
    store.set((state) => ({
        conversationId,
        view: conversationId === null ? emptyView() : keptView(conversationId),
        ...peopleFor(conversationId),
        browser: null,
        history: null,
        transcriptFrom: null,
        missing: null,
        drawer: false,
        ...sheetChange(sheet, state),
    }));
    showKept(conversationId);
}

/**
 * Go up to the session this one belongs to (a subagent's parent). Opened over it, back to its entry, as a swipe back
 * goes; reached another way (the list, a notification), in this route's place. Either way no entry of this route stays
 * above the parent's, for back to open again (pi-pocket 13a69ee2).
 */
export function navigateUp(conversationId) {
    navigate(
        conversationId,
        routeUnder() === `/s/${conversationId}` ? { back: true } : { replace: true },
    );
}

/** The number of the last session gone to, so a read of the device that comes late does not show an older one. */
let going = 0;

/**
 * Connect to the session gone to: kept in memory, it shows already; otherwise the device may have it, which a moment's
 * read brings, and the server then sends only what came since.
 */
function showKept(id) {
    const turn = ++going;

    if (id === null || store.state.view.conversation != null || !onDevice()) {
        connect();

        return;
    }

    void deviceView(id).then((found) => {
        if (turn !== going) {
            return;
        }

        if (found !== undefined) {
            store.set({ view: found });
        }

        connect();
    });
}

// Back or forward to another route. Back that only closes a layer (a sheet, a panel) is back.js's.
onRoute(() => {
    const id = routeConversation();

    if (id !== store.state.conversationId) {
        opened(id);
        keepView(store.state.view);
        store.set({
            conversationId: id,
            view: id === null ? emptyView() : keptView(id),
            ...peopleFor(id),
            browser: null,
            history: null,
            transcriptFrom: null,
            missing: null,
            sheet: null,
            drawer: false,
        });
        showKept(id);
    }
});

export async function start() {
    try {
        // The session the page opens on, from the device, read while the server answers who this is: then checked.
        const id = store.state.conversationId;
        const onDisk = id === null ? undefined : readDevice(id);
        const hello = await api("me");

        store.set({
            me: hello.user,
            users: hello.users,
            models: hello.models,
            guard: hello.guard,
            server: hello.server,
            themeList: Array.isArray(hello.themes) ? hello.themes : [],
        });

        if (onDisk !== undefined && store.state.view.conversation == null) {
            const found = adopt(id, await onDisk);

            if (found !== undefined) {
                store.set({ view: found });
            }
        }

        connect();
    } catch (error) {
        store.set({ me: error.status === 401 ? null : undefined });

        if (error.status !== 401) {
            notify("error", `Server unreachable: ${error.message}`);
            setTimeout(start, 3000);
        }
    }
}

// ─── Commands ───────────────────────────────────────────────────────────

const current = () => store.state.conversationId;

export const actions = {
    /** `inlineFiles`: the files the message mentions with @ go along with it. */
    /** `requestId`: the same one again finds the first send of a message whose answer was lost (composer.js). */
    submit: (text, attachments, mode, inlineFiles = false, requestId = uid()) =>
        api(`c/${current()}/submit`, {
            text,
            attachments,
            mode,
            requestId,
            ...(inlineFiles ? { inlineFiles } : {}),
        }),
    /** Run a command in the session's folder (`!`); `context: false` keeps it from Pi (`!!`). */
    shell: (command, context, requestId = uid()) =>
        api(`c/${current()}/shell`, { command, context, requestId }),
    stopShell: (taskId) => api(`c/${current()}/shell/${taskId}/stop`, {}),
    /** Run an extension's command; sending the same request id again finds the first run. */
    extensionCommand: (commandId, args, requestId = uid()) =>
        api(`c/${current()}/extension-commands`, { commandId, args, requestId }),
    /** A file or folder for the viewer. */
    view: (path) => api(`c/${current()}/view?path=${encodeURIComponent(path)}`),
    /** What changed in the session's folder: git's uncommitted changes, and Pi's edits. */
    changes: (id = current()) => api(`c/${id}/changes`),
    branches: () => api(`c/${current()}/branches`),
    switchBranch: (target) => api(`c/${current()}/branch`, target),
    /** Undo the uncommitted changes to one file. */
    revert: (path) => api(`c/${current()}/changes/revert`, { path }),
    abort: () => api(`c/${current()}/abort`, {}),
    chat: (text, quote) =>
        api(`c/${current()}/chat`, {
            text,
            requestId: uid(),
            ...(quote ? { quote: { entryId: quote.entryId } } : {}),
        }),
    react: (entryId, emoji) => api(`c/${current()}/react`, { entryId, emoji }),
    pin: (target) => api(`c/${current()}/pin`, target),
    saveNotes: (text, rev) => api(`c/${current()}/notes`, { text, rev }),
    turns: (action, to) => api(`c/${current()}/turns`, { action, ...(to ? { to } : {}) }),
    setAccess: (userId, patch) => api(`users/${encodeURIComponent(userId)}`, patch),
    withdraw: (submissionId) => api(`c/${current()}/withdraw`, { submissionId }),
    /** What a Stop held: send them all, or drop one or take it back into the box, by its key. */
    sendHeld: () => api(`c/${current()}/held`, { action: "send" }),
    dropHeld: (key) => api(`c/${current()}/held`, { action: "drop", key }),
    editHeld: (key, id = current()) => api(`c/${id}/held`, { action: "edit", key }),
    configure: (change) => api(`c/${current()}/configure`, change),
    /** The owner's model and thinking level for new sessions, `{ provider, modelId, thinkingLevel }`; null clears it. */
    setDefaultModel: (choice) => api("settings", { defaultModel: choice }),
    compact: (instructions) => api(`c/${current()}/compact`, { instructions }),
    reset: (note) => api(`c/${current()}/reset`, { note }),
    setInstructions: (text) => api(`c/${current()}/instructions`, { text }),
    /** A new session with this one's history through `entryId`. */
    fork: (entryId, { worktree = false } = {}) =>
        api(`c/${current()}/fork`, { entryId, ...(worktree ? { worktree } : {}) }),
    /** Send a message to Pi again in a fork that ends just before it: `{ text }` edits it, `{ model }` picks another model. */
    resend: (entryId, change = {}) => api(`c/${current()}/resend`, { entryId, ...change }),
    prompts: () => api(`c/${current()}/prompts`),
    trust: () => api(`c/${current()}/trust`),
    /** `trust`, `trust-parent`, or `distrust`, as Pi's `/trust` offers them. */
    setTrust: (choice) => api(`c/${current()}/trust`, { choice }),
    /** Pi's sessions from the terminal on this machine; one of them to look at; and one continued as a new session. */
    piSessions: (query = "") =>
        api(query === "" ? "pi-sessions" : `pi-sessions?q=${encodeURIComponent(query)}`),
    piSession: (path) => api(`pi-sessions/preview?path=${encodeURIComponent(path)}`),
    continuePiSession: (path) => api("pi-sessions/continue", { path }),
    /** `when` says when, then what Pi gets: `in 2h check the deploy`. Clock times are this device's. */
    schedule: (when) =>
        api(`c/${current()}/schedules`, {
            when,
            zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        }),
    cancelSchedule: (id) => api(`c/${current()}/schedules/${encodeURIComponent(id)}/cancel`, {}),
    /** Send a scheduled message now, without moving its next time; and what came of its latest runs. */
    resumeSchedule: (id) => api(`c/${current()}/schedules/${encodeURIComponent(id)}/resume`, {}),
    runSchedule: (id) => api(`c/${current()}/schedules/${encodeURIComponent(id)}/run`, {}),
    scheduleRuns: () => api(`c/${current()}/schedules/runs`),
    setGoal: (command) => api(`c/${current()}/goal`, { command }),
    removeWorktree: (force) => api(`c/${current()}/worktree`, { remove: true, force }),
    clearGoal: () => api(`c/${current()}/goal`, { clear: true }),
    /** Watch the session's pull request: its branch's, or `pr` (a number or address). */
    watchPr: (pr) => api(`c/${current()}/watch`, pr ? { pr } : {}),
    unwatchPr: () => api(`c/${current()}/watch`, { stop: true }),
    /** `always`: noid keeps a rule, so this bot's calls of this tool stop asking. A question (`ask`) has `values`. */
    approve: (id, allow, always = false, values = undefined) =>
        api(`approvals/${encodeURIComponent(id)}`, {
            allow,
            ...(always ? { always } : {}),
            ...(values ? { values } : {}),
        }),
    /** noid: make a bot (its session is made with it), or change one. */
    createBot: (bot) => api("bots", bot),
    updateBot: (id, bot) => api(`bots/${id}`, bot),
    /** `worktree`: the session works in a git worktree of its own, made from the folder. */
    createSession: (cwd, { worktree = false } = {}) =>
        api("sessions", { cwd, ...(worktree ? { worktree } : {}) }),
    updateSession: (id, patch) => api(`sessions/${id}`, patch),
    upload: (file) => api(`c/${current()}/upload?name=${encodeURIComponent(file.name)}`, file),
    fullEntry: (entryId) => api(`c/${current()}/entry/${entryId}`),
    history: (before) => api(`c/${current()}/history?before=${before}`),
    context: (before, query) => api(`c/${current()}/context?before=${before}&${query}`),
};

/**
 * Where the entries this tab has begin in the session's order: a view brings only the newest (protocol 4), and earlier
 * ones come as they are shown (`loadEarlier`). 0 when it has all of them.
 */
export function loadedFrom(view) {
    let at = view.order.length;

    while (at > 0 && view.entries.has(view.order[at - 1])) {
        at--;
    }

    return at;
}

/**
 * Whether the transcript can draw an entry: it is in the unbroken run of entries at the end of the order. An entry kept
 * from before a gap (a reconnect after many new rows, or a compaction) is held but not drawn.
 */
export function isLoaded(view, entryId) {
    const at = view.order.indexOf(entryId);

    return at !== -1 && at >= loadedFrom(view);
}

/** One request for earlier entries at a time, per conversation: its promise, which later callers share. */
let loading = null;

/**
 * Load entries of the active context before the ones this tab has: `rows` rows more (with their turn), back to the entry
 * `from`, or all of them with neither. Resolves once they are in the view; a view of another conversation by then, or a
 * new order without them (a compaction), takes nothing.
 */
export function loadEarlier({ rows, from } = {}) {
    const { view } = store.state;
    const conversationId = view.conversation?.id;
    const start = loadedFrom(view);

    if (conversationId === undefined || start === 0) {
        return Promise.resolve();
    }

    if (from !== undefined && isLoaded(view, from)) {
        return Promise.resolve();
    }

    if (loading?.conversationId === conversationId) {
        // One under way may not reach far enough: then this one asks again for the rest.
        return loading.promise.then(() => loadEarlier({ rows, from }));
    }

    const before = view.order[start];
    const query = from !== undefined ? `from=${from}` : rows !== undefined ? `rows=${rows}` : "";
    const promise = actions
        .context(before, query)
        .then((earlier) =>
            store.set((state) => {
                if (
                    state.view.conversation?.id !== conversationId ||
                    !state.view.order.includes(before)
                ) {
                    return {};
                }

                const keep = new Set(state.view.order);
                const entries = new Map();

                for (const entry of earlier) {
                    if (keep.has(entry.id)) {
                        entries.set(entry.id, entry);
                    }
                }

                // What the tab has wins, except a light one (`partial`): the one loaded is whole.
                for (const [id, entry] of state.view.entries) {
                    if (!entry.partial || !entries.has(id)) {
                        entries.set(id, entry);
                    }
                }

                return { view: { ...state.view, entries } };
            }),
        )
        .finally(() => {
            if (loading?.promise === promise) {
                loading = null;
            }
        });

    loading = { conversationId, promise };

    return promise;
}

/** Entries that show as transcript rows. Tool results show inside their call's card instead. */
export const isRow = (entry) =>
    ["user", "assistant", "compaction", "reset", "shell", "command", "note", "fromPi"].includes(
        entry.kind,
    );

/**
 * Show the transcript from this entry down when it is above the rows shown now, as for a jump to a pinned or quoted
 * message. Compares places in the transcript, not ids: after a compaction, the summary comes first with the newest id.
 */
export function revealEntry(entryId) {
    const { view, transcriptFrom } = store.state;

    if (transcriptFrom === null) {
        return;
    }

    const ids = view.order.filter((id) => {
        const entry = view.entries.get(id);

        return entry !== undefined && isRow(entry);
    });
    const at = ids.indexOf(entryId);
    const from = ids.indexOf(transcriptFrom);

    if (at !== -1 && (from === -1 || at < from)) {
        store.set({ transcriptFrom: entryId });
    }
}

// ─── The People panel ──────────────────────────────────────────────────────────────

const PEOPLE_KEY = "pocket.people";
/** Wide enough for the session list, the conversation, and a panel beside it: where the Browser panel docks too. */
const PEOPLE_DOCK = matchMedia("(min-width: 1100px)");

/**
 * Panels (People, Browser, Files) dock beside the conversation now; narrower, the Browser panel and the Files tile cover
 * the screen, and back closes them. A change re-renders (below).
 */
export const panelsBeside = () => PEOPLE_DOCK.matches;

/** The People panel shows beside the conversation now. */
export function peopleDocked(state = store.state) {
    return (
        state.peopleOpen &&
        PEOPLE_DOCK.matches &&
        Boolean(state.server?.chat) &&
        state.conversationId !== null &&
        !state.missing
    );
}

/**
 * What showing a sheet changes. On wide screens the chat docks beside the conversation instead, as the People panel, and
 * takes the Browser panel's place: both beside the conversation leave it too narrow.
 */
function sheetChange(sheet, state) {
    // Running now was a sheet; it is a board in the conversation's place now, wherever an old caller asks for it.
    if (sheet?.type === "running") {
        return { sheet: null, board: "running", boardAgents: null, page: null };
    }

    if (sheet?.type !== "chat" || !PEOPLE_DOCK.matches) {
        return { sheet };
    }

    sessionStorage.setItem(PEOPLE_KEY, "1");
    sessionStorage.removeItem("pocket.browser");
    sessionStorage.removeItem("pocket.files");
    sessionStorage.removeItem("noid.artifact");

    return {
        sheet: null,
        peopleOpen: true,
        browserOpen: false,
        filesOpen: false,
        artifactOpen: null,
        peopleAsk: {
            tab: sheet.tab ?? null,
            highlight: sheet.highlight ?? null,
            n: state.peopleAsk.n + 1,
        },
    };
}

/**
 * The Files tile shows now: asked for, in a conversation, for someone who can steer, and not in the Browser panel's
 * place (one panel at a time). `App` draws it by this, and `openFile` opens files in it by this.
 */
export function filesShown(state = store.state) {
    // `browserAvailable()` (browser.js), which imports this module.
    const browsing =
        state.browserOpen && state.server?.extensions?.includes("pocket-browser") === true;

    return (
        state.filesOpen &&
        state.conversationId !== null &&
        !state.missing &&
        state.me?.role !== "viewer" &&
        !browsing
    );
}

/** Hide the People panel. Showing it is `openSheet({ type: "chat" })`, which docks it on wide screens. */
export function closePeople() {
    sessionStorage.removeItem(PEOPLE_KEY);

    // Its active border goes to the conversation, not nowhere.
    if (document.documentElement.dataset.focus === "people-panel") {
        document.documentElement.dataset.focus = "pane";
    }

    store.set({ peopleOpen: false });
}

let chatLogs = 0;

/** A chat log is on screen, as the People sheet's or panel's Chat tab: call when it shows, and what it returns when it goes. */
export function chatLogShown() {
    chatLogs++;

    return () => {
        chatLogs--;
    };
}

// A window widened with the chat open as a sheet docks it. One narrowed hides the panel until it is wide again.
PEOPLE_DOCK.addEventListener("change", () => {
    const { sheet } = store.state;

    if (PEOPLE_DOCK.matches && sheet?.type === "chat") {
        openSheet(sheet);
    } else {
        store.set({});
    }
});

/**
 * noid: the sheets that are pages of Settings, by the page's id: opened from anywhere (the launcher, a command, a link
 * in another sheet), Settings opens at that page, so each lives in one place. With more than its type (a tab to show),
 * a sheet opens as itself.
 */
const SETTINGS_PAGES = {
    appearance: "appearance",
    name: "name",
    notifications: "notifications",
    shortcuts: "shortcuts",
    providers: "providers",
    "auto-review": "auto-review",
    spend: "spend",
    people: "people",
    hooks: "hooks",
    extensions: "extensions",
};

function settingsPageOf(sheet) {
    if (sheet?.type === "model" && sheet.forDefault === true) {
        return "default-model";
    }

    return sheet && Object.keys(sheet).length === 1 && Object.hasOwn(SETTINGS_PAGES, sheet.type)
        ? SETTINGS_PAGES[sheet.type]
        : undefined;
}

export function openSheet(sheet) {
    const page = settingsPageOf(sheet);

    if (page !== undefined) {
        openSettings(page);

        return;
    }

    store.set((state) => ({ ...sheetChange(sheet, state), drawer: false }));
}

/**
 * Put text into the message box to Pi (after what is there: on a new paragraph, or with `inline`, after a space), and
 * files to attach, and close any sheet so it shows.
 */
export function insertIntoComposer(text, files = [], { inline = false } = {}) {
    store.set((state) => ({
        sheet: null,
        composerInsert: { text, files, inline, n: (state.composerInsert?.n ?? 0) + 1 },
    }));
}

/** Open the chat to discuss a transcript message: the next chat message quotes it. */
export function discuss(entryId, text) {
    store.set((state) => ({
        chatQuote: { entryId, text },
        ...sheetChange({ type: "chat" }, state),
        drawer: false,
    }));
}

// Tell the server when this tab is hidden or shown: others see "away", and push notifications only reach hidden tabs.
let lastVisible = null;

function reportVisibility() {
    const visible = document.visibilityState === "visible";

    if (visible === lastVisible || !collab()) {
        return;
    }

    lastVisible = visible;
    api("visibility", { tab: TAB, visible }).catch(() => {});
}

document.addEventListener("visibilitychange", reportVisibility);
store.subscribe((state) => {
    // Report again after each (re)connect: the server starts every new connection as visible.
    if (state.connection !== "open") {
        lastVisible = null;
    } else if (lastVisible === null && document.visibilityState !== "visible") {
        reportVisibility();
    }
});

export function closeSheet() {
    store.set({ sheet: null });
}

/** noid: open a tool of the shared computer (`terminal`, `desktop`) in the conversation's place, as the board shows. */
export function openTool(kind, { cwd } = {}) {
    store.set({
        tool: { kind, cwd },
        board: false,
        boardAgents: null,
        page: null,
        sheet: null,
        drawer: false,
    });
}

export const closeTool = () => store.set({ tool: null });

/** noid: the Browser as a page in the conversation's place, or a panel beside it; this tab remembers which. */
export function setBrowserPage(page) {
    sessionStorage.setItem("noid.browser-page", page ? "1" : "0");
    store.set({ browserPage: page });
}

/** noid: open Settings at `page`, or at the first one (a phone shows the list first). */
export function openSettings(page = null) {
    store.set({ settings: { page }, sheet: null, drawer: false, launcher: false });
}

export const closeSettings = () => store.set({ settings: null });

/** Show the Running now board in the conversation's place (`running-board.js`), over whatever sheet was open. */
export function openRunning() {
    store.set({
        board: "running",
        boardAgents: null,
        drawer: false,
        page: null,
        sheet: null,
        settings: null,
        launcher: false,
    });
}

/** What this browser keeps under `key`, parsed: null for nothing, a damaged value, or storage it cannot reach. */
export function storedJSON(key) {
    try {
        return JSON.parse(localStorage.getItem(key) ?? "null");
    } catch {
        return null;
    }
}

/** Keep `value` under `key` as JSON, or nothing for null. False when storage is full or refused: nothing changed. */
export function storeJSON(key, value) {
    try {
        if (value === null) {
            localStorage.removeItem(key);
        } else {
            localStorage.setItem(key, JSON.stringify(value));
        }

        return true;
    } catch {
        return false;
    }
}

// Per-conversation composer drafts survive reloads, including the automatic ones after a live edit.
export const drafts = {
    get: (id) => localStorage.getItem(`pocket.draft.${id ?? "home"}`) ?? "",
    set: (id, text) => {
        if (text) {
            localStorage.setItem(`pocket.draft.${id ?? "home"}`, text);
        } else {
            localStorage.removeItem(`pocket.draft.${id ?? "home"}`);
        }
    },
};
