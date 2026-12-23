// noid: a real-model eval of whether pages people ask for talk back. Each case is one plain message in a new session of
// a real app, on a small model through Claude Code (`noid/claude-cli.ts`), and passes when the newest version of the
// page does what the case wants and sits where it should. Usage:
//   node test/artifact-send-eval.ts [reps] [claude-code model] [--only=button,calculator] [--out=pages.json]
// It spends the Claude plan's usage: haiku by default, thinking medium, about three requests a case.
import { cleanUp, fakeTab, openApp, owner, say, scriptedModel, until, work } from "./helpers.ts";
import { writeFileSync } from "node:fs";
import {
    CLAUDE_CLI_PROVIDER,
    claudeBinary,
    claudeCliProvider,
} from "../src/server/noid/claude-cli.ts";

const CASES = [
    { id: "button", message: "create an artifact with a button that say go for it", talks: true },
    {
        id: "choice",
        message: "make a page where I can pick one of three names for my cat",
        talks: true,
    },
    { id: "calculator", message: "make me a small tip calculator page", talks: false },
];

const [reps = "1", model = "haiku"] = process.argv
    .slice(2)
    .filter((each) => !each.startsWith("--"));
const flag = (name: string) =>
    process.argv.find((each) => each.startsWith(`--${name}=`))?.slice(name.length + 3);
const only = flag("only")?.split(",");
const binary = await claudeBinary();

if (binary === undefined) {
    throw new Error("No claude command on this machine");
}

const faux = scriptedModel();
const app = await openApp(faux);

app.models.registerNativeProvider(claudeCliProvider(binary).provider);

const runs = CASES.filter((each) => only?.includes(each.id) ?? true).flatMap((each) =>
    Array.from({ length: Number(reps) }, () => each),
);
const results = await Promise.all(
    runs.map(async ({ id: name, message, talks }) => {
        app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
        const { id } = await app.commands.createSession(owner(app), { cwd: work });

        await app.commands.configure(id, owner(app), {
            model: { provider: CLAUDE_CLI_PROVIDER, modelId: model },
            thinkingLevel: "medium",
        });
        const tab = fakeTab(id, owner(app));

        await app.attach(tab.client);
        await say(app, id, message);
        await until(() => !app.isBusy(id), "Pi to finish", 300_000);

        const items = (tab.field("artifacts") ?? []) as {
            id: string;
            versions: { version: number; inline?: boolean }[];
        }[];
        const made = items.at(-1);
        const body =
            made === undefined ? "" : (await app.artifactBody(id, made.id, undefined)).content;

        return {
            name,
            versions: made?.versions.length ?? 0,
            sends: /\bpi\s*\.\s*send\s*\(/.test(body),
            wanted: talks,
            inline: made?.versions.some((each) => each.inline === true) ?? false,
            beside: tab.events.some((each) => each.event === "artifact-open"),
            body,
        };
    }),
);

for (const { body, ...rest } of results) {
    console.log(JSON.stringify({ ...rest, size: body.length }));
}

const passed = results.filter(
    (each) => each.versions > 0 && each.sends === each.wanted && !each.inline,
);

console.log(`${passed.length}/${results.length} as wanted`);

if (flag("out") !== undefined) {
    writeFileSync(flag("out")!, JSON.stringify(results, null, 1));
}

await app.close();
cleanUp();
