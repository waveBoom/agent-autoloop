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

const projectDeclarations = (detail: string) =>
  [
    ...detail.matchAll(
      /^[ \t]*(?:[-*+][ \t]+)?(?:\*\*)?(?:(?:所属|归属|涉及)?项目)(?:\*\*)?[：:](?:\*\*)?[ \t]*([^\r\n]+)$/gm,
    ),
  ].map((match) => match[1].trim());

function namedProjects(rules: Rules, names: string[]) {
  const unique = [
    ...new Set(
      names.map((name) =>
        name
          .trim()
          .replace(/^`([^`]+)`$/, "$1")
          .trim()
          .toLowerCase(),
      ),
    ),
  ];
  if (unique.length) {
    const matched = new Set<string>();
    for (const name of unique) {
      const named = rules.rules
        .filter((rule) => eventRule(rule) && rule.name.toLowerCase() === name)
        .map((rule) => rule.name);
      const candidates = [...new Set([...named, ...routeCandidates(rules, "", name)])];
      if (candidates.length !== 1) return [];
      matched.add(candidates[0]);
    }
    return [...matched];
  }
  return [];
}

export function issueRouteCandidates(rules: Rules, title: string, detail: string) {
  const declarations = projectDeclarations(detail);
  return declarations.length
    ? namedProjects(
        rules,
        declarations.flatMap((line) => line.split(/[、,，]/)),
      )
    : routeCandidates(rules, `${title}\n${detail}`);
}

export function declaredIssueRoutes(rules: Rules, detail: string, labels: string[], title = "") {
  const services = labels.filter((label) => /^svc\//i.test(label)).map((label) => label.slice(4));
  const declarations = projectDeclarations(detail).flatMap((line) => line.split(/[、,，]/));
  const byBody = namedProjects(rules, declarations);
  if (declarations.length) {
    const knownLabels = new Set(services.flatMap((service) => namedProjects(rules, [service])));
    return knownLabels.size && byBody.some((rule) => !knownLabels.has(rule)) ? [] : byBody;
  }
  if (services.length) return namedProjects(rules, services);
  const eligible = rules.rules.filter(eventRule);
  const aliasPattern = (alias: string) => alias.trim().replace(/[.*+?^\${}()|[\]\\]/g, "\\$&");
  const titleMatches = eligible.filter((rule) =>
    rule.aliases?.some((alias) => {
      const escaped = aliasPattern(alias);
      return escaped && new RegExp(`(?<![a-z0-9_-])${escaped}(?![a-z0-9_-])`, "i").test(title);
    }),
  );
  if (titleMatches.length) return titleMatches.map((rule) => rule.name);

  const mentions = eligible.filter((rule) =>
    rule.aliases?.some((alias) => {
      const escaped = aliasPattern(alias);
      return escaped && new RegExp(`(?<![a-z0-9_-])${escaped}[ \\t]*项目`, "i").test(detail);
    }),
  );
  if (mentions.length !== 1) return [];
  const [project] = mentions;
  const targeted = project.aliases?.some((alias) => {
    const escaped = aliasPattern(alias);
    return (
      escaped &&
      new RegExp(
        `^[ \\t]*(?:(?:[-*+]|\\d+[.)、])[ \\t]+)?(?:需要[ \\t]*)?(?:修改|修复|调整|新增|排查|优化|更新)[ \\t]*(?:在[ \\t]*)?${escaped}[ \\t]*项目`,
        "im",
      ).test(detail)
    );
  });
  return targeted ? [project.name] : [];
}
