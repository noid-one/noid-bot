/**
 * Ask: Pi asks you up to 4 questions on a card in the session, each with 2 to 4 answers to tap or one of your own, and
 * waits for your answer. It goes on with what you chose.
 */

import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import { pickedLabels } from "../asks.ts";
import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { AskField, PocketHost } from "../host.ts";
import { denyInTime, NOBODY_IN_TIME } from "../noid/approvals.ts";

const DESCRIPTION =
    "Ask the person 1 to 4 questions on a card, each with 2 to 4 answers to tap (or their own). " +
    "Waits for the answer; returns one line per question: `header: answer`.";

const GUIDE = `Use the ask tool only when a decision changes the work and only the person can make it (scope, behavior, a trade-off). One call for all questions; put the option you recommend first, ending its label with "(Recommended)". Not for permission to run tools, and never twice for the same thing.`;

const DECLINED =
    "The person declined to answer. Do not ask again at once; go on with your best judgment, or ask in plain text.";
const UNANSWERED =
    "Nobody answered in time. Go on with your best judgment, and say in your reply what you chose and why.";

/** What the call gives back, kept in its memo: a restart after the answer does not ask again. */
type Reply = { text: string; answers?: { header: string; question: string; answer: string }[] };

/** One line: what a model writes can hold line breaks, which a card's words do not. */
const flat = (text: string) => text.replace(/\s+/g, " ").trim();

const Choice = obj(
    {
        label: str({ minLength: 1, maxLength: 60, description: "The answer, 1 to 5 words" }),
        description: opt(
            str({ maxLength: 160, description: "What it means or costs, in one line" }),
        ),
    },
    { open: true },
);

const Question = obj(
    {
        question: str({
            minLength: 1,
            maxLength: 300,
            description: "The whole question, ending with a question mark",
        }),
        header: str({ minLength: 1, maxLength: 12, description: "A short tag, such as Scope" }),
        options: arr(Choice, { minItems: 2, maxItems: 4 }),
        multiSelect: opt(bool({ description: "More than one can be chosen" })),
    },
    { open: true },
);

export default function createAsk(host: PocketHost) {
    const ask = defineTool({
        name: "ask",
        description: DESCRIPTION,
        parameters: obj(
            {
                questions: arr(Question, { minItems: 1, maxItems: 4 }),
            },
            { open: true },
        ),
        // The card's id comes from the call: after a restart, the same card asks again, unless the answer is in the memo.
        replay: "safe",
        execute: async (args, api, context) => {
            // A subagent works for another agent: nobody reads its chat. Its session has no `ask` (`subagents.ts`), but
            // one started before that has.
            if (host.isSubagent(api.conversationId)) {
                throw new Error(
                    "A subagent cannot ask the person: put the question in your report.",
                );
            }

            const questions = args.questions.map((each) => ({
                question: flat(each.question),
                header: flat(each.header),
                options: each.options.map((option) => ({
                    label: flat(option.label),
                    ...(option.description === undefined || flat(option.description) === ""
                        ? {}
                        : { description: flat(option.description) }),
                })),
                multiple: each.multiSelect === true,
            }));

            // A model sometimes fills the schema with "placeholder" and "x"/"y": a card that asks nothing would hold the
            // run until someone answers or the time is out. A real short question, such as "Proceed?" with Yes/No, passes.
            if (
                questions.some(
                    (each) =>
                        !/\s/.test(each.question) &&
                        each.options.every((option) => [...option.label].length === 1),
                )
            ) {
                throw new Error(
                    "ask needs the actual question and answers for the person. If you do not need to ask, continue without it.",
                );
            }

            let reply = await api.memo<Reply>("pocket.ask", context);

            if (reply === undefined) {
                const fields: AskField[] = questions.map((each, at) => ({
                    name: `q${at + 1}`,
                    label: each.question,
                    header: each.header,
                    choices: each.options,
                    ...(each.multiple ? { multiple: true } : {}),
                    other: true,
                    placeholder: "Or type your own answer",
                }));
                const id = `${api.taskId}:${api.callId}`;
                // A bot often runs with nobody watching (mail, a schedule, a group round): its question waits as long
                // as its approvals do, then the bot goes on without the answer. Pi's own sessions wait for the person.
                const bot = host.botOf(api.conversationId);
                const timer = bot === undefined ? undefined : denyInTime(host.approvals, id);

                let answer;

                try {
                    answer = await host.approvals.request(
                        {
                            id,
                            conversationId: api.conversationId,
                            taskId: api.taskId,
                            callId: api.callId,
                            tool: "ask",
                            subject: `${bot?.name ?? "Pi"} asks`,
                            // The questions: what a tile, a row in Needs you, and a notification show.
                            reason: questions.map((each) => each.question).join(" · "),
                            createdAt: Date.now(),
                            form: {
                                // Each question has its header as a chip: the title names who asks.
                                title: `${bot?.name ?? "Pi"} asks`,
                                fields,
                                submit: "Send",
                            },
                        },
                        context,
                    );
                } finally {
                    clearTimeout(timer);
                }

                const values = answer.values;
                const answers =
                    answer.allow && values !== undefined
                        ? questions.map((each, at) => {
                              const field = fields[at]!;
                              const value = values[field.name] ?? "";

                              return {
                                  header: each.header,
                                  question: each.question,
                                  answer:
                                      pickedLabels(field, value)?.join("; ") ??
                                      `Other: "${flat(value)}"`,
                              };
                          })
                        : undefined;

                reply = await api.memo<Reply>(
                    "pocket.ask",
                    answers === undefined
                        ? { text: answer.by === NOBODY_IN_TIME ? UNANSWERED : DECLINED }
                        : {
                              text: answers
                                  .map((each) => `${each.header}: ${each.answer}`)
                                  .join("\n"),
                              answers,
                          },
                    context,
                );
            }

            return {
                output: [{ type: "text" as const, text: reply.text }],
                ...(reply.answers === undefined ? {} : { details: { answers: reply.answers } }),
            };
        },
    });

    return defineExtension({
        name: "pocket-ask",
        tools: [Object.assign(ask, { annotations: { readOnlyHint: true } })],
        sections: [section("ask", () => GUIDE)],
    });
}
