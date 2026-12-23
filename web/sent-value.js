/**
 * What an artifact's page sent (`pi.send`), as people read it: Pi gets the JSON, and this says the same in words. The
 * same in the browser, which draws it in the chat, and on the server (which imports this file), for one-line previews.
 */

/** Names a page gives the one thing someone chose: its value says it all, without the name. */
const CHOICE =
    /^(?:choice|action|answer|value|option|selected|selection|picked?|response|button)$/i;
/** Names of the time a page sent at, which the message shows already. */
const STAMP = /^(?:at|ts|time|timestamp|now)$|[a-z]At$|_at$/;
const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
/** How far a page's clock may be from the message's for its time to be when it was sent, not one someone picked. */
const NEAR_MS = 5 * 60_000;

const isObject = (value) => typeof value === "object" && value !== null;

/** "firstName", "first_name" and "first-name" as "First name"; a name with spaces is someone's words already. */
function labelOf(key) {
    const words = /\s/.test(key)
        ? key.trim()
        : key
              .replace(/[_-]+/g, " ")
              .replace(/([a-z\d])([A-Z])/g, "$1 $2")
              .trim()
              .split(" ")
              .map((word) => (/^[A-Z\d]{2,}$/.test(word) ? word : word.toLowerCase()))
              .join(" ");

    return words === "" ? key : words[0].toUpperCase() + words.slice(1);
}

/** Whether a field tells its reader nothing: when it was sent, or an id only a program reads. */
function isNoise(key, value, at) {
    if (typeof value === "string" && UUID.test(value)) {
        return true;
    }

    if (!STAMP.test(key)) {
        return false;
    }

    const time =
        typeof value === "string" && ISO.test(value)
            ? Date.parse(value)
            : typeof value === "number" && value > 1e12 && value < 1e13
              ? value
              : Number.NaN;

    return Number.isFinite(time) && (at === undefined || Math.abs(time - at) < NEAR_MS);
}

/** An object's fields worth reading; all of them when none is. */
function fieldsOf(value, at) {
    const fields = Object.entries(value);
    const kept = fields.filter(([key, each]) => !isNoise(key, each, at));

    return kept.length > 0 ? kept : fields;
}

/** Any value in one text. */
function wordsOf(value, options) {
    if (Array.isArray(value)) {
        return value.length === 0
            ? "None"
            : value.map((each) => wordsOf(each, options)).join(value.some(isObject) ? "; " : ", ");
    }

    if (isObject(value)) {
        const fields = fieldsOf(value, options.at);

        return fields.length === 0
            ? "None"
            : fields.map(([key, each]) => `${labelOf(key)}: ${wordsOf(each, options)}`).join(", ");
    }

    if (typeof value === "boolean") {
        return value ? "Yes" : "No";
    }

    if (value === null || value === "") {
        return "None";
    }

    return typeof value === "string" && ISO.test(value) && options.date !== undefined
        ? options.date(Date.parse(value))
        : String(value);
}

/**
 * What a page sent: `main`, the one thing it says (a choice, a text), and `rows`, its named fields. `at` is when the
 * message came; `date` writes a time as its reader would, where that is known.
 */
export function readSent(value, options = {}) {
    if (!isObject(value)) {
        return { main: wordsOf(value, options), rows: [] };
    }

    if (Array.isArray(value)) {
        return value.some(isObject)
            ? {
                  rows: value.map((each, index) => ({
                      label: String(index + 1),
                      text: wordsOf(each, options),
                  })),
              }
            : { main: wordsOf(value, options), rows: [] };
    }

    const fields = fieldsOf(value, options.at);

    if (fields.length === 0) {
        return { main: "None", rows: [] };
    }

    const choice = fields.find(
        ([key, each]) =>
            CHOICE.test(key) && ["string", "number"].includes(typeof each) && each !== "",
    );

    return {
        ...(choice === undefined ? {} : { main: wordsOf(choice[1], options) }),
        rows: fields
            .filter((field) => field !== choice)
            .map(([key, each]) => ({ label: labelOf(key), text: wordsOf(each, options) })),
    };
}

/**
 * What a page sent, in one line.
 */
export function sentLine(json, at) {
    const { main, rows } = readSent(JSON.parse(json), { at });

    return [
        ...(main === undefined ? [] : [main]),
        ...rows.map(({ label, text }) => `${label}: ${text}`),
    ].join(" · ");
}
