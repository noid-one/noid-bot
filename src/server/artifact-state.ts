/**
 * What an HTML artifact shares with the chat: one JSON object, kept across its versions, that its page (`pi.state`,
 * `web/artifact-bridge.js`) and Pi (`artifact_state`) both read and change; the values its page sends (`pi.send`); and
 * the errors its newest version hit. All three are written by a page's script: data, never anyone's words. From Pi
 * Roam's HTML widgets (`apps/roam/plugins/html-widgets`), on noid's artifacts.
 */
import type { JsonValue } from "@earendil-works/chord/json";
import { type ConversationId, defineDocFamily, type Tx } from "@earendil-works/pi-durable";
import { type ArtifactMeta, ArtifactsDoc, type ArtifactType, rebased } from "./docs.ts";
import type { ArtifactComment } from "./entry-format.ts";
import { HttpError } from "./errors.ts";

type JsonObject = { [key: string]: JsonValue };

/** One change to a state, by the keys from its root: set a value, or delete it. */
export type StateOp = ["s", string[], JsonValue] | ["d", string[]];

/** The most a state holds, as JSON: under what a request may carry. */
export const STATE_MAX = 500_000;
/** How deep a state nests: SQLite refuses JSON 1000 deep, and a refused write stops the whole session. */
const STATE_DEPTH = 100;
/** The most one `pi.send` carries, and how deep it may nest (as in Roam). */
const SEND_MAX = 64 * 1024;
const SEND_DEPTH = 32;
/** The errors kept for a version: this many different ones, each cut to this. */
const ERRORS = 20;
const ERROR_MAX = 1_000;

/** An artifact's state, by artifact id. `revision` counts its changes, so a page knows which one it shows. */
export const ArtifactStateDoc = defineDocFamily<
    { value: JsonObject; revision: number },
    Record<string, never>
>({
    kind: "pocket.artifact-state",
    version: 1,
    ...rebased,
    family: true,
    scope: "conversation",
    history: "latest",
    fork: "current",
    initial: () => ({ value: {}, revision: 0 }),
});

const isObject = (value: unknown): value is JsonObject =>
    typeof value === "object" && value !== null && !Array.isArray(value);

/** What a page or Pi gave as changes, checked. */
export function stateOps(value: unknown): StateOp[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > 1_000) {
        throw new HttpError(400, "ops must be a list of 1 to 1000 changes");
    }

    return value.map((op: unknown, index) => {
        const [kind, path, next] = Array.isArray(op) ? (op as unknown[]) : [];
        const keys = Array.isArray(path) && path.every((key) => typeof key === "string");

        if (
            !keys ||
            path.includes("__proto__") ||
            !(kind === "s" ? next !== undefined : kind === "d" && path.length > 0)
        ) {
            throw new HttpError(
                400,
                `Change ${index + 1} must be ["s", [keys…], value] or ["d", [keys…]]`,
            );
        }

        if (path.length === 0 && !isObject(next)) {
            throw new HttpError(400, "The state is one JSON object");
        }

        return kind === "s" ? ["s", path, next as JsonValue] : ["d", path];
    });
}

/** Make the changes to `state.value`, in order. One whose path leads through no object throws. */
export function applyOps(state: { value: JsonObject }, ops: readonly StateOp[]): void {
    for (const [kind, path, next] of ops) {
        const last = path.at(-1);

        if (last === undefined) {
            state.value = next as JsonObject;

            continue;
        }

        let at = state.value;

        for (const [depth, key] of path.slice(0, -1).entries()) {
            const inner = Object.hasOwn(at, key) ? at[key] : undefined;

            if (!isObject(inner)) {
                throw new HttpError(
                    409,
                    `The state has no object at ${path.slice(0, depth + 1).join(".")}: set it first (a list is set whole)`,
                );
            }

            at = inner;
        }

        if (kind === "s") {
            at[last] = next;
        } else {
            delete at[last];
        }
    }
}

const KINDS = { html: "HTML", markdown: "Markdown", svg: "SVG" } as const;

/** An artifact of a conversation, from its index, when it is of the kind asked for. */
export function artifactOf(
    items: Readonly<Record<string, ArtifactMeta>> | undefined,
    artifact: string,
    type: ArtifactType,
): ArtifactMeta {
    const meta =
        items !== undefined && Object.hasOwn(items, artifact) ? items[artifact] : undefined;

    if (meta?.type !== type) {
        throw new HttpError(404, `There is no ${KINDS[type]} artifact ${artifact}`);
    }

    return meta;
}

/** An HTML artifact: the only kind whose page has `pi`. */
export const htmlArtifact = (
    items: Readonly<Record<string, ArtifactMeta>> | undefined,
    artifact: string,
): ArtifactMeta => artifactOf(items, artifact, "html");

/** The most comments one send carries, and how long a quote and a comment may be (as in Roam). */
const COMMENTS = 50;
const QUOTE_MAX = 2_000;
const COMMENT_MAX = 4_000;

/** The comments someone sent on a Markdown artifact, checked. */
export function sentComments(value: unknown, meta: ArtifactMeta): ArtifactComment[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > COMMENTS) {
        throw new HttpError(400, `Send 1 to ${COMMENTS} comments at once`);
    }

    return value.map((each: unknown) => {
        const { version, quote, text } = (each ?? {}) as Record<string, unknown>;

        if (!meta.versions.some((known) => known.version === version)) {
            throw new HttpError(404, "No such version");
        }

        if (typeof quote !== "string" || quote.trim() === "" || quote.length > QUOTE_MAX) {
            throw new HttpError(400, `A comment quotes at most ${QUOTE_MAX} characters`);
        }

        if (typeof text !== "string" || text.trim() === "" || text.length > COMMENT_MAX) {
            throw new HttpError(400, `A comment has at most ${COMMENT_MAX} characters`);
        }

        return { version: version as number, quote: quote.trim(), text: text.trim() };
    });
}

/** Whether a value nests deeper than `most` lists and objects. */
function nestsPast(value: unknown, most: number): boolean {
    if (typeof value !== "object" || value === null) {
        return false;
    }

    return most === 0 || Object.values(value).some((inner) => nestsPast(inner, most - 1));
}

/** Change an artifact's state, all of `ops` or none. Returns its new revision, which every open page hears of. */
export async function changeState(
    tx: Pick<Tx, "doc">,
    id: ConversationId,
    artifact: string,
    ops: readonly StateOp[],
): Promise<number> {
    const meta = htmlArtifact((await tx.doc(ArtifactsDoc, id)).items, artifact);
    const doc = await tx.doc(ArtifactStateDoc, id, artifact, {});
    const tooDeep = () =>
        new HttpError(400, `An artifact's state nests at most ${STATE_DEPTH} deep`);

    if (ops.some((op) => nestsPast(op[2], STATE_DEPTH))) {
        throw tooDeep();
    }

    // Tried on a copy first: a change that fails half way, or grows too large, leaves the state as it was.
    const tried = { value: JSON.parse(JSON.stringify(doc.value)) as JsonObject };

    applyOps(tried, JSON.parse(JSON.stringify(ops)) as StateOp[]);

    // The whole of it too: small changes by path nest it deeper one at a time.
    if (nestsPast(tried.value, STATE_DEPTH)) {
        throw tooDeep();
    }

    if (Buffer.byteLength(JSON.stringify(tried.value)) > STATE_MAX) {
        throw new HttpError(413, `An artifact's state is limited to ${STATE_MAX} bytes`);
    }

    applyOps(doc, ops);
    doc.revision += 1;
    meta.state = doc.revision;

    return doc.revision;
}

/** Keep the errors a page of the newest version hit, each once: a new version starts with none. */
export async function keepErrors(
    tx: Pick<Tx, "doc">,
    id: ConversationId,
    artifact: string,
    version: number,
    texts: readonly string[],
): Promise<void> {
    const meta = htmlArtifact((await tx.doc(ArtifactsDoc, id)).items, artifact);
    const newest = meta.versions.at(-1);

    if (newest?.version !== version) {
        return;
    }

    const kept = [...(newest.errors ?? [])];

    for (const text of texts) {
        const cut = text.trim().slice(0, ERROR_MAX);

        if (cut !== "" && kept.length < ERRORS && !kept.includes(cut)) {
            kept.push(cut);
        }
    }

    if (kept.length > (newest.errors?.length ?? 0)) {
        newest.errors = kept;
    }
}

/** What a page sent, as compact JSON: refused when it is no JSON, too long, or nests too deeply. */
export function sentJson(json: unknown): string {
    if (typeof json !== "string" || json.length > SEND_MAX) {
        throw new HttpError(400, `A page sends JSON of at most ${SEND_MAX} characters`);
    }

    let value: unknown;

    try {
        value = JSON.parse(json);
    } catch {
        throw new HttpError(400, "A page sends JSON");
    }

    if (nestsPast(value, SEND_DEPTH)) {
        throw new HttpError(400, `What a page sends nests at most ${SEND_DEPTH} deep`);
    }

    return JSON.stringify(value);
}
