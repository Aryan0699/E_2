import { ToolError } from "../utils/errors.js";
import { PLACEHOLDER_PREFIX } from "../../repositories/vault/vault.constants.js";

export interface DatabaseClient {
    // Implementations may throw ToolError themselves (e.g. REFERENCE_NOT_FOUND
    // when a name is not registered); those are passed through unchanged.
    fetch(ref: string): Promise<number>;
    save(value: number): Promise<string>;
}

// Arithmetic: the number is saved and only its reference is returned.
// Comparison (outermost operator is > >= < <= == !=): a yes/no, returned in plain view, nothing saved.
export type CalculationResult =
    | { reference: string; expression: string }
    | { satisfied: boolean; expression: string };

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

// Input-firewall number placeholder, e.g. <Placeholder_Number1>. The prefix comes from the
// vault, so a rename there is picked up here. Exact form only: no spaces inside, index
// starts at 1. Checked BEFORE the relational operators, so "<Placeholder_Number1>" is one
// reference while "a < b", "a <= b" and "<Placeholder_Number1> < <Placeholder_Number2>"
// still read '<' as less-than (a real less-than is never directly followed by
// "<prefix><digits>>").
const NUMBER_PREFIX = PLACEHOLDER_PREFIX.number;
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PLACEHOLDER_BODY = `<${escapeRegex(NUMBER_PREFIX)}[1-9][0-9]*>`;
const PLACEHOLDER = new RegExp(`^${PLACEHOLDER_BODY}`);
const PLACEHOLDER_EXACT = new RegExp(`^${PLACEHOLDER_BODY}$`);
// Anything that starts like a number placeholder (any case, stray spaces, old "<Number1>" form).
const PLACEHOLDER_LIKE = /^<\s*(?:placeholder_\s*)?number/i;

// A bare name (letters, digits, underscores). Not a valid reference: every reference, including this
// calculator's own results, is a <Placeholder_NumberN>. Matched only to give a clear error.
const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_]*/;

/**
 * True when `ref` has the number placeholder form <Placeholder_NumberN>. Both firewall numbers and
 * calculator results use it (names come from one vault counter); the wrapper decides where to look.
 */
export function isFirewallPlaceholder(ref: string): boolean {
    return PLACEHOLDER_EXACT.test(ref);
}

type LexToken = Token | { type: "REF"; name: string };

// Single scanner shared by reference collection and evaluation, so both always
// agree on what counts as a reference.
function lex(expr: string): LexToken[] {
    const tokens: LexToken[] = [];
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

        // Placeholder must be tried before '<' is taken as an operator.
        if (ch === "<") {
            const placeholder = expr.slice(i).match(PLACEHOLDER);
            if (placeholder) {
                tokens.push({ type: "REF", name: placeholder[0] });
                i += placeholder[0].length;
                continue;
            }
            // Looks like a placeholder but is malformed (index 0, spaces, wrong case, old
            // <Number1> form): reject instead of silently reading it as '<' + a name.
            if (PLACEHOLDER_LIKE.test(expr.slice(i))) {
                throw badExpression(
                    `malformed placeholder near "${expr.slice(i, i + NUMBER_PREFIX.length + 6)}"`,
                    `Placeholders look exactly like <${NUMBER_PREFIX}1>: same spelling and case, no spaces, index from 1.`
                );
            }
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

        // Raw numeric literals (e.g. a rate returned by fiat_fetch, or a constant like 10^18).
        // The result is still saved and returned only as a placeholder.
        const numMatch = expr.slice(i).match(/^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/);
        if (numMatch) {
            const value = Number(numMatch[0]);
            if (!Number.isFinite(value)) {
                throw badExpression(`number "${numMatch[0]}" is out of range`);
            }
            tokens.push({ type: "NUMBER", value });
            i += numMatch[0].length;
            continue;
        }

        // Bare names (e.g. the old calc_51cf8ee3f4281260 result names) are not references.
        const idMatch = expr.slice(i).match(IDENTIFIER);
        if (idMatch) {
            throw badExpression(
                `"${idMatch[0]}" is not a reference`,
                `References look exactly like <${NUMBER_PREFIX}1>: placeholders from the user's message or results of earlier calls.`
            );
        }

        throw badExpression(`unsupported character '${ch}'`);
    }

    return tokens;
}

/** Unique reference names (<Placeholder_NumberN>) in order of first appearance. */
export function collectReferences(expr: string): string[] {
    const seen = new Set<string>();
    for (const t of lex(expr)) {
        if (t.type === "REF") seen.add(t.name);
    }
    return [...seen];
}

export function tokenizeExpression(expr: string, refValues: Map<string, number>): Token[] {
    return lex(expr).map((t): Token => {
        if (t.type !== "REF") return t;
        const value = refValues.get(t.name);
        if (value === undefined) {
            throw new ToolError("REFERENCE_NOT_FOUND", `Reference "${t.name}" could not be resolved.`, {
                details: [{ field: "expression", issue: `unresolved reference "${t.name}"` }],
            });
        }
        return { type: "NUMBER", value };
    });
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

    // Same scanner as evaluation: also rejects raw numbers and bad characters
    // before any database lookup happens.
    const uniqueRefs = collectReferences(expression);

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

    // Outermost operator is a comparison when a REL token sits outside all parentheses
    // (chained comparisons are already rejected). Its 1/0 is not an amount: return it as yes/no.
    let depth = 0;
    const isComparison = tokens.some((t) => {
        if (t.type === "LPAREN") depth++;
        else if (t.type === "RPAREN") depth--;
        return t.type === "REL" && depth === 0;
    });
    if (isComparison) {
        return { satisfied: finalResult === 1, expression };
    }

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
