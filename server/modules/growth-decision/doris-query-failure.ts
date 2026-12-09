// Some gateways mask parameter and session errors behind this short message.
export const toolFailure =
  /error (?:executing|calling) tool\s*['"]?query_metric['"]?/i;
const unavailable =
  /permission|access denied|forbidden|unauthori[sz]ed|authentication|token|api.?key|timeout|timed out|queue|rate limit|too many requests|overload|connection|unavailable|ECONN|\b(?:401|403|429|50[234])\b|权限|授权|限流|排队|超时|不可用/i;

export function queryRejection(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (unavailable.test(message)) return false;
  const parameter = /query_metric|metric_id|campaign_id|dimension|limit/i;
  const invalid =
    /invalid|unsupported|unknown|validation error|not supported|not allowed|must|less than or equal/i;
  return (
    toolFailure.test(message) ||
    (parameter.test(message) && invalid.test(message))
  );
}

export function retryWithNewSession(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (unavailable.test(message)) return false;
  const expired =
    /(?:invalid|expired|unknown|missing|terminated) (?:mcp )?session|session.{0,40}(?:expired|not found|invalid|terminated)/i;
  const failure = toolFailure.exec(message);
  if (!failure) return expired.test(message);
  const reason = message.slice(failure.index + failure[0].length);
  return expired.test(reason) || /^[\s.:：]*$/.test(reason);
}
