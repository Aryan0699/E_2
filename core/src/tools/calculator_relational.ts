import { ToolError } from "../mcp/utils/errors.js";

export interface DatabaseClient {
    // Implementations may throw ToolError themselves (e.g. REFERENCE_NOT_FOUND
    // when a name is not registered); those are passed through unchanged.
    fetch(ref: string): Promise<number>;
    save(value: number): Promise<string>;
}

export interface CalculationResult {
    reference: string;
    expression: string;
}

type Token =
    | { type: "NUMBER"; value: number }
    | { type: "OP"; value: "+" | "-" | "*" | "/" | "^" }
    | { type: "REL"; value: ">" | ">=" | "<" | "<=" | "==" | "!=" }
    | { type: "LPAREN" }
    | { type: "RPAREN" };

// Every problem with the expression text itself is an INVALID_INPUT error
// pointing at the "expression" argument.
function badExpression(issue: string, hint?: string): ToolError {
    return new ToolError("INVALID_INPUT", `Invalid expression: ${issue}.`, {
        details: [{ field: "expression", issue }],
        ...(hint ? { hint } : {}),
    });
}

export function tokenizeExpression(expr: string, refValues: Map<string, number>): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    const n = expr.length;

    while (i < n) {
        const ch = expr[i]!;

        if (/\s/.test(ch)) {
            i++;
            continue;
        }

        if (ch === "(") {
            tokens.push({ type: "LPAREN" });
            i++;
            continue;
        }

        if (ch === ")") {
            tokens.push({ type: "RPAREN" });
            i++;
            continue;
        }

        // Relational operators (two-character ones must be checked first)
        const two = expr.slice(i, i + 2);
        if (two === ">=" || two === "<=" || two === "==" || two === "!=") {
            tokens.push({ type: "REL", value: two });
            i += 2;
            continue;
        }
        if (ch === ">" || ch === "<") {
            tokens.push({ type: "REL", value: ch });
            i++;
            continue;
        }

        if (ch === "+" || ch === "-" || ch === "*" || ch === "/" || ch === "^") {
            tokens.push({ type: "OP", value: ch });
            i++;
            continue;
        }

        // Numbers, including scientific notation: 1e-5, 2.5e+3, 10, 3.14
        const numMatch = expr.slice(i).match(/^[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/);
        if (numMatch) {
            const raw = numMatch[0]!;
            const num = Number(raw);
            if (!Number.isFinite(num)) {
                throw badExpression(`invalid numeric literal "${raw}"`);
            }
            tokens.push({ type: "NUMBER", value: num });
            i += raw.length;
            continue;
        }

        // Identifier / reference name: [a-zA-Z_][a-zA-Z0-9_]*
        const idMatch = expr.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_]*/);
        if (idMatch) {
            const refName = idMatch[0]!;
            if (!refValues.has(refName)) {
                throw new ToolError("REFERENCE_NOT_FOUND", `Reference "${refName}" could not be resolved.`, {
                    details: [{ field: "expression", issue: `unresolved reference "${refName}"` }],
                });
            }
            tokens.push({ type: "NUMBER", value: refValues.get(refName)! });
            i += refName.length;
            continue;
        }

        throw badExpression(`unsupported character '${ch}'`);
    }

    return tokens;
}

export function evaluateTokens(tokens: Token[]): number {
    let cursor = 0;

    function peek(): Token | undefined {
        return tokens[cursor];
    }

    function consume(): Token {
        const token = tokens[cursor++];
        if (!token) throw new Error("Unexpected end of expression");
        return token;
    }

    // Expr -> Relational
    function parseExpression(): number {
        return parseRelational();
    }

    // Relational -> Additive (REL Additive)?
    // Returns 1 (true) or 0 (false). Chaining (a < b < c) is rejected.
    function parseRelational(): number {
        const left = parseAdditive();
        const next = peek();
        if (next && next.type === "REL") {
            consume();
            const right = parseAdditive();
            const after = peek();
            if (after && after.type === "REL") {
                throw badExpression("chained comparisons are not supported; use parentheses, e.g. (a < b) == (b < c)");
            }
            switch (next.value) {
                case ">": return left > right ? 1 : 0;
                case ">=": return left >= right ? 1 : 0;
                case "<": return left < right ? 1 : 0;
                case "<=": return left <= right ? 1 : 0;
                case "==": return left === right ? 1 : 0;
                case "!=": return left !== right ? 1 : 0;
            }
        }
        return left;
    }

    // Additive -> Multiplicative (('+' | '-') Multiplicative)*
    function parseAdditive(): number {
        let left = parseMultiplicative();
        while (true) {
            const next = peek();
            if (next && next.type === "OP" && (next.value === "+" || next.value === "-")) {
                consume();
                const right = parseMultiplicative();
                left = next.value === "+" ? left + right : left - right;
            } else {
                break;
            }
        }
        return left;
    }

    // Multiplicative -> Exponentiation (('*' | '/') Exponentiation)*
    function parseMultiplicative(): number {
        let left = parseExponentiation();
        while (true) {
            const next = peek();
            if (next && next.type === "OP" && (next.value === "*" || next.value === "/")) {
                consume();
                const right = parseExponentiation();
                if (next.value === "/") {
                    if (right === 0) {
                        throw badExpression(
                            "division by zero",
                            "Change the expression so the divisor is not zero, then call the tool again."
                        );
                    }
                    left = left / right;
                } else {
                    left = left * right;
                }
            } else {
                break;
            }
        }
        return left;
    }

    // Exponentiation -> Unary ('^' Exponentiation)?
    // Right-associative: 2^3^2 = 2^(3^2) = 512
    // Unary minus binds looser than ^: -2^2 = -(2^2) = -4, while (-2)^2 = 4
    function parseExponentiation(): number {
        const next = peek();
        if (next && next.type === "OP" && (next.value === "+" || next.value === "-")) {
            consume();
            const operand = parsePowerBase();
            return next.value === "-" ? -operand : operand;
        }
        return parsePowerBase();
    }

    function parsePowerBase(): number {
        const left = parsePrimary();
        const next = peek();
        if (next && next.type === "OP" && next.value === "^") {
            consume();
            const right = parsePowerBase(); // Right-associative recursion
            return Math.pow(left, right);
        }
        return left;
    }

    // Primary -> NUMBER | '(' Expression ')'
    function parsePrimary(): number {
        const t = peek();
        if (!t) {
            throw badExpression("unexpected end of expression: missing operand");
        }

        if (t.type === "NUMBER") {
            consume();
            return t.value;
        }

        if (t.type === "LPAREN") {
            consume();
            if (peek()?.type === "RPAREN") {
                throw badExpression("empty parentheses '()' are not allowed");
            }
            const val = parseExpression();
            const close = peek();
            if (!close || close.type !== "RPAREN") {
                throw badExpression("mismatched parentheses: missing closing ')'");
            }
            consume();
            return val;
        }

        throw badExpression(`unexpected token '${t.type === "OP" || t.type === "REL" ? t.value : t.type}'`);
    }

    if (tokens.length === 0) {
        throw badExpression("expression cannot be empty");
    }

    const result = parseExpression();
    if (cursor < tokens.length) {
        const remaining = tokens[cursor];
        if (!remaining) throw badExpression("unexpected end of expression");
        throw badExpression(
            `unexpected token at position ${cursor}: '${remaining.type === "OP" || remaining.type === "REL" ? remaining.value : remaining.type}'`
        );
    }

    return result;
}

export async function processReferenceExpression(
    expression: string,
    db: DatabaseClient
): Promise<CalculationResult> {
    // Reject empty or whitespace-only expressions
    if (!expression || !expression.trim()) {
        throw badExpression("expression cannot be empty");
    }

    // Extract unique reference names (numbers, incl. scientific notation, are skipped)
    const tokensPattern = /[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|[a-zA-Z_][a-zA-Z0-9_]*/g;
    const matches = expression.match(tokensPattern) || [];
    const uniqueRefs: string[] = [];
    const seen = new Set<string>();

    for (const m of matches) {
        if (/^[a-zA-Z_]/.test(m) && !seen.has(m)) {
            seen.add(m);
            uniqueRefs.push(m);
        }
    }

    // Fetch all references in parallel and validate each value
    const refEntries = await Promise.all(
        uniqueRefs.map(async (ref) => {
            let val: number;
            try {
                val = await db.fetch(ref);
            } catch (err: any) {
                // Let the database layer raise its own ToolError (e.g. REFERENCE_NOT_FOUND)
                if (err instanceof ToolError) throw err;
                // Original error stays server-side in `cause`, never sent to the client
                throw new ToolError("REFERENCE_LOOKUP_FAILED", `Could not look up reference "${ref}".`, {
                    details: [{ field: "expression", issue: `lookup failed for "${ref}"` }],
                    cause: err,
                });
            }

            if (typeof val !== "number") {
                throw new ToolError(
                    "REFERENCE_DATA_INVALID",
                    `Reference "${ref}" does not hold a numeric value.`,
                    { cause: new Error(`expected number, got ${typeof val}`) }
                );
            }
            if (Number.isNaN(val)) {
                throw new ToolError("REFERENCE_DATA_INVALID", `Reference "${ref}" holds an invalid value (NaN).`);
            }
            if (!Number.isFinite(val)) {
                throw new ToolError("REFERENCE_DATA_INVALID", `Reference "${ref}" holds a non-finite value.`);
            }

            return [ref, val] as const;
        })
    );
    const refMap = new Map(refEntries);

    // Safe parsing (no eval / new Function). Relational operators evaluate to 1 or 0.
    const tokens = tokenizeExpression(expression, refMap);
    const finalResult = evaluateTokens(tokens);

    // Validate result before saving
    if (!Number.isFinite(finalResult)) {
        throw new ToolError("INVALID_INPUT", "Calculation result is not a finite number (overflow).", {
            details: [{ field: "expression", issue: "result overflows" }],
            hint: "Use smaller values or simplify the expression, then call the tool again.",
        });
    }

    // Save only after successful validation and evaluation
    let resultReference: string;
    try {
        resultReference = await db.save(finalResult);
    } catch (err: any) {
        if (err instanceof ToolError) throw err;
        throw new ToolError("RESULT_SAVE_FAILED", "Could not save the calculation result.", { cause: err });
    }

    return {
        reference: resultReference,
        expression,
    };
}
