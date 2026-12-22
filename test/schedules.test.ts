// Scheduled messages: reading times as people write them, and durable tasks that send them later, across restarts.
import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    recordCost,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { AuthorsDoc, ChatDoc, type Schedule, ScheduleDoc } from "../src/server/docs.ts";
import { runningBoard } from "../src/server/running.ts";
import { sendingRequest } from "../src/server/schedules.ts";
import {
    describeMoment,
    describeRepeat,
    nextClockTime,
    parseWhen,
    zonedMoment,
} from "../src/server/when.ts";

const iso = (moment: number) => new Date(moment).toISOString();
/** Sunday, October 4, 2026, 10:00 in Chicago (15:00 UTC). */
const sunday = Date.UTC(2026, 9, 4, 15, 0);
const chicago = "America/Chicago";

test("times read the way people write them, in their time zone", () => {
    const when = (text: string) => {
        const parsed = parseWhen(text, sunday, chicago);

        return [
            iso(parsed.next),
            parsed.every === undefined ? "once" : describeRepeat(parsed.every),
            parsed.rest,
        ];
    };

    assert.deepEqual(when("in 30m check the build"), [
        "2026-10-04T15:30:00.000Z",
        "once",
        "check the build",
    ]);
    assert.deepEqual(
        when("7:00 x"),
        ["2026-10-05T12:00:00.000Z", "once", "x"],
        "7:00 has passed today: tomorrow",
    );
    assert.deepEqual(when("every weekday 8:00 x"), [
        "2026-10-05T13:00:00.000Z",
        "weekdays at 08:00",
        "x",
    ]);

    for (const [text, problem] of [
        ["every 5m x", /at most every 10 minutes/],
        // Past what a date holds: the add reply and every list after it would throw (pi-pocket 62052188).
        ["every 100000000 days x", /366 days/],
        ["every 999999999999m x", /366 days/],
        ["soon x", /Say when/],
    ] as const) {
        assert.throws(() => parseWhen(text, sunday, chicago), problem, text);
    }

    // One stored before the cap still lists.
    assert.equal(describeMoment(9e15, chicago, sunday), "never (too far ahead)");
});

test("clock times hold across daylight saving changes", () => {
    assert.equal(
        iso(zonedMoment(2026, 3, 8, 2, 30, chicago)),
        "2026-03-08T08:30:00.000Z",
        "skipped 2:30 becomes 3:30",
    );
    assert.equal(
        iso(zonedMoment(2026, 11, 1, 1, 30, chicago)),
        "2026-11-01T06:30:00.000Z",
        "a 1:30 that happens twice is the first",
    );
    // Every day at 8:00 in Chicago, from the Saturday before clocks go back.
    const saturday = nextClockTime(Date.UTC(2026, 9, 31, 12), "08:00", undefined, chicago);
    const sundayAfter = nextClockTime(saturday, "08:00", undefined, chicago);

    assert.deepEqual(
        [iso(saturday), iso(sundayAfter)],
        ["2026-10-31T13:00:00.000Z", "2026-11-01T14:00:00.000Z"],
    );
});

/** Pi schedules its own follow-up, lists, and cancels, as the last message asks. */
const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);
    const call = (args: Parameters<typeof fauxToolCall>[1]) =>
        fauxAssistantMessage([fauxToolCall("schedule", args)], { stopReason: "toolUse" });

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text}`)]);
    }

    if (text.endsWith("remind yourself")) {
        return call({ action: "add", when: "in 15m", message: "look at the deploy again" });
    }

    if (text.endsWith("list them")) {
        return call({ action: "list" });
    }

    const cancel = /cancel (\w+)$/.exec(text)?.[1];

    if (cancel !== undefined) {
        return call({ action: "cancel", id: cancel });
    }

    const paused = /(pause|resume) (\w+)(?: because (.+))?$/.exec(text);

    if (paused !== null) {
        return call({
            action: paused[1]!,
            id: paused[2]!,
            ...(paused[3] === undefined ? {} : { reason: paused[3] }),
        });
    }

    if (text.includes("quota ping")) {
        return fauxAssistantMessage([], {
            stopReason: "error",
            errorMessage: "Monthly usage limit reached. Try again in 3 hours.",
        });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

const model = scriptedModel(route);
const dataDir = join(root, "data");
let app: App;
/** How far ahead of the real time the server's clock is. */
let ahead = 0;

before(async () => {
    app = await openApp(model, dataDir);
});

after(async () => {
    await app?.close();
    cleanUp();
});

/** Restart the server with its clock `minutes` further ahead. Returns the server's time as it starts. */
async function restartLater(minutes: number): Promise<number> {
    await app.close();
    ahead += minutes * 60_000;
    const offset = ahead;
    const startsAt = Date.now() + offset;

    app = await openApp(model, dataDir, () => Date.now() + offset);

    return startsAt;
}

async function say(id: ConversationId, text: string, user = owner(app)): Promise<void> {
    const { submissionId } = await app.commands.submit(id, user, {
        text,
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
}

async function userTexts(id: ConversationId): Promise<string[]> {
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        100,
        undefined,
        context,
    );

    return page.items
        .filter((entry) => entry.kind === "pi.user")
        .map((entry) => JSON.stringify(entry.model));
}

/** What a run of a schedule's time that crashed after its send leaves: the message, sent, and nothing written down. */
async function sentBeforeACrash(
    id: ConversationId,
    schedule: Schedule,
    run: number,
): Promise<void> {
    await (await app.harness.conversation(id, context))!.submit(
        {
            type: "input",
            content: schedule.content,
            whenBusy: "followUp",
            requestId: sendingRequest(schedule, String(run)),
        },
        context,
    );
}

/** Put a session over its spend limit: $2 spent of $1. */
async function overSpendLimit(id: ConversationId): Promise<void> {
    await app.spend.setSessionBudget(owner(app), id, 1);
    await recordCost(app, id, 2);
    await until(() => app.spend.sessionSpent(id) === 2, "the spend to be known");
}

const items = async (id: ConversationId) =>
    Object.values((await app.harness.snapshot(ScheduleDoc, id, context))?.items ?? {});

test("a scheduled message goes out at its time, also after a restart, once; a repeat goes back to sleep", async () => {
    const id = await newSession(app);
    const once = await app.commands.schedule(id, owner(app), {
        when: "in 10m check the build",
        zone: "UTC",
    });

    assert.equal(once.text, "check the build");
    assert.equal(once.content, "[scheduled] check the build");
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 20m ping",
        zone: "UTC",
    });

    const sleeping = async () => (await app.harness.getTask(once.taskId, context))?.state;

    await until(async () => (await sleeping())?.status === "sleeping", "the durable sleep");
    assert.deepEqual(await sleeping(), {
        status: "sleeping",
        until: once.next,
        checkpoint: { phase: "send" },
    });
    await restartLater(1);
    assert.deepEqual(await sleeping(), {
        status: "sleeping",
        until: once.next,
        checkpoint: { phase: "send" },
    });
    assert.equal((await userTexts(id)).length, 0, "no early message after a restart");

    // Eleven minutes on, after another restart: the first goes out, the repeat waits.
    await restartLater(10);
    await until(
        async () =>
            (await userTexts(id)).some((text) => text.includes("[scheduled] check the build")),
        "the scheduled message to go out",
    );
    await until(async () => (await items(id)).length === 1, "the sent one to be done");
    assert.equal((await items(id))[0]?.id, repeat.id);
    // It went out as the owner's message: who set it up.
    const page = await (await app.harness.conversation(id, context))!.entries(
        {},
        100,
        undefined,
        context,
    );
    const sent = page.items.find(
        (entry) =>
            entry.kind === "pi.user" && JSON.stringify(entry.model).includes("check the build"),
    )!;

    await until(
        async () =>
            (await app.harness.snapshot(AuthorsDoc, id, context))?.entries[String(sent.id)] ===
            owner(app).id,
        "the owner to be its author",
    );
    // A restart in the middle of sending runs that phase again, and it sends with the same request id: Pi Durable
    // takes that message once.
    const conversation = (await app.harness.conversation(id, context))!;

    await conversation.submit(
        {
            type: "input",
            content: once.content,
            whenBusy: "followUp",
            requestId: `u:${owner(app).id}:schedule-${String(once.taskId)}-0`,
        },
        context,
    );
    assert.equal(
        (await userTexts(id)).filter((text) => text.includes("[scheduled] check the build")).length,
        1,
    );

    // Ten minutes later: the repeat goes out once and sleeps until 20 minutes after it went out.
    const sentAt = await restartLater(10);

    await until(async () => (await items(id))[0]?.runs === 1, "the repeat to go out");
    const [next] = await items(id);

    assert.ok(
        next!.next >= sentAt + 20 * 60_000,
        "20 minutes after it went out, not after when it was due",
    );
    // Sent while Pi may still be answering, it waits in the queue a moment before it is in the transcript.
    await until(
        async () => (await userTexts(id)).some((text) => text.includes("[scheduled] ping")),
        "the repeat's message",
    );
    assert.equal(
        (await userTexts(id)).filter((text) => text.includes("[scheduled] ping")).length,
        1,
    );
    assert.equal(
        (await userTexts(id)).filter((text) => text.includes("[scheduled] check the build")).length,
        1,
        "never twice",
    );
    await app.commands.cancelSchedule(id, owner(app), repeat.id);
    assert.deepEqual(await items(id), []);
});

test("a repeat whose run hit a quota that resets hours away waits it out (rakazo 800edb462)", async () => {
    const id = await newSession(app);
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 20m quota ping",
        zone: "UTC",
    });
    const sent = async () =>
        (await userTexts(id)).filter((text) => text.includes("[scheduled] quota ping")).length;

    // The first goes out and fails: the limit resets in 3 hours.
    await restartLater(21);
    await until(async () => (await sent()) === 1 && !app.isBusy(id), "the first run");
    await until(async () => (await items(id))[0]?.runs === 1, "the repeat to sleep");
    const first = (await items(id))[0]!.next;

    // Twenty minutes on, the repeat holds: no run that would fail the same way.
    await restartLater(21);
    await until(async () => (await items(id))[0]!.next > first, "the held tick");
    assert.equal(await sent(), 1, "held while the quota is out");
    assert.equal((await items(id))[0]?.runs, 1, "a held time is no run");
    // Past the reset, it goes out again.
    await restartLater(180);
    await until(async () => (await sent()) === 2, "the run after the reset");
    await app.commands.cancelSchedule(id, owner(app), repeat.id);
});

test("a time held for a quota still counts a message a crashed run of it sent", async () => {
    const id = await newSession(app);
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 20m quota ping",
        zone: "UTC",
    });
    const sent = async () =>
        (await userTexts(id)).filter((text) => text.includes("[scheduled] quota ping")).length;

    await restartLater(21);
    await until(async () => (await sent()) === 1 && !app.isBusy(id), "the first run");
    await until(async () => (await items(id))[0]?.runs === 1, "the repeat to sleep");
    const schedule = (await items(id))[0]!;

    // A run of the next time sent its message, then the server stopped before it wrote that down: the run again
    // finds the quota out, and must count the message, so the time after the reset does not reuse its request id.
    await sentBeforeACrash(id, schedule, 1);
    await until(async () => (await sent()) === 2 && !app.isBusy(id), "the crashed run's message");
    await restartLater(21);
    await until(async () => (await items(id))[0]!.next > schedule.next, "the held tick");
    assert.equal((await items(id))[0]?.runs, 2, "the message that went out counts");
    assert.equal(await sent(), 2, "not sent twice");
    // Past the reset, a new message goes out.
    await restartLater(180);
    await until(async () => (await sent()) === 3, "the run after the reset");
    await app.commands.cancelSchedule(id, owner(app), repeat.id);
});

test("a quota hold is its provider's: a session moved to another provider runs", async () => {
    const id = await newSession(app);
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 20m quota ping",
        zone: "UTC",
    });
    const sent = async () =>
        (await userTexts(id)).filter((text) => text.includes("[scheduled] quota ping")).length;

    await restartLater(21);
    await until(async () => (await sent()) === 1 && !app.isBusy(id), "the first run");
    await until(async () => (await items(id))[0]?.runs === 1, "the repeat to sleep");
    // Another provider's quota is not out: the next tick sends, an hour and more before faux's reset.
    await (
        await app.conversation(id)
    ).configure({ model: { provider: "elsewhere", modelId: "other-1" } }, context);
    await restartLater(21);
    // Sent, not held: a held tick keeps no sending.
    await until(async () => (await items(id))[0]?.runs === 2, "the next tick");
    assert.equal((await items(id))[0]?.history?.length, 2);
    await app.commands.cancelSchedule(id, owner(app), repeat.id);
});

test("the schedule tool's list says why a repeat did not run: its last failure, and a hold for a quota (rakazo 4a146ae19)", async () => {
    const id = await newSession(app);
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 20m quota ping",
        zone: "UTC",
    });
    const quiet = await app.commands.schedule(id, owner(app), {
        when: "every 3h quiet",
        zone: "UTC",
    });

    const listed = async () => {
        await say(id, "list them");

        const text = JSON.stringify(await app.transcripts.allEntries(id as never, true));

        return text.slice(text.lastIndexOf("tool said"));
    };

    await loadTools(app, id, "schedule");
    assert.doesNotMatch(await listed(), /last run failed/, "nothing has run yet");
    await restartLater(21);
    await until(
        async () => (await items(id)).find((item) => item.id === repeat.id)?.runs === 1,
        "the first run",
    );
    await until(() => !app.isBusy(id), "the run to end");

    const failed = await listed();

    assert.match(failed, /last run failed: Monthly usage limit reached/);
    assert.match(failed, /held until its quota resets/);
    assert.equal(failed.match(/last run failed/g)?.length, 1, "only the repeat that failed");
    await app.commands.cancelSchedule(id, owner(app), repeat.id);
    await app.commands.cancelSchedule(id, owner(app), quiet.id);
});

test("Pi schedules, lists, and cancels its own messages with its tool", async () => {
    const id = await newSession(app);

    await loadTools(app, id, "schedule");

    await say(id, "remind yourself");
    const [mine] = await items(id);

    assert.equal(mine?.text, "look at the deploy again");
    assert.equal(mine?.by, undefined, "Pi set it");
    await say(id, "list them");
    await say(id, `cancel ${mine!.id}`);
    assert.deepEqual(await items(id), []);
});

test("a schedule Pi sets up is the work of whom it worked for, and is cancelled once they may not steer", async () => {
    const id = await newSession(app);

    await loadTools(app, id, "schedule");
    const hal = app.config.addUser("Hal", "guest").user;
    const ida = app.config.addUser("Ida", "guest").user;

    await say(id, "remind yourself", hal);
    await say(id, "remind yourself", ida);
    await say(id, "something else");
    // In no order: the schedules are kept by their ids, which are random.
    const whose = [hal.id, ida.id];

    assert.deepEqual(
        (await items(id))
            .map((each) => [each.by, each.requestedBy])
            .sort((a, b) => whose.indexOf(String(a[1])) - whose.indexOf(String(b[1]))),
        [
            [undefined, hal.id],
            [undefined, ida.id],
        ],
        "Pi's, for Hal and for Ida",
    );
    app.config.updateUser(ida.id, { role: "viewer" });

    await restartLater(16);
    await until(
        async () => (await items(id)).length === 0,
        "Hal's to go out and Ida's to be cancelled",
    );
    await until(() => !app.isBusy(id), "Pi to answer");
    assert.equal(
        app.attribution.requesterOf(id),
        hal.id,
        "the owner wrote last, but Pi works for Hal now",
    );
});

test("people need the right to steer to schedule", async () => {
    const id = await newSession(app);
    const viewer = app.config.addUser("Vee", "viewer").user;

    await assert.rejects(app.commands.schedule(id, viewer, { when: "in 10m x" }), { status: 403 });
});

test("a schedule is cancelled once its person may not steer anymore or a limit is reached", async () => {
    const id = await newSession(app);
    const gus = app.config.addUser("Gus", "guest").user;

    await app.commands.schedule(id, gus, { when: "in 10m from Gus", zone: "UTC" });
    await app.commands.schedule(id, owner(app), { when: "in 10m from the owner", zone: "UTC" });
    app.config.updateUser(gus.id, { role: "viewer" });
    await overSpendLimit(id);
    await assert.rejects(app.commands.schedule(id, owner(app), { when: "in 10m one more" }), {
        status: 409,
        message: /spend limit/,
    });

    await restartLater(11);
    await until(async () => (await items(id)).length === 0, "both to be cancelled");
    assert.deepEqual(
        (await userTexts(id)).filter((text) => text.includes("[scheduled]")),
        [],
        "neither went out",
    );
});

test("a repeat skips its times while a spend limit is reached, and goes out again once it is raised (pi-pocket c7ed30fb)", async () => {
    const id = await newSession(app);
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 20m budget ping",
        zone: "UTC",
    });

    await overSpendLimit(id);

    const item = async () =>
        (await app.harness.snapshot(ScheduleDoc, id, context))?.items[repeat.id];
    const skipLines = async () =>
        ((await app.harness.snapshot(ChatDoc, id, context))?.messages ?? [])
            .filter(
                (each) => each.kind === "event" && each.text.startsWith("skipped “budget ping”"),
            )
            .map((each) => each.text);

    await restartLater(21);
    await until(async () => (await item())?.skipped === 1, "the first time to be skipped");
    await restartLater(20);
    await until(async () => (await item())?.skipped === 2, "the second time to be skipped");
    assert.deepEqual(
        await skipLines(),
        ["skipped “budget ping” 2 times: this session reached its $1.00 spend limit."],
        "one line, counted, that says why",
    );
    assert.equal((await item())?.runs, 0, "nothing went out");
    assert.equal(
        (await item())?.skipReason,
        "this session reached its $1.00 spend limit",
        "the sheet and Pi's list say why, not the queue",
    );
    const held = (await runningBoard(app, owner(app))).schedules.find(
        (each) => each.id === repeat.id,
    );

    assert.equal(held?.held, "this session reached its $1.00 spend limit");
    assert.equal(held?.skips, true, "Running now says it skips, not that it is cancelled");

    // Raising the limit is enough: the next time goes out.
    await app.spend.setSessionBudget(owner(app), id, 10);
    await restartLater(20);
    await until(
        async () => (await userTexts(id)).some((text) => text.includes("[scheduled] budget ping")),
        "the repeat to go out once the limit is raised",
    );
    await until(async () => (await item())?.runs === 1, "its run to count");
});

test("a repeat Pi pauses sends nothing until a person resumes it, and says why", async () => {
    const id = await newSession(app);
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 20m inbox ping",
        zone: "UTC",
    });
    const once = await app.commands.schedule(id, owner(app), { when: "in 5h once", zone: "UTC" });
    const item = async () => (await items(id)).find((each) => each.id === repeat.id);
    const sent = async () =>
        (await userTexts(id)).filter((text) => text.includes("[scheduled] inbox ping")).length;

    await loadTools(app, id, "schedule");
    await say(id, `pause ${once.id} because it can`);
    assert.equal((await items(id)).find((each) => each.id === once.id)?.paused, undefined);
    await say(id, `pause ${repeat.id}`);
    assert.equal((await item())?.paused, undefined, "a pause says what the person has to do");
    await say(id, `pause ${repeat.id} because sign in to Gmail again`);
    assert.equal((await item())?.paused?.reason, "sign in to Gmail again");

    const before = (await item())!.next;

    await restartLater(21);
    await until(async () => (await item())!.next > before, "its time to pass");
    assert.equal(await sent(), 0);
    assert.equal((await item())?.skipped, undefined, "a pause is not counted as skips");
    assert.equal(
        (await runningBoard(app, owner(app))).schedules.find((each) => each.id === repeat.id)?.held,
        "paused: sign in to Gmail again",
    );

    await app.commands.resumeSchedule(id, owner(app), repeat.id);
    assert.equal((await item())?.paused, undefined);
    await restartLater(21);
    await until(async () => (await sent()) === 1, "it to go out again");
    await app.schedules.cancel(id, once.id);
});

test("a time its crashed run sent counts as sent, though a spend limit is reached now", async () => {
    const id = await newSession(app);
    const repeat = await app.commands.schedule(id, owner(app), {
        when: "every 20m crossed ping",
        zone: "UTC",
    });
    const schedule = (await items(id))[0]!;

    // A run of the first time sent its message, which crossed the limit, then the server stopped before it wrote that
    // down: the run again finds the limit reached, and must count the message as sent, not skip the time.
    await sentBeforeACrash(id, schedule, 0);
    await overSpendLimit(id);
    await restartLater(21);
    await until(async () => (await items(id))[0]!.next > schedule.next, "the replayed tick");
    const item = (await items(id))[0]!;

    assert.equal(item.runs, 1, "the message that went out counts");
    assert.equal(item.skipped, undefined, "the time is not skipped");
    assert.equal(
        item.history?.at(-1)?.requestId,
        sendingRequest(schedule, "0"),
        "and is in its history",
    );
    await app.commands.cancelSchedule(id, owner(app), repeat.id);
});

test("two repeats skipping at a spend limit count their skips each in one line, not a line a time", async () => {
    const id = await newSession(app);
    const first = await app.commands.schedule(id, owner(app), {
        when: "every 20m alpha",
        zone: "UTC",
    });
    const second = await app.commands.schedule(id, owner(app), {
        when: "every 20m beta",
        zone: "UTC",
    });

    await overSpendLimit(id);
    const lines = async () =>
        ((await app.harness.snapshot(ChatDoc, id, context))?.messages ?? [])
            .filter((each) => each.kind === "event" && each.text.startsWith("skipped"))
            .map((each) => each.text)
            .sort();

    for (const times of [1, 2, 3]) {
        await restartLater(times === 1 ? 21 : 20);
        await until(
            async () => (await items(id)).every((item) => item.skipped === times),
            `both to skip ${String(times)} times`,
        );
    }

    assert.deepEqual(await lines(), [
        "skipped “alpha” 3 times: this session reached its $1.00 spend limit.",
        "skipped “beta” 3 times: this session reached its $1.00 spend limit.",
    ]);
    await app.commands.cancelSchedule(id, owner(app), first.id);
    await app.commands.cancelSchedule(id, owner(app), second.id);
});

test("archiving a session says how many repeating schedules keep running there", async () => {
    const id = await newSession(app);

    await app.commands.schedule(id, owner(app), { when: "in 10m once", zone: "UTC" });
    await app.commands.schedule(id, owner(app), { when: "every 20m ping", zone: "UTC" });
    assert.deepEqual(await app.commands.updateSession(id, owner(app), { archived: true }), {
        repeating: 1,
    });
    assert.equal((await items(id)).length, 2, "archiving cancels nothing");
});
