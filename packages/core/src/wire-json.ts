// JSON for a result that leaves the process (the MCP tools, `stitch serve`, the SSE hosts).

/**
 * A `JSON.stringify` replacer that writes a BigInt as its decimal string. `JSON.stringify` throws on
 * one, which would turn a finished call into an error.
 */
export function bigintAsString(_key: string, value: unknown): unknown {
    return typeof value === 'bigint' ? value.toString() : value;
}

/**
 * `value` as JSON text. `undefined` is `null` (there is no JSON for it, and a wire body or frame has
 * to say something). Throws for what JSON cannot carry: a function, a symbol, a circular structure.
 */
export function toJson(value: unknown): string {
    // Typed `string`, but `undefined` for a function or a symbol.
    const text = JSON.stringify(value ?? null, bigintAsString) as
        string | undefined;
    if (text === undefined)
        throw new TypeError(`cannot write a ${typeof value} as JSON`);
    return text;
}
