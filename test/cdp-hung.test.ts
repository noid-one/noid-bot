// noid: a browser that stops answering (Chromium frozen, its socket still open) is let go of, so the next call
// connects again and the computer's browser is started afresh, instead of every call timing out on the old one.
import { until } from "./helpers.ts";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Chromium } from "../src/server/browser/cdp.ts";

/** `docker exec -i … cdp-bridge.py` with a browser behind it: answers until `hang`, and slow ones never. */
function bridge() {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const state = { hung: false, killed: false, slow: new Set<string>() };
    let pending = "";

    stdin.setEncoding("utf8");
    stdin.on("data", (chunk: string) => {
        pending += chunk;

        for (let end = pending.indexOf("\0"); end !== -1; end = pending.indexOf("\0")) {
            const message = JSON.parse(pending.slice(0, end));

            pending = pending.slice(end + 1);

            if (!state.hung && !state.slow.has(message.method)) {
                const result =
                    message.method === "Browser.getVersion" ? { userAgent: "Chrome/1" } : {};

                stdout.write(`${JSON.stringify({ id: message.id, result })}\0`);
            }
        }
    });

    const child = Object.assign(new EventEmitter(), {
        stdin,
        stdout,
        exitCode: null as number | null,
        signalCode: null as string | null,
        kill() {
            state.killed = true;
            child.signalCode = "SIGTERM";
            child.emit("exit", null, "SIGTERM");

            return true;
        },
    });

    return { child: child as any, state };
}

test("a browser that stops answering is let go of, and its bridge stopped", async () => {
    const { child, state } = bridge();
    const chromium = await Chromium.over(child, "the computer's browser");

    state.hung = true;
    await assert.rejects(
        chromium.connection.send("Page.navigate", {}, undefined, 50),
        /did not answer Page\.navigate in time/,
    );
    await until(async () => chromium.connection.closed, "the connection to end", 10_000);
    assert.ok(state.killed, "the bridge was stopped");
    await assert.rejects(chromium.connection.send("Browser.getVersion"), /stopped answering/);
});

test("a slow call to a browser that still answers keeps the connection", async () => {
    const { child, state } = bridge();
    const chromium = await Chromium.over(child, "the computer's browser");

    state.slow.add("Runtime.evaluate");
    await assert.rejects(
        chromium.connection.send("Runtime.evaluate", {}, undefined, 50),
        /did not answer Runtime\.evaluate in time/,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(chromium.connection.closed, false);
    assert.equal(state.killed, false);
    assert.equal((await chromium.connection.send("Browser.getVersion")).userAgent, "Chrome/1");
});

test("the owner's own Chrome, which noid cannot start again, is not let go of when it stops answering", async () => {
    const { child, state } = bridge();
    const chromium = await Chromium.over(child, "your Chrome", false);

    state.hung = true;
    await assert.rejects(
        chromium.connection.send("Page.navigate", {}, undefined, 50),
        /did not answer Page\.navigate in time/,
    );
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(chromium.connection.closed, false);
    assert.equal(state.killed, false);
});
