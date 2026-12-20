// docs/gohan/16 A4: three failures a person can fix, each named with the service and one action.
// Anything else stays on the existing error path. The message never quotes the provider's response, which can echo part of a key.

export type ProviderName = "anthropic" | "openai" | "azure";
export interface SetupFix { provider: ProviderName; kind: "missing" | "invalid" | "credit"; message: string; label: string; href: string }

const NAMES: Record<ProviderName, string> = { anthropic: "Anthropic", openai: "OpenAI", azure: "Azure 语音" };
export const BILLING: Record<ProviderName, string> = {
  anthropic: "https://console.anthropic.com/settings/billing",
  openai: "https://platform.openai.com/settings/organization/billing/overview",
  azure: "https://portal.azure.com/",
};
const MISSING = /(ANTHROPIC_API_KEY|OPENAI_API_KEY|AZURE_SPEECH_KEY|AZURE_SPEECH_REGION) is not set/;
export const CREDIT = /credit balance|insufficient_quota|exceeded your current quota|quota exceeded|billing/i;

function statusOf(e: any): number | null {
  if (typeof e?.status === "number") return e.status;
  const m = /failed \((\d{3})\)/.exec(String(e?.message ?? ""));
  return m ? Number(m[1]) : null;
}

export function setupFix(e: unknown, provider: ProviderName): SetupFix | null {
  const text = String((e as any)?.message ?? e ?? "");
  const status = statusOf(e);
  const name = NAMES[provider];
  const connect = { label: "去设置", href: "/connections" };
  if (MISSING.test(text)) return { provider, kind: "missing", message: `${name} 还没有连接，这项功能暂时用不了。`, ...connect };
  if (status === 402 || CREDIT.test(text)) return { provider, kind: "credit", message: `${name} 账户余额不足，请充值后再试。`, label: "去充值", href: BILLING[provider] };
  if (status === 401 || (status === 403 && provider === "azure")) return { provider, kind: "invalid", message: `${name} 的密钥已失效，请重新连接。`, ...connect };
  return null;
}
