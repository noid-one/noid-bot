/**
 * Messages to Pi that go out later, or on repeat. Each schedule is a durable task that sleeps until its time, sends its
 * message, and for a repeat goes back to sleep until the next time. A restart while it sleeps continues the sleep, and
 * one that comes after the time sends at once. Each sending has its own request id, so a restart in the middle of one
 * never sends twice. A schedule goes out only while its person may still steer the session and no spend limit is
 * reached; otherwise it is cancelled, with a line in the chat saying why. A repeat that finds a spend limit reached
 * skips that time instead (the owner can raise the limit), and goes on at its next. A repeat whose last message still
 * waits in the session's queue sends no other: that time is skipped, counted on the schedule, and said in the chat, so
 * messages do not pile up behind a session that cannot answer. A repeat its bot paused (it waits for the person: a sign-in)
 * lets its times pass and sends nothing until it is resumed. One in Noid's conversation waits while Noid's session
 * tools are off, and goes out once they are back. The schedules extension (`extensions/schedules.ts`) installs the task
 * and gives Pi a tool to schedule its own follow-ups; while it is off, nothing goes out.
 */
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
    AssistantEntry,
    type ConversationId,
    defineTask,
    type SubmissionRecord,
    type Task,
    type TaskRuntime,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { addActivity } from "./collab.ts";
import { ChatDoc, type ChatMessage, type Schedule, ScheduleDoc, type ScheduleRun } from "./docs.ts";
import { describe, HttpError } from "./errors.ts";
import { FROM_PREFIX } from "./entry-format.ts";
import { snippet } from "./projection.ts";
import { FAILED_RUN, whyUnanswered } from "./subagent-runs.ts";
import { quotaReset } from "./provider-errors.ts";
import { ownRequest, requestFor } from "./requests.ts";
import { nextRepeat, parseWhen } from "./when.ts";

const context = BACKGROUND_CONTEXT;

/** How a scheduled message starts, so Pi (and people reading along) know it was set up earlier. */
export const SCHEDULED_PREFIX = "[scheduled] ";
/** The extension that runs schedules; while it is off, none go out and none can be set up. */
export const SCHEDULES_EXTENSION = "pocket-schedules";
const MAX_SCHEDULES = 50;
const MAX_TEXT = 4000;
/** How many sendings a schedule remembers. */
const HISTORY = 10;

/**
 * What came of a sending: still going, answered, stopped by someone, or failed (and why). `cut` is an answer the model's
 * output limit ended mid-way.
 */
export type RunOutcome = ScheduleRun & {
    status: "running" | "done" | "stopped" | "failed";
    error?: string;
    cut?: true;
};

/** A schedule's sendings go out as the person who set it up; Pi's as Pi's, but as the work of whom Pi worked for. */
export function sendingRequest(schedule: Schedule, key: string): string {
    const sending = `schedule-${String(schedule.taskId)}-${key}`;

    return schedule.by !== undefined
        ? ownRequest(schedule.by, sending)
        : schedule.requestedBy !== undefined
          ? requestFor(schedule.requestedBy, sending)
          : `schedule:${String(schedule.taskId)}-${key}`;
}

/** The task of the schedule a request id is a sending of; undefined for any other message. */
const SENDING = /(?:^|:)schedule[-:](\d+)-/;

/** Remember a sending, forgetting the oldest beyond the last few. */
function remember(item: Schedule, run: ScheduleRun): void {
    item.history = [...(item.history ?? []), run].slice(-HISTORY);
}

type ScheduleInput = { scheduleId: string };

/** What a sending's run failed with (`Schedules.#runFailure`). */
type RunFailure = { message: string; at: number; provider?: string };
type ScheduleState = { phase: "wait" } | { phase: "send" };
type Runtime = TaskRuntime<ScheduleInput, ScheduleState, null, object>;

/** The schedule as stored now; undefined once it was cancelled. */
async function stored(
    runtime: Runtime,
    scheduleId: string,
    context: Context,
): Promise<Schedule | undefined> {
    return (await runtime.snapshot(ScheduleDoc, runtime.conversationId, context))?.items[
        scheduleId
    ];
}

const finished = { status: "terminal", outcome: { status: "completed", result: null } } as const;

/** Who the chat names for a skipped time: no person did it. */
const SCHEDULER = { id: "pi", name: "Schedules" };

/** Why a repeat skips a time when its last message still waits in the session's queue. */
export const STILL_QUEUED = "its last message still waits in the queue";

/**
 * Say in the chat that a schedule skipped a time, and why. Times are 10 minutes apart at least, so a session that
 * cannot take its messages for hours would get a line for each: while nothing else is said, its line counts them
 * instead (found among the Schedules lines at the end, as repeats skipping together take turns).
 */
function sayWhatWasSkipped(
    chat: { messages: ChatMessage[] },
    text: string,
    reason: string,
    now: number,
): void {
    const what = `skipped “${snippet(text, 60)}”`;
    const why = `${reason}.`;

    for (let index = chat.messages.length - 1; index >= 0; index -= 1) {
        const line = chat.messages[index]!;

        if (line.kind !== "event" || line.userId !== SCHEDULER.id || line.name !== SCHEDULER.name) {
            break;
        }

        if (line.text.startsWith(what) && line.text.endsWith(why)) {
            const times = /^skipped “.*” (\d+) times:/s.exec(line.text);

            line.text = `${what} ${(times === null ? 1 : Number(times[1])) + 1} times: ${why}`;
            line.at = now;
            // Last, where its time puts it.
            chat.messages.push(...chat.messages.splice(index, 1));

            return;
        }
    }

    addActivity(chat, SCHEDULER, `${what}: ${why}`, now);
}

export type ScheduleRequest = {
    /** When it goes out (`in 30m`, `every weekday 8:00`, …), followed by the message unless `text` is given. */
    when: string;
    text?: string;
    /** The time zone its clock times mean; the server's when absent. */
    zone?: string;
    /** Who sets it up; absent for Pi. */
    by?: { id: string; name: string };
    /** When Pi sets it up: whom Pi works for. */
    requestedBy?: string;
    /** The same key sets up the same schedule once: a tool call replayed after a restart finds the one it made. */
    key?: string;
};

export class Schedules {
    readonly #app: PocketApp;
    /** By conversation: the task of the schedule whose sending's run failed last, until the failure is pushed. */
    readonly #failedSendings = new Map<ConversationId, { task: string; error: string }>();
    /**
     * By schedule: what its last sending's run, once over, failed with (undefined: it did not). An ended run does not
     * change, so a repeat held for hours reads it once.
     */
    readonly #lastFailure = new Map<
        string,
        { requestId: string; failure: RunFailure | undefined }
    >();
    /** How long a schedule of Noid's waits before it looks again whether the session tools are back. */
    holdMs = 60_000;
    /** The durable task behind each schedule; the schedules extension installs it. */
    readonly task: Task<ScheduleInput, ScheduleState, null, object>;

    constructor(app: PocketApp) {
        this.#app = app;
        this.task = defineTask<ScheduleInput, ScheduleState, null>({
            name: "pocket.schedule",
            version: 1,
            initial: () => ({ phase: "wait" }),
            phases: {
                wait: async (task, runtime, context) => {
                    const schedule = await stored(runtime, task.input.scheduleId, context);

                    if (schedule === undefined) {
                        return runtime.commit(() => finished, context);
                    }

                    return runtime.sleepUntil(schedule.next, { phase: "send" }, context);
                },
                send: (task, runtime, context) =>
                    this.#send(task.input.scheduleId, runtime, context),
            },
            abort: (task, runtime, context) =>
                runtime.commit(async (tx) => {
                    delete (await tx.doc(ScheduleDoc, runtime.conversationId)).items[
                        task.input.scheduleId
                    ];

                    return { status: "terminal", outcome: { status: "aborted" } };
                }, context),
        });
    }

    /** Send a schedule's message, unless it may not go out anymore; then wait for the next time, or finish. */
    async #send(id: string, runtime: Runtime, context: Context): Promise<void> {
        const conversationId = runtime.conversationId;
        const schedule = await stored(runtime, id, context);
        const conversation = await runtime.conversation(conversationId, context);

        if (schedule === undefined || conversation === undefined) {
            return runtime.commit(() => finished, context);
        }

        // Noid's conversation while the session tools are off would run without their rules: its schedule waits, and
        // goes out once they are back. Its `runs` stays, so a sending this replaces keeps its request id.
        if (this.#waitsForNoid(conversationId)) {
            return runtime.commit(async (tx) => {
                const item = (await tx.doc(ScheduleDoc, conversationId)).items[id];

                if (item === undefined) {
                    return finished;
                }

                item.next = runtime.now() + this.holdMs;

                return { status: "running", checkpoint: { phase: "wait" } } as const;
            }, context);
        }

        // Sent as the person who set it up, so it shows as theirs. Pi's own are sent as Pi's, but as the work of whom Pi
        // worked for when it set them up.
        const requestId = sendingRequest(schedule, String(schedule.runs));
        // Run again after a crash, this phase may find this time's message sent already: it went out, so it counts as
        // sent, whatever would stop, skip or hold it now.
        const alreadySent = await this.#queued(runtime, requestId, context, true);
        let stopped: ReturnType<Schedules["stopped"]>;
        let quotaResetsAt: number | undefined;

        if (!alreadySent) {
            stopped = this.stopped(conversationId, schedule);

            // Paused by its bot: the time passes, and says nothing in the chat (the pause itself did).
            if (stopped === undefined && schedule.paused !== undefined) {
                return runtime.commit(async (tx) => {
                    const item = (await tx.doc(ScheduleDoc, conversationId)).items[id];

                    if (item?.every === undefined) {
                        return finished;
                    }

                    item.next = nextRepeat(item.every, runtime.now(), item.zone);

                    return { status: "running", checkpoint: { phase: "wait" } } as const;
                }, context);
            }

            // A spend limit the owner can raise skips this time of a repeat.
            if (stopped?.skips === true) {
                return this.#skip(id, runtime, context, stopped.why);
            }

            // Its last message, not yet in the transcript: the session has not taken it, so another would only wait.
            if (
                stopped === undefined &&
                schedule.runs > 0 &&
                (await this.#queued(
                    runtime,
                    sendingRequest(schedule, String(schedule.runs - 1)),
                    context,
                ))
            ) {
                return this.#skip(id, runtime, context, STILL_QUEUED);
            }

            // A repeat whose last run hit a quota that resets hours away waits it out: a run now would fail the same
            // way.
            quotaResetsAt =
                stopped === undefined && schedule.every !== undefined
                    ? await this.#quotaHeld(
                          runtime.conversationId,
                          runtime.now(),
                          schedule,
                          context,
                      )
                    : undefined;
        }

        if (quotaResetsAt !== undefined) {
            this.#app.log?.(
                `schedule ${id} held: its model's quota resets at ${new Date(quotaResetsAt).toISOString()}`,
            );
        }

        const goesOut = stopped === undefined && quotaResetsAt === undefined;
        const provider = goesOut ? await this.#providerOf(conversationId) : undefined;

        if (goesOut && !alreadySent) {
            await this.#app.commands.stopped(conversationId);
            await conversation.submit(
                { type: "input", content: schedule.content, whenBusy: "followUp", requestId },
                context,
            );
        }

        await runtime.commit(async (tx) => {
            const doc = await tx.doc(ScheduleDoc, conversationId);
            const item = doc.items[id];

            if (item === undefined) {
                return finished;
            }

            if (stopped !== undefined) {
                delete doc.items[id];
                addActivity(
                    await tx.doc(ChatDoc, conversationId),
                    stopped.who,
                    `scheduled “${snippet(item.text, 60)}”, which was cancelled: ${stopped.why}.`,
                    runtime.now(),
                );

                return finished;
            }

            if (goesOut) {
                remember(item, { at: runtime.now(), requestId, ...provider });
            }

            if (item.every === undefined) {
                delete doc.items[id];

                return finished;
            }

            // A time held for a quota sent nothing: `runs` counts what went out.
            if (quotaResetsAt === undefined) {
                item.runs += 1;
            }

            item.next = nextRepeat(item.every, runtime.now(), item.zone);

            return { status: "running", checkpoint: { phase: "wait" } };
        }, context);
    }

    /** The provider of a session's model now, as a sending keeps it (`ScheduleRun.provider`). */
    async #providerOf(conversationId: ConversationId): Promise<{ provider?: string }> {
        const provider = (await this.#app.agentState(conversationId))?.model?.provider;

        return provider === undefined ? {} : { provider };
    }

    /**
     * What a sending's run failed with: the provider's words, when they were written, and by which provider (a wait it
     * names counts from then). Kept once the run is over.
     */
    async #runFailure(
        conversationId: ConversationId,
        scheduleId: string,
        run: ScheduleRun,
        context: Context,
    ): Promise<RunFailure | undefined> {
        const { over, failure } = await this.#app.harness.commit(async (tx) => {
            const submission = await tx.submissionByRequest(conversationId, run.requestId);

            // A run whose model failed ends unanswered, with the provider's words; or answered with them.
            if (submission?.status === "unanswered") {
                return {
                    over: true,
                    failure:
                        FAILED_RUN.has(submission.reason) && typeof submission.detail === "string"
                            ? { message: submission.detail, at: run.at }
                            : undefined,
                };
            }

            if (submission?.type !== "input" || submission.status !== "done") {
                return { over: submission?.status === "done", failure: undefined };
            }

            const answer = (await tx.entry(AssistantEntry, submission.answer))?.model?.[0] as
                AssistantMessage | undefined;

            return {
                over: true,
                failure:
                    answer?.stopReason === "error" && answer.errorMessage !== undefined
                        ? {
                              message: answer.errorMessage,
                              at: answer.timestamp ?? run.at,
                              provider: answer.provider,
                          }
                        : undefined,
            };
        }, context);

        if (over) {
            this.#lastFailure.set(scheduleId, { requestId: run.requestId, failure });
        }

        return failure;
    }

    /** When the quota the schedule's last run failed on resets, while that is still to come. */
    async #quotaHeld(
        conversationId: ConversationId,
        now: number,
        schedule: Schedule,
        context: Context,
    ): Promise<number | undefined> {
        const last = schedule.history?.at(-1);

        if (last === undefined) {
            return undefined;
        }

        const known = this.#lastFailure.get(schedule.id);
        const failure =
            known?.requestId === last.requestId
                ? known.failure
                : await this.#runFailure(conversationId, schedule.id, last, context);

        if (failure === undefined) {
            return undefined;
        }

        // A quota is its provider's: a session moved to another since runs. A failure that left no answer names none,
        // so the provider the session had when it was sent.
        const provider = failure.provider ?? last.provider;

        if (provider !== undefined) {
            const current = (await this.#app.agentState(conversationId))?.model?.provider;

            if (current !== undefined && current !== provider) {
                return undefined;
            }
        }

        const reset = quotaReset(failure.message, failure.at);

        return reset !== undefined && reset > now ? reset : undefined;
    }

    /** When the quota a repeat's last run failed on resets, while its next runs wait for it: what the tick holds for. */
    heldUntil(conversationId: ConversationId, schedule: Schedule): Promise<number | undefined> {
        return schedule.every === undefined
            ? Promise.resolve(undefined)
            : this.#quotaHeld(conversationId, this.#app.now(), schedule, context);
    }

    /**
     * Whether the message sent with `requestId` waits in the conversation's queue, not yet taken into a run. `any`: whether
     * it was sent at all, in any state.
     */
    async #queued(
        runtime: Runtime,
        requestId: string,
        context: Context,
        any = false,
    ): Promise<boolean> {
        const conversationId = runtime.conversationId;
        const record = await this.#app.harness.commit(
            (tx) => tx.submissionByRequest(conversationId, requestId),
            context,
        );

        return record !== undefined && (any || record.status === "queued");
    }

    /**
     * Skip this time of a repeat, for `reason`: its last message still waits in the queue, or a spend limit is reached.
     * Count it on the schedule, say so in the chat (one line, updated while the skips go on), and wait for the next
     * time. `runs` stays, so a message that waits keeps its request id and the next check finds it.
     */
    async #skip(id: string, runtime: Runtime, context: Context, reason: string): Promise<void> {
        const conversationId = runtime.conversationId;

        await runtime.commit(async (tx) => {
            const doc = await tx.doc(ScheduleDoc, conversationId);
            const item = doc.items[id];

            if (item === undefined) {
                return finished;
            }

            const now = runtime.now();

            item.skipped = (item.skipped ?? 0) + 1;
            item.skippedAt = now;
            item.skipReason = reason;
            // Only repeats skip (a spend limit cancels a one-time message, which never waits on one of its own).
            item.next = item.every === undefined ? now : nextRepeat(item.every, now, item.zone);
            sayWhatWasSkipped(await tx.doc(ChatDoc, conversationId), item.text, reason, now);

            return { status: "running", checkpoint: { phase: "wait" } };
        }, context);
        this.#app.log?.(
            `Schedule ${id} in session ${String(conversationId)} skipped a time: ${reason}.`,
        );
    }

    /** Whether a conversation is Noid's while its person cannot have it (the session tools are off). */
    #waitsForNoid(conversationId: ConversationId): boolean {
        const app = this.#app;
        const userId = app.sessionTools.ownerOf(conversationId);

        if (userId === undefined) {
            return false;
        }

        const person = app.config.userById(userId);

        return person === undefined || !app.sessionTools.available(person);
    }

    /**
     * Why a schedule may not go out now, and who set it up: the person it is for can no longer steer here, or a
     * spend limit is reached (`skips`: a repeat skips that time instead, as the owner can raise the limit). Undefined
     * when it may go out.
     */
    stopped(
        conversationId: ConversationId,
        schedule: Schedule,
    ): { who: { id: string; name: string }; why: string; skips?: true } | undefined {
        const app = this.#app;
        const pi = { id: "pi", name: "Pi" };
        const userId = schedule.by ?? schedule.requestedBy;
        const skips = schedule.every === undefined ? {} : { skips: true as const };

        if (userId === undefined) {
            const why = app.spend.heldBack(conversationId);

            return why === undefined ? undefined : { who: pi, why, ...skips };
        }

        const person = app.config.userById(userId);
        // Someone removed since is named as the message names them.
        const named = person ?? {
            id: userId,
            name: FROM_PREFIX.exec(schedule.content)?.[1] ?? "Someone",
        };
        const who = schedule.by === undefined ? pi : named;

        if (
            person === undefined ||
            person.role === "viewer" ||
            !app.canSee(person, conversationId)
        ) {
            return {
                who,
                why: `${schedule.by === undefined ? named.name : "they"} can no longer steer here`,
            };
        }

        const why = app.spend.heldBack(conversationId, person.id);

        return why === undefined ? undefined : { who, why, ...skips };
    }

    /** noid: whether a schedule of Noid's waits for the session tools to be back, rather than going out at its time. */
    waits(conversationId: ConversationId): boolean {
        return this.#waitsForNoid(conversationId);
    }

    /** Whether schedules run now: their extension is on. */
    get running(): boolean {
        return this.#app.loader.extensionNames().includes(SCHEDULES_EXTENSION);
    }

    /** Set up a message to Pi. Throws an HttpError a person can act on when the time or the message will not do. */
    async add(conversationId: ConversationId, request: ScheduleRequest): Promise<Schedule> {
        const app = this.#app;

        if (!this.running) {
            throw new HttpError(409, "Schedules are turned off in Extensions.");
        }

        // A subagent's would show in no session's list.
        if (app.sessionMeta(conversationId) === undefined) {
            throw new HttpError(400, "Only sessions can have scheduled messages.");
        }

        const zone = request.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
        let parsed: ReturnType<typeof parseWhen>;

        try {
            parsed = parseWhen(request.when, app.now(), zone);
        } catch (error) {
            throw new HttpError(400, describe(error));
        }

        if (request.text !== undefined && parsed.rest !== "") {
            throw new HttpError(
                400,
                `“${parsed.rest}” is not part of a time. ${request.when.trim()}?`,
            );
        }

        const text = (request.text ?? parsed.rest).trim();

        if (text === "") {
            throw new HttpError(400, "Say what Pi should get, after when.");
        }

        if (text.length > MAX_TEXT) {
            throw new HttpError(413, `Scheduled messages are limited to ${MAX_TEXT} characters.`);
        }

        const by = request.by;
        const content =
            by === undefined
                ? `${SCHEDULED_PREFIX}${text}`
                : app.commands.messageText(by, `${SCHEDULED_PREFIX}${text}`);

        return app.harness.commit(async (tx) => {
            const doc = await tx.doc(ScheduleDoc, conversationId);
            const same =
                request.key === undefined
                    ? undefined
                    : Object.values(doc.items).find((item) => item.key === request.key);

            if (same !== undefined) {
                return JSON.parse(JSON.stringify(same)) as Schedule;
            }

            if (Object.keys(doc.items).length >= MAX_SCHEDULES) {
                throw new HttpError(
                    409,
                    `A session can have ${MAX_SCHEDULES} scheduled messages at most.`,
                );
            }

            let id = randomUUID().slice(0, 6);

            while (Object.hasOwn(doc.items, id)) {
                id = randomUUID().slice(0, 6);
            }

            const taskId = await tx.createTask(
                this.task,
                { scheduleId: id },
                { ownership: { kind: "conversation" }, background: true, conversationId },
            );
            const schedule: Schedule = {
                id,
                text,
                content,
                next: parsed.next,
                ...(parsed.every === undefined ? {} : { every: parsed.every }),
                zone,
                ...(by === undefined ? {} : { by: by.id }),
                ...(by !== undefined || request.requestedBy === undefined
                    ? {}
                    : { requestedBy: request.requestedBy }),
                createdAt: app.now(),
                runs: 0,
                taskId,
                ...(request.key === undefined ? {} : { key: request.key }),
            };

            doc.items[id] = schedule;

            return schedule;
        }, context);
    }

    /** Stop a schedule: it sends nothing more. Returns it; undefined when there is no such schedule. */
    async cancel(
        conversationId: ConversationId,
        scheduleId: string,
    ): Promise<Schedule | undefined> {
        const schedule = (await this.list(conversationId)).find((item) => item.id === scheduleId);

        if (schedule === undefined) {
            return undefined;
        }

        this.#lastFailure.delete(scheduleId);
        // The task's abort removes the schedule; one already gone (or never run) is removed here.
        await this.#app.harness.abortTask(schedule.taskId, context).catch(() => undefined);
        await this.#app.harness.commit(async (tx) => {
            delete (await tx.doc(ScheduleDoc, conversationId)).items[scheduleId];
        }, context);

        return schedule;
    }

    /**
     * Pause a repeat, with why, or resume it (no `reason`). Its times go on passing and send nothing meanwhile. Undefined
     * when there is no such schedule; a one-time message cannot be paused.
     */
    async pause(
        conversationId: ConversationId,
        scheduleId: string,
        reason: string | undefined,
    ): Promise<Schedule | undefined> {
        return this.#app.harness.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, conversationId)).items[scheduleId];

            if (item === undefined) {
                return undefined;
            }

            if (reason === undefined) {
                delete item.paused;
            } else if (item.every === undefined) {
                throw new HttpError(400, "Only a repeating schedule can be paused: cancel it.");
            } else {
                item.paused = { reason: snippet(reason, 300), at: this.#app.now() };
            }

            return copyJson(item) as Schedule;
        }, context);
    }

    /**
     * Send a schedule's message now, without moving its next time: as it would go out at its time, from whoever set it
     * up, and only when it may go out at all. Undefined when there is no such schedule; throws an HttpError a person can
     * act on when it may not go out. The caller checks that whoever asks may steer the session.
     */
    async runNow(
        conversationId: ConversationId,
        scheduleId: string,
    ): Promise<Schedule | undefined> {
        const app = this.#app;
        const schedule = (await this.list(conversationId)).find((item) => item.id === scheduleId);
        const conversation = await app.harness.conversation(conversationId, context);

        if (schedule === undefined || conversation === undefined) {
            return undefined;
        }

        if (!this.running) {
            throw new HttpError(409, "Schedules are turned off in Extensions.");
        }

        if (this.#waitsForNoid(conversationId)) {
            throw new HttpError(
                409,
                "Noid's session tools are off: its schedules wait until they are back.",
            );
        }

        const stopped = this.stopped(conversationId, schedule);

        if (stopped !== undefined) {
            throw new HttpError(409, `It cannot go out: ${stopped.why}.`);
        }

        const requestId = sendingRequest(schedule, `now-${randomUUID()}`);
        const provider = await this.#providerOf(conversationId);

        await conversation.submit(
            { type: "input", content: schedule.content, whenBusy: "followUp", requestId },
            context,
        );
        await app.harness.commit(async (tx) => {
            const item = (await tx.doc(ScheduleDoc, conversationId)).items[scheduleId];

            if (item !== undefined) {
                remember(item, { at: app.now(), requestId, now: true, ...provider });
            }
        }, context);

        return schedule;
    }

    /** What came of the latest sendings of each of a conversation's schedules, newest first, by schedule id. */
    async outcomes(conversationId: ConversationId): Promise<Record<string, RunOutcome[]>> {
        const schedules = await this.list(conversationId);

        return this.#app.harness.commit(async (tx) => {
            const all: Record<string, RunOutcome[]> = {};

            for (const schedule of schedules) {
                const outcomes: RunOutcome[] = [];

                for (const run of [...(schedule.history ?? [])].reverse()) {
                    const submission = await tx.submissionByRequest(conversationId, run.requestId);

                    // Recorded only once it was taken, so one not found is gone: nothing to say about it.
                    if (submission === undefined) {
                        continue;
                    }

                    if (submission.status === "queued" || submission.status === "placed") {
                        outcomes.push({ ...run, status: "running" });
                    } else if (submission.status === "unanswered") {
                        outcomes.push(
                            FAILED_RUN.has(submission.reason)
                                ? {
                                      ...run,
                                      status: "failed",
                                      error: whyUnanswered(submission.reason, submission.detail),
                                  }
                                : { ...run, status: "stopped" },
                        );
                    } else {
                        const answer =
                            submission.type === "input"
                                ? ((await tx.entry(AssistantEntry, submission.answer))
                                      ?.model?.[0] as AssistantMessage | undefined)
                                : undefined;

                        outcomes.push(
                            answer?.stopReason === "error"
                                ? {
                                      ...run,
                                      status: "failed",
                                      error: answer.errorMessage ?? "The model request failed.",
                                  }
                                : answer?.stopReason === "aborted"
                                  ? { ...run, status: "stopped" }
                                  : answer?.stopReason === "length"
                                    ? { ...run, status: "done", cut: true }
                                    : { ...run, status: "done" },
                        );
                    }
                }

                all[schedule.id] = outcomes;
            }

            return all;
        }, context);
    }

    /**
     * A message to Pi settled. One a schedule sent whose run failed is remembered until its conversation's "Pi
     * finished" push asks (`failedSending`); any other that settles there forgets it.
     */
    settled(record: SubmissionRecord): void {
        const task = SENDING.exec(record.requestId ?? "")?.[1];

        if (task !== undefined && record.status === "unanswered" && FAILED_RUN.has(record.reason)) {
            this.#failedSendings.set(record.conversationId, {
                task,
                error: whyUnanswered(record.reason, record.detail),
            });
        } else if (
            record.type === "input" &&
            (record.status === "done" || record.status === "unanswered")
        ) {
            this.#failedSendings.delete(record.conversationId);
        }
    }

    /**
     * Whether the run that just failed in a conversation was a schedule's, and which one (undefined once it is gone, as
     * a one-time message is once it went out). Asking forgets it.
     */
    async failedSending(
        conversationId: ConversationId,
    ): Promise<{ schedule: Schedule | undefined; error: string } | undefined> {
        const failed = this.#failedSendings.get(conversationId);

        this.#failedSendings.delete(conversationId);

        if (failed === undefined) {
            return undefined;
        }

        const schedules = await this.list(conversationId);

        return {
            schedule: schedules.find((item) => String(item.taskId) === failed.task),
            error: failed.error,
        };
    }

    /** A conversation's schedules, soonest first. */
    async list(conversationId: ConversationId): Promise<Schedule[]> {
        const items = Object.values(
            (await this.#app.harness.snapshot(ScheduleDoc, conversationId, context))?.items ?? {},
        );

        return items.sort((a, b) => a.next - b.next);
    }
}
