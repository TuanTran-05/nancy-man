/**
 * Log redaction shared by the host writer (OM-22, before anything reaches the spool) and the receiver
 * (OM-21b, which redacts again). Pure: no I/O.
 */
export type LogRedactionPolicy = 'standard' | 'strict';

export const REDACTED = '[REDACTED]';
const SECRET_WORDS =
  'password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|authorization|cookie|session(?:[_-]?id)?|csrf|signature';
// Key names match as a prefix/suffix family (access_token, client_secret, db_password, x-api-key...).
// Matched in two steps (whole key run, then this test) so no regex has nested quantifiers: a long
// token-like message must not be able to stall the receiver (ReDoS).
const PII_KEYS =
  'phone|mobile|msisdn|tel|email|e-mail|name|full[_-]?name|first[_-]?name|last[_-]?name|student[_-]?name|parent[_-]?name|address|dob|birth(?:day|date)?';
const SECRET_KEY_TEST = new RegExp(SECRET_WORDS, 'iu');
/** NUL and other C0 controls (except tab, LF, CR) plus DEL: PostgreSQL rejects 0x00 in text. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu;
// eslint-disable-next-line no-control-regex
export const HAS_CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/u;

/** Removes control characters; runs before redaction so a NUL cannot split a keyword. */
export function stripLogControlChars(message: string): string {
  return message.replace(CONTROL_CHARS, '');
}

function redactKeyValues(input: string): string {
  return input.replace(
    /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]+)(["']?\s*[=:]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s&;,"']+)/gu,
    (match: string, key: string, separator: string) =>
      SECRET_KEY_TEST.test(key) ? `${key}${separator}${REDACTED}` : match
  );
}

/**
 * Receiver-side redaction applied before anything is stored, even when the writer already filtered:
 * a schema-valid record may still carry credentials. `strict` additionally masks e-mail addresses.
 * Control characters are removed first (a NUL would otherwise make PostgreSQL reject the segment
 * forever and block the source).
 */
export function redactLogMessage(message: string, policy: LogRedactionPolicy): string {
  let out = stripLogControlChars(message);
  out = out.replace(
    /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu,
    REDACTED
  );
  out = out.replace(/\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*/gu, REDACTED);
  // Header-style credentials: the whole value up to end of line, whatever the scheme or separators.
  out = out.replace(
    /\b((?:Proxy-)?Authorization|Set-Cookie|Cookie)(\s*[=:]\s*)[^\r\n]*/giu,
    `$1$2${REDACTED}`
  );
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/giu, `$1 ${REDACTED}`);
  out = out.replace(
    /(?<![a-z0-9+.-])([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/giu,
    `$1${REDACTED}@`
  );
  // Receipt/result capability tokens in request lines AND file paths (nginx access/error logs).
  out = out.replace(/\/(receipt-public|receipt|result)\/[^\s/"'?&#]+/gu, `/$1/${REDACTED}`);
  // PostgreSQL log detail that carries bind values, literals or row contents.
  out = out.replace(/\bparameters:\s*\$\d+\s*=[^\r\n]*/gu, `parameters: ${REDACTED}`);
  out = out.replace(/\b(STATEMENT:)[^\r\n]*/gu, `$1 ${REDACTED}`);
  out = out.replace(/\bKey \([^)\r\n]*\)=\([^\r\n]*\)/gu, `Key (${REDACTED})=(${REDACTED})`);
  out = out.replace(/\bFailing row contains \([^\r\n]*\)/gu, `Failing row contains (${REDACTED})`);
  // "token <value>" without = or : (the value must look like a credential: it contains a digit).
  out = out.replace(
    /\b(token|secret|passwd|password|api[_-]?key)(\s+)(?=[A-Za-z0-9._~+/=-]*\d)[A-Za-z0-9._~+/=-]{6,}/giu,
    `$1$2${REDACTED}`
  );
  // key=value, key: value and JSON/quoted forms ("key":"value", 'key': 'value'), escaped quotes included.
  out = redactKeyValues(out);
  // JSON that was stringified twice ({\"password\":\"x\"}): redact on an unescaped view and keep it
  // only when that view actually hid something the plain pass could not see.
  if (out.includes('\\"')) {
    const unescaped = redactKeyValues(out.replace(/\\"/gu, '"'));
    if (unescaped.includes(REDACTED) && !out.replace(/\\"/gu, '"').includes(REDACTED))
      out = unescaped;
  }
  if (policy === 'strict') {
    out = out.replace(/(?<![A-Z0-9._%+-])[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, REDACTED);
    // PII fields in query strings / key=value text: the value runs to & ; quote, " HTTP/" or end of line.
    out = out.replace(
      new RegExp(
        `(?<![A-Za-z0-9_-])(${PII_KEYS})(["']?\\s*[=:]\\s*)(?:(?!\\sHTTP/)[^&;"'\\r\\n])+`,
        'giu'
      ),
      `$1$2${REDACTED}`
    );
    // Phone numbers (VN: 0xxxxxxxxx / +84 xxxxxxxxx, separators allowed).
    out = out.replace(/(?<![\d+])(?:\+?84|0)(?:[ .-]?\d){8,10}(?!\d)/gu, REDACTED);
  }
  return out;
}
