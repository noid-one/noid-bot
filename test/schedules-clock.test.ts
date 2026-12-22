// A clock that jumps ahead, as after the machine slept: a scheduled message due meanwhile goes out at once
// (src/server/app.ts, `#watchClock`; Pi Pocket 55df9a52, 7c2bfabf, 5fd8fcaf).
import {
    type App,
    cleanUp,
    lastText,
    context,
    home,
    newSession,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { ScheduleDoc } from "../src/server/docs.ts";

let app: App | undefined;

after(async () => {
    await app?.close();
    cleanUp();
});

test("a scheduled message due while the machine slept goes out once it wakes, not when the old timer ends", async () => {
    const { PocketApp } = await import("../src/server/app.ts");
    const model = scriptedModel();
    let offset = 0;

    app = await PocketApp.open({
        dataDir: join(root, "data"),
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        now: () => Date.now() + offset,
        clockCheckMs: 50,
    });
    const id = await newSession(app);
    const schedule = await app.commands.schedule(id, owner(app), {
        when: "in 30m check the build",
        zone: "UTC",
    });

    await until(
        async () =>
            (await app!.harness.getTask(schedule.taskId, context))?.state.status === "sleeping",
        "the durable sleep",
    );
    // The server's own start-up work is done first: any pass of the scheduler would see the sleep due.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    // A suspend of 31 minutes: the wall clock jumps, and the timer, on the monotonic clock, still has 30 minutes to go.
    offset += 31 * 60_000;
    await until(
        async () =>
            (await app!.harness.snapshot(ScheduleDoc, id, context))?.items[schedule.id] ===
            undefined,
        "the message to go out",
        3_000,
    );
    assert.ok(Date.now() + offset >= schedule.next);
});

test("a scheduled message whose time comes after the machine woke goes out at its time, not when the old timer ends", async () => {
    await app?.close();
    const { PocketApp } = await import("../src/server/app.ts");
    const model = scriptedModel();
    let offset = 0;

    app = await PocketApp.open({
        dataDir: join(root, "data-2"),
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        now: () => Date.now() + offset,
        clockCheckMs: 50,
    });
    const id = await newSession(app);
    const schedule = await app.commands.schedule(id, owner(app), {
        when: "in 30m check the build",
        zone: "UTC",
    });

    await until(
        async () =>
            (await app!.harness.getTask(schedule.taskId, context))?.state.status === "sleeping",
        "the durable sleep",
    );
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    // A suspend that ends 2 seconds before the time: the timer, on the monotonic clock, still has 30 minutes to go.
    offset += schedule.next - (Date.now() + offset) - 2_000;
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.notEqual(
        (await app.harness.snapshot(ScheduleDoc, id, context))?.items[schedule.id],
        undefined,
        "not before its time",
    );
    await until(
        async () =>
            (await app!.harness.snapshot(ScheduleDoc, id, context))?.items[schedule.id] ===
            undefined,
        "the message to go out at its time",
        4_000,
    );
    assert.ok(Date.now() + offset >= schedule.next);
});

test("a schedule due while the server starts waits for the start: its own work comes first", async () => {
    await app?.close();
    const { PocketApp } = await import("../src/server/app.ts");
    const { Desktop } = await import("../src/server/noid/desktop.ts");
    let answeredAt: number | undefined;
    // Pi's answer to the scheduled message says when it went out.
    const model = scriptedModel((request) => {
        const { text } = lastText(request as never);

        if (text.includes("[scheduled] check the build")) {
            answeredAt ??= Date.now();
        }

        return fauxAssistantMessage([fauxText("ok")]);
    });
    const dataDir = join(root, "data-3");
    let offset = 0;
    const open = () =>
        PocketApp.open({
            dataDir,
            defaultCwd: work,
            supervised: false,
            log: () => {},
            configureModels: (models) => models.registerNativeProvider(model.provider),
            home,
            now: () => Date.now() + offset,
            clockCheckMs: 50,
        });

    app = await open();
    const id = await newSession(app);
    const schedule = await app.commands.schedule(id, owner(app), {
        when: "in 30m check the build",
        zone: "UTC",
    });

    await app.close();
    // The server starts again 300 ms before the time, and the last of its start-up work takes a second.
    offset = schedule.next - Date.now() - 300;
    const { restore } = Desktop.prototype;
    let startedAt: number | undefined;

    Desktop.prototype.restore = async function (this: InstanceType<typeof Desktop>) {
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await restore.call(this);
        startedAt = Date.now();
    };

    try {
        app = await open();
    } finally {
        Desktop.prototype.restore = restore;
    }

    await until(
        () => answeredAt !== undefined,
        "the message to go out once the server started",
        3_000,
    );
    assert.ok(answeredAt! >= startedAt!, "nothing went out before the start was done");
});
