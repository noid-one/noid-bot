/**
 * Scheduled messages go to Pi later, or on repeat: people set them up with /schedule, and Pi with its schedule tool,
 * to check back on something slow or for a regular job. While this is off, no scheduled message goes out; they wait
 * until it is on again.
 */

import { defineExtension, defineTool, section } from "@earendil-works/pi-durable";
import type { Schedule } from "../docs.ts";
import { obj, opt, str, union } from "@earendil-works/pi-schema";
import { literal } from "../tool-schema.ts";
import type { PocketHost } from "../host.ts";
import { snippet } from "../projection.ts";
import { SCHEDULED_PREFIX, SCHEDULES_EXTENSION, STILL_QUEUED } from "../schedules.ts";
import { describeMoment, describeRepeat, WHEN_HELP } from "../when.ts";

const GUIDE = `Messages that start with "${SCHEDULED_PREFIX.trim()}" were set up earlier, by a person or by you with the schedule tool, and arrive at their time. Nobody may be watching when one arrives: do the work, then end with a short summary that stands on its own. Each one is a single scheduled run: do its work now, and do not schedule it again. When a repeating one cannot do its job until the person does something only they can (a sign-in that ran out, a missing permission), and it was so the run before too, pause it with the reason instead of failing at every run, and say in your summary what they need to do.`;

export default function createSchedules(host: PocketHost) {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const schedule = defineTool({
        name: "schedule",
        description:
            "Send yourself a message in this conversation later, or on repeat: to check back on something slow, or for a regular job. " +
            `Actions: add (when, message), list, cancel (id), pause (id, reason) a repeat that waits for the person, resume (id). ${WHEN_HELP} Clock times are in ${zone}.`,
        parameters: obj(
            {
                action: union([
                    literal("add"),
                    literal("list"),
                    literal("cancel"),
                    literal("pause"),
                    literal("resume"),
                ]),
                when: opt(
                    str({
                        description:
                            "add: when it goes out, such as in 30m, tomorrow 9:00, or every weekday 8:00",
                    }),
                ),
                message: opt(
                    str({
                        description: "add: what you get then; write it so it stands on its own",
                    }),
                ),
                id: opt(
                    str({
                        description: "cancel, pause, resume: the schedule's id, from add or list",
                    }),
                ),
                reason: opt(str({ description: "pause: what the person has to do first" })),
            },
            { open: true },
        ),
        // Safe to run again: an add finds the schedule this very call made, list only reads, and a cancel of a schedule
        // that is gone changes nothing.
        replay: "safe",
        execute: async (args, api) => {
            const reply = (text: string) => ({ output: [{ type: "text" as const, text }] });
            const line = (item: Schedule) =>
                `${item.id}: ${item.every === undefined ? describeMoment(item.next, item.zone) : `${describeRepeat(item.every)}, next ${describeMoment(item.next, item.zone)}`}${(item.skipped ?? 0) > 0 ? `, skipped ${String(item.skipped)}× (last ${describeMoment(item.skippedAt ?? item.next, item.zone)}): ${item.skipReason ?? STILL_QUEUED}` : ""}${item.paused === undefined ? "" : `, paused: ${item.paused.reason}`} · ${item.text}`;

            if (args.action === "list") {
                const items = await host.schedules.list(api.conversationId);

                if (items.length === 0) {
                    return reply("Nothing is scheduled.");
                }

                const outcomes = await host.schedules.outcomes(api.conversationId);
                const lines = await Promise.all(
                    items.map(async (item) => {
                        const last = outcomes[item.id]?.[0];

                        if (last?.status !== "failed") {
                            return line(item);
                        }

                        const held = await host.schedules.heldUntil(api.conversationId, item);
                        const why = `last run failed: ${snippet(last.error ?? "", 120)}`;

                        return `${line(item)} (${why}${held === undefined ? "" : `; held until its quota resets, ${describeMoment(held, item.zone)}`})`;
                    }),
                );

                return reply(lines.join("\n"));
            }

            if (args.action === "cancel") {
                if (args.id === undefined) {
                    throw new Error("cancel needs the schedule's id.");
                }

                return reply(
                    (await host.schedules.cancel(api.conversationId, args.id))
                        ? `Cancelled ${args.id}.`
                        : `There is no schedule ${args.id}.`,
                );
            }

            if (args.action === "pause" || args.action === "resume") {
                if (args.id === undefined) {
                    throw new Error(`${args.action} needs the schedule's id.`);
                }

                const reason = args.action === "pause" ? args.reason?.trim() : undefined;

                if (args.action === "pause" && !reason) {
                    throw new Error("pause needs the reason: what the person has to do first.");
                }

                const item = await host.schedules.pause(api.conversationId, args.id, reason);

                return reply(
                    item === undefined
                        ? `There is no schedule ${args.id}.`
                        : reason === undefined
                          ? `Resumed ${line(item)}`
                          : `Paused ${args.id}. The person can resume it in the routines list; or resume it yourself once the reason is gone.`,
                );
            }

            if (args.when === undefined || args.message === undefined) {
                throw new Error("add needs when and message.");
            }

            const requestedBy = host.requesterOf(api.conversationId);
            const key = `${api.taskId}:${api.callId}`;
            const request = {
                when: args.when,
                text: args.message,
                key,
                ...(requestedBy === undefined ? {} : { requestedBy }),
            };
            const make = () => host.schedules.add(api.conversationId, request);
            // A bot's own schedules count toward its hourly actions.
            const added = await host.sessionTools.countSchedule(api.conversationId, key, make);

            return reply(`Scheduled ${line(added)}`);
        },
    });

    return defineExtension({
        name: SCHEDULES_EXTENSION,
        tasks: [host.schedules.task],
        tools: [schedule],
        sections: [section("schedules", () => GUIDE)],
    });
}
