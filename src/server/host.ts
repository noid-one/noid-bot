import { awaitWithContext, type Context } from "@earendil-works/chord/context";
import type { Skill } from "@earendil-works/pi-coding-agent";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
    ConversationId,
    DocumentReader,
    Extension,
    ModelRef,
    TaskId,
    Tx,
} from "@earendil-works/pi-durable";
import type { Browsers } from "./browser.ts";
import type { BotProfile } from "./noid/bots.ts";
import type { Gallery } from "./gallery.ts";
import type { Role, User } from "./config.ts";
import type { Goals } from "./goals.ts";
import { cutWhole } from "./cut.ts";
import { visible } from "./fence.ts";
import type { LancetGuard } from "./lancet.ts";
import type { Memory } from "./memory.ts";
import type { SessionTools } from "./session-tools.ts";
import type { Schedules } from "./schedules.ts";
import type { RepoWatches } from "./repo-watches.ts";
import type { Watches } from "./watches.ts";
import type { FetchPublic } from "./public-fetch.ts";

/** A session linked to another, as `host.linkedSessions.list` gives it to the session that asks. */
export interface LinkedSession {
    /** What the asking session calls it: an address of its own, never the session's id. */
    address: string;
    /** Only when everyone who sees the asking session sees this one too. */
    title?: string;
    cwd?: string;
    busy?: boolean;
    archived?: boolean;
}

/**
 * Sessions that a session starts and messages (`linked-sessions.ts`). Each acts as the person Pi works for in `source`,
 * with their checks; a call made again with the same `key` acts once, and returns what the first did.
 */
export interface LinkedSessionsApi {
    /**
     * Start a session linked to `source`, in its folder, with a copy of its agent settings but not its history, and send
     * it `message` as its first message. `model` is `provider/modelId`; `thinking` any level; one the model lacks becomes its nearest lower one, else its lowest.
     */
    start(
        source: ConversationId,
        request: { title?: string; message: string; model?: string; thinking?: string },
        key: string,
    ): Promise<{ session: ConversationId; address: string }>;
    /**
     * Send `message` to the linked session at address `to`: at its next pause, or with `steer: false` after its run.
     * `answers` says whether its final answer comes back to the source by itself (the source started it); otherwise the
     * message asks it to reply when an answer is needed.
     */
    send(
        source: ConversationId,
        request: { to: string; message: string; steer?: boolean },
        key: string,
    ): Promise<{ answers: boolean }>;
    /** The sessions linked to `source`, at any distance, that the person Pi works for there sees. */
    list(source: ConversationId): Promise<LinkedSession[]>;
}

/** Human-facing linked sessions, bound to the signed-in person and source of one route request. */
export interface HumanLinkedSession extends LinkedSession {
    conversationId: ConversationId;
}

export interface HumanLinkedSessions {
    start(
        request: { title?: string; message: string; model?: string; thinking?: ModelThinkingLevel },
        key: string,
    ): Promise<{ session: ConversationId; address: string }>;
    list(): Promise<HumanLinkedSession[]>;
}

export interface ApprovalRequest {
    id: string;
    conversationId: ConversationId;
    taskId: TaskId;
    /** The model's tool call id, to show the decision on the call's card afterwards. */
    callId?: string;
    tool: string;
    subject: string;
    reason: string;
    score?: number;
    createdAt: number;
    /** Who Pi was working for when the call asked: set by `Approvals`, not by the asker. */
    requestedBy?: string;
    /** A question for the person Pi works for (Pi's `ask` tool): the card shows its fields, not Allow and Deny. */
    form?: AskForm;
}

/**
 * A waiting request as the session list and peek tiles carry it: what they show and act on, its texts cut to `subject`
 * and `reason` characters, and whether it is a question (`form`), which they open rather than allow.
 */
export function approvalView(request: ApprovalRequest, subject: number, reason: number) {
    return {
        id: request.id,
        conversationId: request.conversationId,
        tool: request.tool,
        subject: cutWhole(request.subject, subject),
        reason: cutWhole(request.reason, reason),
        ...(request.requestedBy === undefined ? {} : { requestedBy: request.requestedBy }),
        ...(request.form === undefined ? {} : { form: true as const }),
    };
}

/** An answer to pick on an ask's card (`AskField.choices`): a button with its label, and a line under it. */
export interface AskChoice {
    /** Up to 60 characters, one line: the value when it is chosen. */
    label: string;
    /** Up to 160 characters, one line. */
    description?: string;
}

/** One question on an ask's card. */
export interface AskField {
    /** The value's key in the answer: letters, digits, and _, starting with a letter. */
    name: string;
    /** The question: one line of up to 300 characters. */
    label: string;
    /** A short tag over the question, such as "Database": up to 12 characters. */
    header?: string;
    /** 2 to 4 answers to pick, with different labels, shown as buttons; the value is the label chosen. */
    choices: AskChoice[];
    /** One or more can be chosen, and the value is their labels, one per line. */
    multiple?: boolean;
    /** The person can type an answer of their own instead, which is then the value. */
    other?: boolean;
    /** What the `other` line shows while empty. */
    placeholder?: string;
}

/** What an ask's card shows: a title, maybe words under it, its questions, and the button that sends. */
export type AskForm = { title: string; text?: string; fields: AskField[]; submit: string };

/** The answer to an approval; an ask's also carries what the person chose, for the tool that asked. */
export type ApprovalAnswer = { allow: boolean; by: string; values?: Record<string, string> };

/**
 * Tool calls waiting for a human. In memory on purpose: the guard hook runs before a call's intent is stored, so after
 * a restart the hook runs again and asks again, unless its memo already holds the answer.
 */
export class Approvals {
    readonly #pending = new Map<
        string,
        { request: ApprovalRequest; resolve: (answer: ApprovalAnswer) => void }
    >();
    readonly #listeners = new Set<(conversationId: ConversationId) => void>();
    readonly #requesterOf: (conversationId: ConversationId) => string | undefined;

    /** `requesterOf`: who Pi works for in a conversation right now. */
    constructor(requesterOf: (conversationId: ConversationId) => string | undefined) {
        this.#requesterOf = requesterOf;
    }

    request(asked: ApprovalRequest, context: Context): Promise<ApprovalAnswer> {
        // Who asked is fixed now: someone writing to Pi while the call waits does not become its requester.
        const { requestedBy: _ignored, ...asIs } = asked;
        // The card shows what the owner says yes to: nothing in it may be invisible, or redraw it as something else.
        const rest = { ...asIs, subject: visible(asIs.subject) };
        const requestedBy = this.#requesterOf(asked.conversationId);
        const request: ApprovalRequest =
            requestedBy === undefined ? rest : { ...rest, requestedBy };
        const existing = this.#pending.get(request.id);

        if (existing !== undefined) {
            existing.resolve({ allow: false, by: "superseded" });
        }

        const answered = new Promise<ApprovalAnswer>((resolve) => {
            this.#pending.set(request.id, { request, resolve });
        });

        this.#emit(request.conversationId);

        return awaitWithContext(answered, context).finally(() => {
            if (this.#pending.get(request.id)?.request === request) {
                this.#pending.delete(request.id);
                this.#emit(request.conversationId);
            }
        });
    }

    answer(id: string, answer: ApprovalAnswer): boolean {
        const pending = this.#pending.get(id);

        if (pending === undefined) {
            return false;
        }

        this.#pending.delete(id);
        pending.resolve(answer);
        this.#emit(pending.request.conversationId);

        return true;
    }

    forConversation(conversationId: ConversationId): ApprovalRequest[] {
        return [...this.#pending.values()]
            .map((pending) => pending.request)
            .filter((request) => request.conversationId === conversationId);
    }

    all(): ApprovalRequest[] {
        return [...this.#pending.values()].map((pending) => pending.request);
    }

    subscribe(listener: (conversationId: ConversationId) => void): () => void {
        this.#listeners.add(listener);

        return () => this.#listeners.delete(listener);
    }

    #emit(conversationId: ConversationId): void {
        for (const listener of this.#listeners) {
            listener(conversationId);
        }
    }
}

/** What a command gives back: a notice for the person who ran it alone, or a card of plain text for everyone here. */
export type CommandResult =
    | { type: "toast"; level: "info" | "warning" | "error"; message: string }
    | { type: "card"; output: string };

/** Who ran a command and where, with the durable task that runs it: read and change documents through it. */
export interface CommandContext {
    readonly user: Readonly<Pick<User, "id" | "name" | "role">>;
    readonly conversationId: ConversationId;
    readonly cwd: string;
    readonly signal: AbortSignal;
    readonly snapshot: DocumentReader["snapshot"];
    readonly context: Context;
    /** Change documents in one commit; answers what `change` returns. */
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
}

/**
 * A command people run from the message box (`web.command(name, command)`), without asking Pi. `scope` says who may run
 * it: `"conversation"`, whoever may drive the session; `"global"`, the owner alone. Either way it runs in the session it
 * was typed in, and its card goes there.
 */
export interface ExtensionCommand {
    description: string;
    args?: string;
    scope: "conversation" | "global";
    handler(args: string, context: CommandContext): CommandResult | Promise<CommandResult>;
}

/** What browsers know about a command: no handler, and no file. The id changes with each version of its module. */
export type CommandInfo = Omit<ExtensionCommand, "handler"> & { id: string; name: string };

/** What the app gives its extensions. Extensions are reloaded on edit; the host is not. */
export interface PocketHost {
    readonly guard: LancetGuard;
    readonly approvals: Approvals;
    readonly agentDir: string;
    readonly dataDir: string;
    /** The running server's Pi Pocket package version, not the extension API level. */
    readonly pocketVersion: string;
    /** Local metadata for an exact provider/modelId; no sign-in check or network request. */
    modelInfo(
        spec: string,
    ): { model: ModelRef; name: string; thinkingLevels: ModelThinkingLevel[] } | undefined;
    /** Pi's configured extra skill paths, from its settings. */
    skillPaths(): string[];
    /** Pi's skills for a session working in `cwd`, from the places Pi looks (`skills.ts`). */
    skills(cwd: string): Skill[];
    /**
     * noid: the agent files (`noid/agent-files.ts`), whose instructions a subagent in `conversationId` can take: none
     * where Pi works for anyone but the owner, as the files are the owner's bots.
     */
    agentFiles(
        conversationId: ConversationId,
    ): { name: string; description: string; instructions: string }[];
    /**
     * `provider/modelId` (or a bare model id) to a signed-in model whose sign-in has not expired, or an error that says
     * it is not available. The error names no other models: models are a person's to choose.
     */
    resolveModel(spec: string): ModelRef;
    /**
     * The models Pi may start subagents on besides their session's own, as the owner allowed them (`provider/modelId`).
     * Empty, the default: none.
     */
    subagentModels(): readonly string[];
    /**
     * Why Pi may not use a model now, in words for Pi to pass on (not known here, its provider not signed in, or its
     * sign-in expired), or undefined when it may. `fresh` asks the provider's sign-in again first.
     */
    modelProblem(ref: ModelRef, fresh?: boolean): Promise<string | undefined>;
    /**
     * Fetch for an address from outside (a model, a page, a person): it reaches only public internet addresses, checked
     * where each connection is made and at each redirect (`public-fetch.ts`).
     *
     * @experimental In 0.20: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    readonly fetchPublic: FetchPublic;
    /** Who Pi works for in a conversation now: whose message led to its current work. */
    requesterOf(conversationId: ConversationId): string | undefined;
    /** Report something odd to the log and the connected clients: with `conversationId`, to that session's tabs only. */
    notice(
        level: "info" | "warning" | "error",
        message: string,
        conversationId?: ConversationId,
    ): void;
    /**
     * Why work Pi would start in a conversation with nobody asking (a subagent's report, say) may not start now: the
     * spend limit its session or whoever pays there reached. Undefined when it may.
     */
    heldBack(conversationId: ConversationId): string | undefined;
    /** noid: show an artifact beside the chat, in the tabs on its conversation that have the room. */
    showArtifact(conversationId: ConversationId, artifact: string): void;
    /** Call `listener` whenever the owner changes a spend limit; returns how to stop. */
    onLimitsChanged(listener: () => void): () => void;
    /** noid: whether a conversation's folder is on this machine (no environment claims it). */
    onHost(conversationId: ConversationId): boolean;
    /** noid: the bot a conversation works for (a subagent's is its session's), if it is one. */
    botOf(conversationId: ConversationId): BotProfile | undefined;
    /** Whether a conversation is a subagent's: it works for another agent, and nobody reads its chat. */
    isSubagent(conversationId: ConversationId): boolean;
    /**
     * Sessions that a session starts and messages (`linked-sessions.ts`): each one is an ordinary session, linked to the
     * one that started it. The checks of the person Pi works for apply, and a call repeated with its key acts once.
     *
     * @experimental In 0.14: it can change in a minor release (docs/extensions/policies/api-stability.md).
     */
    readonly linkedSessions: LinkedSessionsApi;
    /** Messages to Pi for later: the schedule tool sets up Pi's own. */
    readonly schedules: Pick<
        Schedules,
        "add" | "cancel" | "heldUntil" | "list" | "outcomes" | "pause" | "task"
    >;
    /** Sessions' goals: the goals extension runs their checks and counts them. */
    readonly goals: Pick<Goals, "get" | "run" | "record" | "mayContinue">;
    /** The built-in browser: a page per conversation, which the people in it watch and use too. */
    readonly browsers: Pick<Browsers, "open" | "downloadPath">;
    /** Noid's session tools, which every bot has: what they do, each as the owner (`session-tools.ts`). */
    readonly sessionTools: Pick<
        SessionTools,
        | "ownerOf"
        | "ownerName"
        | "isNoid"
        | "defaultFolder"
        | "task"
        | "sessions"
        | "read"
        | "start"
        | "send"
        | "stop"
        | "archive"
        | "approvals"
        | "deny"
        | "status"
        | "schedules"
        | "schedule"
        | "countSchedule"
        | "cancelSchedule"
        | "follow"
        | "watchPr"
        | "prWatch"
        | "addRepoWatch"
        | "repoWatches"
        | "removeRepoWatch"
    >;
    /** Sessions' watches of their pull requests: Pi's watch_pr tool starts and stops them. */
    readonly watches: Pick<Watches, "task" | "start" | "stop" | "get">;
    /** Repository watches: the triggers extension runs their task; the session tools' repo_watch sets them up. */
    readonly repoWatches: Pick<RepoWatches, "task">;
    /** Lessons Pi keeps across sessions (`memory.ts`): the memory tool saves them, and its section lists them. */
    readonly memory: Pick<Memory, "project" | "applying" | "inForce" | "add" | "change">;
    /**
     * Text from elsewhere made safe for Pi to read (`fence.ts`): `quoted` gives one line, cut to `max`, without
     * invisible characters or any tag, in quotes it cannot close; `defang` keeps the lines, but no closing tag survives,
     * for text put between tags of your own. Tell Pi in the same place that it is data.
     */
    readonly text: { quoted(text: string, max?: number): string; defang(text: string): string };
    /** The thinking levels, lowest first, as a model and a session name them. */
    readonly thinkingLevels: readonly ModelThinkingLevel[];
    /** The extension gallery (`gallery.ts`): its extension's routes are the owner's way to it. */
    readonly gallery: Pick<
        Gallery,
        | "settings"
        | "setIndex"
        | "listing"
        | "installed"
        | "check"
        | "source"
        | "install"
        | "updatePreview"
        | "update"
        | "uninstall"
        | "share"
        | "shareTheme"
    >;
}

/**
 * Who may use a module's web part: the owner alone (the default), anyone who can steer, or anyone who can view. People
 * invited to one session never may: a web part belongs to the whole app.
 */
export type WebAccess = "owner" | "steer" | "view";

export type WebMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** A request to a module's route, as its handler gets it. */
export interface WebRequest {
    readonly method: WebMethod;
    /** The path's `:name` parts, by name. */
    readonly params: Readonly<Record<string, string>>;
    readonly query: URLSearchParams;
    /** The JSON object the browser sent; empty for GET and DELETE. */
    readonly body: Readonly<Record<string, unknown>>;
    /** Who asked. */
    readonly user: { readonly id: string; readonly name: string; readonly role: Role };
    /** Aborted when the browser stops waiting for the answer. */
    readonly signal: AbortSignal;
    /** Fresh committed document reads. Use the request's context. */
    readonly snapshot: DocumentReader["snapshot"];
    readonly context: Context;
    /** Change the module's documents; refused for viewers and after this request ends. */
    commit<T>(change: (tx: Tx) => T | Promise<T>): Promise<T>;
}

/** A route request whose named path parameter resolved to a visible conversation. */
export interface ConversationWebRequest extends WebRequest {
    readonly conversation: {
        readonly id: ConversationId;
        readonly title: string;
        readonly cwd: string;
        readonly model?: ModelRef;
        readonly thinkingLevel: ModelThinkingLevel;
    };
    readonly linkedSessions: HumanLinkedSessions;
}

/**
 * What a route answers: a value sent as JSON (undefined sends `{}`). An error made with `web.error` answers with its
 * status and words; any other throw is a 500, whose words only the owner sees.
 */
export type WebHandler = (request: WebRequest) => unknown;

/**
 * A module's own part of the app, the second argument of its default export: routes under `/api/x/<module>/`, a browser
 * module that adds to the app's screens, events from here to that browser module, and commands for the message box.
 * Routes, the browser module, and commands are registered while the module loads; they go with it when it reloads or
 * is turned off.
 */
export interface ExtensionWeb {
    /** The version of this API (`POCKET_API` in `extension-web.ts`). */
    readonly api: number;
    /** The module's name: its file's, without `.ts`. Its routes are under `/api/x/<module>/`. */
    readonly module: string;
    /** Answer `method` requests to `/api/x/<module>/<path>`. A part of `path` written `:name` matches any one part. */
    route(
        method: WebMethod,
        path: string,
        handle: WebHandler,
        options?: { access?: WebAccess },
    ): void;
    /** Bind a named path parameter to a conversation before calling the handler. */
    conversationRoute(
        method: WebMethod,
        path: string,
        handle: (request: ConversationWebRequest) => unknown,
        options: { conversation: string; access?: WebAccess },
    ): void;
    /**
     * The browser module that adds to the app: a `.js` file beside this module, or a folder with an `index.js` and the
     * files it imports. Browsers of the people `access` lets in load it.
     */
    client(entry: string, options?: { access?: WebAccess }): void;
    /**
     * Send the browser module an event (`pocket.on(event, …)` there): to everyone it loads for, or to one person. Never
     * throws: an event it cannot send (not JSON, too large) goes to the server's log instead.
     */
    send(event: string, data?: unknown, options?: { to?: string }): void;
    /** An error for a route to throw: whoever asked gets `status` (400 to 599) and `message` as they are. */
    error(status: number, message: string): Error;
    /**
     * Run `dispose` when this version of the module goes: replaced by an edit, turned off, or the server stopping. It
     * may return a promise: a stopping server waits for it, up to 3 s.
     */
    onDispose(dispose: () => unknown): void;
    /**
     * A command people run from the message box as `/name`, while the module loads. It goes with this version of the
     * module, as routes do. `scope: "conversation"` is for whoever may drive the session; `"global"` is the owner's.
     */
    command(name: string, command: ExtensionCommand): void;
}

/** The shape of every module in `src/server/extensions/`: a default export building one or more extensions. */
export type ExtensionModule = {
    /** Builds the module's extensions; a module that only adds to the app returns nothing. It may be async. */
    default: (
        host: PocketHost,
        web: ExtensionWeb,
    ) => Extension | readonly Extension[] | void | Promise<Extension | readonly Extension[] | void>;
    /** The version of the extension API the module needs, when it says: a newer one than the app's is not loaded. */
    pocketApi?: unknown;
};
