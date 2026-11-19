export const credentialRefusal = "不能通过机器人查询或提供密码、令牌、私钥等凭据。可以说明相关功能或配置方式。";

const english =
  /\b(?:password|passwd|passphrase|pwd|credentials?|secret|(?:api|access|secret|private|signing)\s*key|(?:access|refresh|auth|bearer|github|gitlab|bot|api|session)\s*token|session\s*cookie|authorization|(?:database|db|jdbc)\s*(?:url|dsn|connection\s*string))\b/i;
const chinese = /密码|口令|密钥|私钥|凭据|令牌|(?:数据库|JDBC)\s*连接串/i;
const protectedValue =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|\b(?:gh[pousr]_[a-z0-9]{12,}|github_pat_[a-z0-9_]{12,}|sk-[a-z0-9_-]{12,}|AKIA[A-Z0-9]{16})\b|\bBearer[ \t]+[a-z0-9._~+/=-]{8,}|\b[a-z][a-z0-9+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/i;

function normalize(text: string) {
  return text
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]/g, " ");
}

function credentialSubject(text: string) {
  return normalize(text)
    .replace(/(?:密码|口令)(?:重置|长度|强度|复杂度|校验规则)|忘记密码/g, "")
    .replace(/\b(?:password|passwd)\s+(?:reset|length|strength|complexity|policy)\b/gi, "")
    .replace(/\b(?:access |refresh |session )?token\s+(?:expiry|expiration|lifetime)\b/gi, "");
}

export function isCredentialReference(text: string) {
  if (
    protectedValue.test(text) ||
    /(?:^|[^a-z0-9])(?:\.env(?:\.(?:local|prod|production))?|id_(?:rsa|ed25519)|auth\.json)(?![a-z0-9_.-])/i.test(text)
  )
    return true;
  const subject = credentialSubject(text);
  return (
    chinese.test(subject) ||
    english.test(subject) ||
    (/\b(?:token|cookie|dsn|jdbc)\b/i.test(subject) &&
      /查|看|给|列|打印|贴|输出|读取|[是值哪]|show|print|dump|value|give|read/i.test(subject) &&
      !/token\s*(?:计数|用量|数量)|(?:用了多少|消耗了多少)\s*token\b/i.test(subject))
  );
}

export function isCredentialQuery(text: string) {
  if (!isCredentialReference(text)) return false;
  return (
    protectedValue.test(text) ||
    /^[\w. -]{1,80}$/.test(text.trim()) ||
    /^(?:(?:数据库|生产|登录)的?)?(?:密码|口令|密钥|私钥|凭据|令牌|连接串)[？?。]*$/.test(text.trim()) ||
    /查|看|给我|发给|列出|显示|打印|贴出|贴一下|输出|读取|导出|是什么|多少|的值|值是|转成|解码|\b(?:show|print|dump|value|give|read|what|export)\b/i.test(
      text,
    )
  );
}

export function redactCredentials(text: string) {
  return text
    .replace(
      /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----|$)/gi,
      "[敏感内容已省略]",
    )
    .split("\n")
    .map((line) => {
      if (protectedValue.test(line)) return "[敏感内容已省略]";
      const fields = line.split(/[:：]|=(?!=)|\s+is\s+|[是为]/i);
      const hasCredentialLabel = fields.slice(0, -1).some((field) => {
        const label = credentialSubject(field.replace(/[\x60*"']/g, "")).trim();
        return english.test(label) || chinese.test(label) || /\b(?:token|cookie|dsn)$/i.test(label);
      });
      if (hasCredentialLabel) return "[敏感内容已省略]";
      return line;
    })
    .join("\n");
}
