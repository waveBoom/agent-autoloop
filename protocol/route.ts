import { eventRule, type Rules } from "../kernel/rules.ts";

/** Resolve first-submission candidates. Callers retain the chosen rule for later comments. */
export function routeCandidates(rules: Rules, title: string, alias?: string): string[] {
  const requested = alias?.trim().toLowerCase();
  return rules.rules
    .filter(eventRule)
    .filter((rule) => {
      if (alias !== undefined) return rule.aliases?.some((value) => value.trim().toLowerCase() === requested);
      return rule.keywords?.some((value) => {
        const keyword = value.trim();
        const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const left = /^[a-z0-9_-]/i.test(keyword) ? "(?<![a-z0-9_-])" : "";
        const right = /[a-z0-9_-]$/i.test(keyword) ? "(?![a-z0-9_-])" : "";
        return new RegExp(left + escaped + right, "i").test(title);
      });
    })
    .map((rule) => rule.name);
}

export function issueRouteCandidates(rules: Rules, title: string, detail: string) {
  const declarations = [...detail.matchAll(/^\s*项目[：:]\s*([^\r\n]+)$/gm)].map((match) => match[1].trim());
  const unique = [...new Set(declarations.map((name) => name.toLowerCase()))];
  if (unique.length === 1) {
    const named = rules.rules
      .filter((rule) => eventRule(rule) && rule.name.toLowerCase() === unique[0])
      .map((rule) => rule.name);
    return [...new Set([...named, ...routeCandidates(rules, "", unique[0])])];
  }
  if (unique.length > 1) return [];
  return routeCandidates(rules, `${title}\n${detail}`);
}
