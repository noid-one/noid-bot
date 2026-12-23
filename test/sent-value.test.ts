// What an artifact's page sent, as people read it (`web/sent-value.js`): words in the chat, one line elsewhere.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readSent, sentLine } from "../web/sent-value.js";

const at = Date.parse("2026-12-23T19:36:28.400Z");
const rows = (value: unknown) =>
    readSent(value, { at }).rows.map(({ label, text }) => [label, text]);

test("a choice is what was chosen, without when it was sent", () => {
    const value = { choice: "go home", at: "2026-12-23T19:36:27.851Z" };

    assert.deepEqual(readSent(value, { at }), { main: "go home", rows: [] });
    assert.equal(sentLine(JSON.stringify(value)), "go home");
    assert.deepEqual(readSent("12A"), { main: "12A", rows: [] });
    assert.deepEqual(readSent(["red", "blue"]), { main: "red, blue", rows: [] });
    assert.deepEqual(readSent(true), { main: "Yes", rows: [] });
});

test("a form is a line per answer, its names in words", () => {
    assert.deepEqual(
        rows({
            firstName: "Ana",
            seat_count: 2,
            window: true,
            notes: "",
            userID: 7,
            "Your age": 31,
        }),
        [
            ["First name", "Ana"],
            ["Seat count", "2"],
            ["Window", "Yes"],
            ["Notes", "None"],
            ["User ID", "7"],
            ["Your age", "31"],
        ],
    );
    assert.deepEqual(
        readSent({ action: "buy", items: [{ name: "Tea", qty: 2 }, { name: "Jam" }] }),
        {
            main: "buy",
            rows: [{ label: "Items", text: "Name: Tea, Qty: 2; Name: Jam" }],
        },
    );
    assert.equal(sentLine('{"choice":"b","why":["x","y"]}'), "b · Why: x, y");
});

test("a time or an id someone may have picked stays, and nothing is ever left empty", () => {
    assert.deepEqual(rows({ time: "2026-12-25T10:00:00.000Z" }), [
        ["Time", "2026-12-25T10:00:00.000Z"],
    ]);
    assert.deepEqual(rows({ date: "2026-12-23", id: "seat-12A" }), [
        ["Date", "2026-12-23"],
        ["Id", "seat-12A"],
    ]);
    assert.deepEqual(rows({ ts: at }), [["Ts", String(at)]]);
    assert.deepEqual(
        rows({ name: "Ana", requestId: "0f8fad5b-d9cb-469f-a165-70867728950e", ts: at }),
        [["Name", "Ana"]],
    );
    assert.equal(
        readSent({ time: "2026-12-25T10:00:00.000Z" }, { at, date: () => "Christmas" }).rows[0]!
            .text,
        "Christmas",
    );
    assert.deepEqual(readSent({}), { main: "None", rows: [] });
    assert.deepEqual(readSent([]), { main: "None", rows: [] });
    assert.deepEqual(readSent(null), { main: "None", rows: [] });
});
