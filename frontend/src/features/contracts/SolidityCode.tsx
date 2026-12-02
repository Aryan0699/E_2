import { Fragment, useMemo, useState } from "react";

type TokenKind = "plain" | "comment" | "string" | "keyword" | "type" | "number";

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
}

const SOL_PATTERN = new RegExp(
  [
    /\/\/[^\n]*/.source,
    /\/\*[\s\S]*?\*\//.source,
    /"(?:\\.|[^"\\])*"/.source,
    /'(?:\\.|[^'\\])*'/.source,
    /\b(?:pragma|solidity|import|from|as|contract|interface|library|abstract|is|using|for|struct|enum|function|constructor|modifier|event|error|fallback|receive|returns|return|if|else|while|do|break|continue|try|catch|revert|require|assert|emit|new|delete|public|private|internal|external|view|pure|payable|memory|storage|calldata|constant|immutable|virtual|override|indexed|anonymous|unchecked|assembly|true|false|mapping|wei|gwei|ether|seconds|minutes|hours|days|weeks)\b/.source,
    /\b(?:address|bool|string|bytes(?:\d+)?|u?int(?:\d+)?)\b/.source,
    /0x[0-9a-fA-F_]+|\b\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?\b/.source,
  ].join("|"),
  "g",
);

const KEYWORDS = new Set([
  "pragma", "solidity", "import", "from", "as", "contract", "interface", "library", "abstract",
  "is", "using", "for", "struct", "enum", "function", "constructor", "modifier", "event", "error",
  "fallback", "receive", "returns", "return", "if", "else", "while", "do", "break", "continue",
  "try", "catch", "revert", "require", "assert", "emit", "new", "delete", "public", "private",
  "internal", "external", "view", "pure", "payable", "memory", "storage", "calldata", "constant",
  "immutable", "virtual", "override", "indexed", "anonymous", "unchecked", "assembly", "true",
  "false", "mapping", "wei", "gwei", "ether", "seconds", "minutes", "hours", "days", "weeks",
]);

const TYPE_RE = /^(?:address|bool|string|bytes(?:\d+)?|u?int(?:\d+)?)$/;

function classify(match: string): TokenKind {
  if (match.startsWith("//") || match.startsWith("/*")) return "comment";
  if (match.startsWith('"') || match.startsWith("'")) return "string";
  if (KEYWORDS.has(match)) return "keyword";
  if (TYPE_RE.test(match)) return "type";
  return "number";
}

function tokenizeSolidity(source: string): Token[] {
  const tokens: Token[] = [];
  let lastIndex = 0;
  SOL_PATTERN.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SOL_PATTERN.exec(source)) !== null) {
    if (m.index > lastIndex) {
      tokens.push({ kind: "plain", text: source.slice(lastIndex, m.index) });
    }
    tokens.push({ kind: classify(m[0]), text: m[0] });
    lastIndex = m.index + m[0].length;
  }
  if (lastIndex < source.length) {
    tokens.push({ kind: "plain", text: source.slice(lastIndex) });
  }
  return tokens;
}

/** Theme-aware Solidity source viewer with syntax highlighting and copy feedback. */
export function SoliditySourceBlock({ file, source }: { file: string; source: string }) {
  const [copied, setCopied] = useState(false);
  const tokens = useMemo(() => tokenizeSolidity(source), [source]);

  function handleCopy() {
    void navigator.clipboard?.writeText(source);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="contract-source">
      <div className="row">
        <strong className="mono">{file}</strong>
        <button type="button" className="text-button" onClick={handleCopy}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="sol-code-block">
        <code>
          {tokens.map((t, i) =>
            t.kind === "plain" ? (
              <Fragment key={i}>{t.text}</Fragment>
            ) : (
              <span key={i} className={`sol-${t.kind}`}>
                {t.text}
              </span>
            ),
          )}
        </code>
      </pre>
    </div>
  );
}
