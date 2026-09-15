export function taskErrorHint(message: string): string {
  if (/\b(401|403)\b|credential|api.?key|unauthori[sz]ed/i.test(message))
    return "task_hint_credentials";
  if (/\b429\b|rate.?limit|too many requests/i.test(message))
    return "task_hint_rate_limit";
  if (/timed? ?out|timeout|network|fetch failed|Failed to fetch/i.test(message))
    return "task_hint_network";
  return "task_hint_provider";
}
