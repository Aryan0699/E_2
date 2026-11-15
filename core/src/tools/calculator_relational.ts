// Optional dynamic imports for OpenAI Agents SDK and Zod
let tool: any;
let z: any;

try {
    const agents = await import("@openai/agents");
    tool = agents.tool;
} catch {
    // Fallback stub when @openai/agents is not installed
    tool = (def: any) => def;
}

try {
    const zod = await import("zod");
    z = zod.z;
} catch {
    // Fallback stub when zod is not installed
    z = {
        object: (shape: any) => ({
            describe: () => shape,
            shape
        }),
        string: () => ({
            describe: (d: string) => ({ type: "string", description: d })
        })
    };
}

export interface DatabaseClient {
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

function tokenizeExpression(expr: string, refValues: Map<string, number>): Token[] {
    const tokens: Token[] = [];
    let i = 0;
    const n = expr.length;

    while (i < n) {
        const ch = expr[i];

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

        // Match scientific notation numbers: e.g., 1e-5, 2.5e+3, 10, 3.14
        const numMatch = expr.slice(i).match(/^[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/);
        if (numMatch) {
            const raw = numMatch[0];
            const num = Number(raw);
            if (!Number.isFinite(num)) {
                throw new Error(`Invalid numeric literal: ${raw}`);
            }
            tokens.push({ type: "NUMBER", value: num });
            i += raw.length;
            continue;
        }

        // Match identifier / reference name: [a-zA-Z_][a-zA-Z0-9_]*
        const idMatch = expr.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_]*/);
        if (idMatch) {
            const refName = idMatch[0];
            if (!refValues.has(refName)) {
                throw new Error(`Reference "${refName}" could not be resolved.`);
            }
            tokens.push({ type: "NUMBER", value: refValues.get(refName)! });
            i += refName.length;
            continue;
        }

        throw new Error(`Unsupported character in expression: '${ch}'`);
    }

    return tokens;
}

function evaluateTokens(tokens: Token[]): number {
    let cursor = 0;

    function peek(): Token | undefined {
        return tokens[cursor];
    }

    function consume(): Token {
        return tokens[cursor++];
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
                throw new Error("Chained comparisons are not supported; use parentheses, e.g. (a < b) == (b < c)");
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
                        throw new Error("Division by zero");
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

    // Exponentiation -> Unary ('^' Exponentiation)? [Right-associative: 2^3^2 = 2^(3^2) = 512]
    // Handles unary minus precedence: -2^2 = -(2^2) = -4, whereas (-2)^2 = 4
    function parseExponentiation(): number {
        const next = peek();
        if (next && next.type === "OP" && (next.value === "+" || next.value === "-")) {
            consume();
            // Unary operator binds looser than exponentiation: -(Base^Exp)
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
            throw new Error("Unexpected end of expression: missing operand");
        }

        if (t.type === "NUMBER") {
            consume();
            return t.value;
        }

        if (t.type === "LPAREN") {
            consume();
            if (peek()?.type === "RPAREN") {
                throw new Error("Empty parentheses '()' are not allowed");
            }
            const val = parseExpression();
            const close = peek();
            if (!close || close.type !== "RPAREN") {
                throw new Error("Mismatched parentheses: missing closing ')'");
            }
            consume();
            return val;
        }

        throw new Error(`Unexpected token: '${t.type === "OP" || t.type === "REL" ? t.value : t.type}'`);
    }

    if (tokens.length === 0) {
        throw new Error("Expression cannot be empty");
    }

    const result = parseExpression();
    if (cursor < tokens.length) {
        const remaining = tokens[cursor];
        throw new Error(`Unexpected token at position ${cursor}: '${remaining.type === "OP" || remaining.type === "REL" ? remaining.value : remaining.type}'`);
    }

    return result;
}

export async function processReferenceExpression(
    expression: string,
    db: DatabaseClient
): Promise<CalculationResult> {
    // 9. Input validation: Reject empty or whitespace-only expressions
    if (!expression || !expression.trim()) {
        throw new Error("Expression cannot be empty.");
    }

    // 6. Scientific notation & reference token extraction
    // Match tokens: standalone scientific/regular numbers or reference names
    // A reference name starts with [a-zA-Z_] and contains [a-zA-Z0-9_]* (e.g. ref1, a, item_2)
    // A number literal is digits, optional decimal, optional scientific exponent [eE][+-]?[0-9]+
    const tokensPattern = /[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|[a-zA-Z_][a-zA-Z0-9_]*/g;
    const matches = expression.match(tokensPattern) || [];
    const uniqueRefs: string[] = [];
    const seen = new Set<string>();

    for (const m of matches) {
        // If it starts with a letter or underscore, it is an identifier/reference
        if (/^[a-zA-Z_]/.test(m) && !seen.has(m)) {
            seen.add(m);
            uniqueRefs.push(m);
        }
    }

    // 5. Database validation: parallel fetching and explicit validation of each response
    const refEntries = await Promise.all(
        uniqueRefs.map(async (ref) => {
            let val: number;
            try {
                val = await db.fetch(ref);
            } catch (err: any) {
                throw new Error(`Database fetch failed for reference "${ref}": ${err?.message || err}`);
            }

            if (typeof val !== "number") {
                throw new Error(`Invalid value for reference "${ref}": expected a number, got ${typeof val}.`);
            }
            if (Number.isNaN(val)) {
                throw new Error(`Database returned NaN for reference "${ref}".`);
            }
            if (!Number.isFinite(val)) {
                throw new Error(`Database returned non-finite value (Infinity) for reference "${ref}".`);
            }

            return [ref, val] as const;
        })
    );
    const refMap = new Map(refEntries);

    // 8. Safe parsing without new Function()
    // 1, 2, 3, 6, 7. Tokenize and evaluate with full operator precedence, right-associative powers, and division-by-zero check
    // Relational operators (>, >=, <, <=, ==, !=) evaluate to 1 (true) or 0 (false)
    const tokens = tokenizeExpression(expression, refMap);
    const finalResult = evaluateTokens(tokens);

    // 4. Validate calculation results before saving
    if (!Number.isFinite(finalResult)) {
        throw new Error(`Calculation resulted in an invalid non-finite value: ${finalResult}`);
    }

    // 10. Saving results: only called after successful validation and evaluation
    const resultReference: string = await db.save(finalResult);

    return {
        reference: resultReference,
        expression,
    };
}

export const createCalculatorTool = (db: DatabaseClient) => {
    return tool({
        name: "reference_calculator",
        description: "Calculates mathematical expressions using database references. Input must be a string of references, basic operators (+, -, *, /), powers (^), comparisons (>, >=, <, <=, ==, !=) and parentheses (()). Comparisons return 1 for true and 0 for false. Returns the result reference ID along with the original expression for logging.",
        parameters: z.object({
            expression: z.string().describe("The string expression of references, e.g., '(ref1+ref2)*ref3' or 'ref1 >= ref2'")
        }),
        async execute({ expression }) {
            return await processReferenceExpression(expression, db);
        },
    });
};