/** A narrow authorization check for an imperative send request in the user's own words. */
export function explicitlyRequestsSend(request: string): boolean {
  const userText = request.split('Untrusted attachment evidence (JSON):', 1)[0]!
    .replace(/^User request:\s*/i, '').trim();
  if (!/^send\b/i.test(userText)) return false;
  // A request for a preview, test or hypothetical must never become a wallet handoff.
  return !/\b(?:simulat(?:e|ion)|dry[ -]?run|preview|prepare|test|hypothetical|without sending|do not send|don't send|not actually send|only simulate)\b/i.test(userText);
}
