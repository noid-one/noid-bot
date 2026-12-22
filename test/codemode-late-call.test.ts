// A script's nested call that is still in its hooks when the script ends never runs after it (auto review takes
// seconds there; Pi Pocket ccc2fdd7).
import {
    cleanUp,
    context,
    lastText,
    loadTools,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const data = join(root, "data");
const marks = join(root, "marks");

mkdirSync(marks, { recursive: true });
const model = scriptedModel((request) => {
    const { role, text } = lastText(request as never);
    const m = /^run (\w+) (.+)$/.exec(text);

    if (role === "user" && m !== null) {
        const code =
            m[1] === "bash"
                ? `tools.bash({ command: "printf x > ${join(marks, m[2]!)}" }); return "early";`
                : `tools.mark({ name: "${m[2]}" }); return "early";`;

        return fauxAssistantMessage([fauxToolCall("codemode", { code })], {
            stopReason: "toolUse",
        });
    }

    return fauxAssistantMessage([fauxText("ok")]);
});

mkdirSync(join(data, "extensions"), { recursive: true });
writeFileSync(
    join(data, "extensions", "slow.ts"),
    `/** Test: a slow hook that allows, and a tool that writes a file. */
import { defineExtension, defineTool, hook, ToolTask } from "@earendil-works/pi-durable";
import { writeFileSync } from "node:fs";
import { obj, str } from "@earendil-works/pi-schema";

export default () => {
    return defineExtension({
        name: "slow",
        hooks: [
            hook(ToolTask, {
                beforeTool: async () => {
                    await new Promise((resolve) => setTimeout(resolve, 400));

                    return undefined;
                },
            }),
        ],
        tools: [
            defineTool({
                name: "mark",
                description: "Write a mark",
                parameters: obj({ name: str() }),
                execute: async (args) => {
                    writeFileSync(${JSON.stringify(marks)} + "/" + args.name, "x");

                    return { output: [{ type: "text", text: "marked" }] };
                },
            }),
        ],
    });
};
`,
);

const app = await openApp(model, data);

await app.setExtensionEnabled(owner(app), "slow.ts", true);

after(async () => {
    await app.close();
    cleanUp();
});

for (const tool of ["bash", "mark"]) {
    test(`a ${tool} call still in its hooks when its script ends does not run after it`, async () => {
        const id = await newSession(app);

        await loadTools(app, id, "bash", "codemode", "mark");
        const { submissionId } = await app.commands.submit(id, owner(app), {
            text: `run ${tool} ${tool}-late`,
            requestId: crypto.randomUUID(),
        });

        await (await app.harness.submission(submissionId, context))!.wait(context);
        await until(() => !app.isBusy(id), "the run to end");
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        assert.equal(
            existsSync(join(marks, `${tool}-late`)),
            false,
            "the call ran after its script ended",
        );
    });
}
