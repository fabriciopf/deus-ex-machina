/** Jira project keys of a comma list, upper-cased ("prod, ops" = PROD, OPS). Card #309. */
export function jiraKeyList(value: string | null | undefined): string[] {
  return String(value ?? '')
    .split(/[,\s]+/)
    .map((k) => k.trim().toUpperCase())
    .filter(Boolean);
}
