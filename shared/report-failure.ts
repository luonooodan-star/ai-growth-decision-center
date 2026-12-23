// Do not fan out a failed connection into separate metric/campaign queries.
export const blockedReport =
  /permission|access denied|forbidden|unauthori[sz]ed|authentication|token|api.?key|rate limit|too many requests|\b(?:401|403|429)\b|权限|授权|限流|请重新登录/i;
export const slowReport =
  /timeout|timed out|ETIMEDOUT|排队|队列|queue|overload|超时|\b504\b/i;
export function lostReportConnection(message: string) {
  return (
    !blockedReport.test(message) &&
    !slowReport.test(message) &&
    /连接(?:失败|中断|断开|重置|已关闭)|网络中断|fetch failed|socket hang up|ECONN|connection (?:failed|lost|reset|refused|closed|aborted|terminated)|lost connection|server has gone away|HTTP (?:502|503)\b/i.test(
      message,
    )
  );
}
