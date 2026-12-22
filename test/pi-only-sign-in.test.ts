// The Google AI Ultra plan signs in with Pi's own Google client, which Google approved for Pi alone: noid does not list
// it, and refuses its sign-in (Pi Pocket eca0978f).
import { cleanUp, openApp, owner, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";

after(cleanUp);

test("the Google AI Ultra sign-in is neither listed nor started; Google's API key is", async () => {
    const app = await openApp(scriptedModel());

    try {
        assert.ok(app.models.getProvider("google-ai-ultra"), "Pi has it");
        const ids = app.providers.list(true).map((provider) => provider.id);

        assert.ok(!ids.includes("google-ai-ultra"));
        assert.ok(ids.includes("google"));

        for (const type of ["oauth", "api_key"] as const) {
            assert.throws(() => app.providers.startLogin(owner(app), "google-ai-ultra", type), {
                status: 400,
            });
        }
    } finally {
        await app.close();
    }
});
