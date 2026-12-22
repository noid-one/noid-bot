// A quota's reset, read from a provider's error: hours away is a quota to wait out; seconds away is Pi's to retry.
import assert from "node:assert/strict";
import { test } from "node:test";
import { errorWords } from "../src/server/noid/claude-cli.ts";
import { modelFailure, quotaReset } from "../src/server/provider-errors.ts";

const at = Date.UTC(2026, 9, 30, 12);
const HOUR = 60 * 60_000;

test("a quota names its reset as a wait or an epoch; a short rate limit or none is no quota", () => {
    assert.equal(quotaReset("429 Usage limit reached. Try again in 3 hours.", at), at + 3 * HOUR);
    assert.equal(quotaReset('429 {"resets_in_seconds": 7200}', at), at + 2 * HOUR);
    assert.equal(
        quotaReset(`quota exceeded; x-ratelimit-reset: ${String((at + 5 * HOUR) / 1000)}`, at),
        at + 5 * HOUR,
    );
    assert.equal(quotaReset("429 rate limit, retry-after: 20", at), undefined, "seconds away");
    assert.equal(quotaReset("quota exceeded, try again in 2 days", at), undefined, "past a day");
    assert.equal(quotaReset("Try again in 3 hours.", at), undefined, "not a limit");
    assert.equal(quotaReset("prompt is too long", at), undefined);
});

test("Claude Code names its reset by the clock, as its error reaches a schedule", () => {
    const hit = Date.parse("2026-11-08T10:14:00Z");
    const said = errorWords("You've hit your weekly limit · resets 2pm (Europe/London)");

    assert.match(said, /usage limit is reached; it resets 2pm \(Europe\/London\)/);
    assert.equal(quotaReset(said, hit), Date.parse("2026-11-08T14:00:00Z"));
    assert.ok(modelFailure("model_error", said), "a subagent's model is the problem, not its task");
    // Past midnight, in the zone it names.
    assert.equal(
        quotaReset("You've hit your session limit · resets 1:30am (America/New_York)", hit),
        Date.parse("2026-11-09T06:30:00Z"),
    );
    // A date is days away: not one to keep. A zone or an hour that is none is not guessed.
    assert.equal(
        quotaReset("hit your weekly limit · resets Nov 12, 2pm (Europe/London)", hit),
        undefined,
    );
    assert.equal(quotaReset("hit your weekly limit · resets 2pm (Mars/Base)", hit), undefined);
    assert.equal(quotaReset("hit your weekly limit · resets 14pm (Europe/London)", hit), undefined);
    assert.match(errorWords("Claude AI usage limit reached"), /it resets later/);
});
