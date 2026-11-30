/** Bounded rational arithmetic for monetary conversions. Amounts never pass through Number. */
export interface Rational {
  readonly n: bigint;
  readonly d: bigint;
}
const MAX_DIGITS = 4096;
const abs = (n: bigint) => (n < 0n ? -n : n);
function rational(n: bigint, d: bigint): Rational {
  if (d === 0n) throw new Error('Division by zero');
  if (n.toString().length + d.toString().length > MAX_DIGITS)
    throw new Error('Arithmetic exceeds resource limits');
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  let a = abs(n),
    b = d;
  while (b) {
    const r = a % b;
    a = b;
    b = r;
  }
  return { n: n / a, d: d / a };
}

/** Exact decimal/scientific notation, with optional correctly grouped thousands separators. */
export function decimalRational(raw: string): Rational {
  if (raw.length > 1024) throw new Error('Decimal exceeds resource limits');
  const value = raw.trim();
  if (!/^[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value))
    throw new Error('Expected a decimal amount');
  const match = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(value.replaceAll(',', ''))!;
  const fraction = match[3] ?? '';
  // This Number is a bounded exponent, never the amount/coefficient.
  const exponent = Number(match[4] ?? '0');
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000)
    throw new Error('Decimal exponent exceeds resource limits');
  const shift = exponent - fraction.length;
  const n = BigInt(match[2]! + fraction) * (match[1] === '-' ? -1n : 1n);
  return rational(n * 10n ** BigInt(Math.max(shift, 0)), 10n ** BigInt(Math.max(-shift, 0)));
}

/** Parses arithmetic only. No eval, names, functions, comparisons or floating-point intermediates. */
export function exactArithmetic(expression: string): Rational {
  if (expression.length > 16_384) throw new Error('Expression exceeds resource limits');
  const tokens = expression.match(/\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|\*\*|[()+*/^\-]/g) ?? [];
  if (!tokens.length || tokens.length > 512 || tokens.join('') !== expression.replace(/\s/g, ''))
    throw new Error('Unsupported arithmetic expression');
  let pos = 0;
  const atom = (): Rational => {
    if (tokens[pos] === '(') {
      pos++;
      const value = sum();
      if (tokens[pos++] !== ')') throw new Error('Missing closing parenthesis');
      return value;
    }
    const token = tokens[pos++];
    if (!token || !/^\d/.test(token)) throw new Error('Expected a decimal amount');
    return decimalRational(token);
  };
  const power = (): Rational => {
    const value = atom();
    if (tokens[pos] !== '^' && tokens[pos] !== '**') return value;
    pos++;
    const exponent = unary();
    if (exponent.d !== 1n || abs(exponent.n) > 255n)
      throw new Error('Power must be an integer between -255 and 255');
    if ((value.n.toString().length + value.d.toString().length) * Number(abs(exponent.n)) > MAX_DIGITS)
      throw new Error('Power exceeds resource limits');
    const power = abs(exponent.n);
    return exponent.n < 0n
      ? rational(value.d ** power, value.n ** power)
      : rational(value.n ** power, value.d ** power);
  };
  const unary = (): Rational => {
    if (tokens[pos] === '-' || tokens[pos] === '+') {
      const negative = tokens[pos++] === '-';
      const value = unary();
      return { n: negative ? -value.n : value.n, d: value.d };
    }
    return power();
  };
  const product = (): Rational => {
    let value = unary();
    while (tokens[pos] === '*' || tokens[pos] === '/') {
      const op = tokens[pos++],
        other = unary();
      value =
        op === '*'
          ? rational(value.n * other.n, value.d * other.d)
          : rational(value.n * other.d, value.d * other.n);
    }
    return value;
  };
  const sum = (): Rational => {
    let value = product();
    while (tokens[pos] === '+' || tokens[pos] === '-') {
      const op = tokens[pos++],
        other = product();
      value = rational(value.n * other.d + (op === '-' ? -other.n : other.n) * value.d, value.d * other.d);
    }
    return value;
  };
  const result = sum();
  if (pos !== tokens.length) throw new Error('Unexpected arithmetic input');
  return result;
}

export function rationalToBaseUnits(amount: Rational, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255)
    throw new Error('Invalid asset decimals');
  if (amount.n < 0n) throw new Error('Amount must not be negative');
  const scaled = amount.n * 10n ** BigInt(decimals);
  if (scaled % amount.d !== 0n)
    throw new Error('Amount cannot be represented exactly at this asset precision');
  const value = scaled / amount.d;
  if (value > 2n ** 256n - 1n) throw new Error('Amount exceeds uint256');
  return value;
}
