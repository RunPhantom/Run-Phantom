import type { AgentsRegistry } from "../../api/agents";

export interface PolicyAgent { name: string; url: string }

/** The registered agents that a policy can name: a plain label and a fixed address on this machine. */
export function policyAgents(agents: AgentsRegistry): PolicyAgent[] {
  return Object.entries(agents).flatMap(([name, { url }]) => {
    const parsed = url && URL.canParse(url) ? new URL(url) : null;
    const usable = parsed && /^[\w.-][\w.:-]{0,127}$/.test(name) && /^https?:$/.test(parsed.protocol) && ["127.0.0.1", "[::1]"].includes(parsed.hostname)
      && !parsed.username && !parsed.password && !parsed.search && !parsed.hash;
    return usable ? [{ name, url: parsed.href }] : [];
  }).sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * A command that writes the policy for one agent. The person runs it, because only they may allow this.
 * `umask` makes the file private from its first byte, and `set -C` refuses to replace a file that exists.
 */
export function policyCommand({ name, url }: PolicyAgent, file: string): string {
  const policy = { version: 1, enabled: true, endpoints: [{ endpointName: name, url, revision: "r1", enabled: true, costAccount: name, costMode: "free_local",
    maximumAttemptMicrousd: 0, maximumTotalMicrousd: 0, maximumOutputTokens: 256, maximumIterations: 1 }] };
  return `(umask 077; set -C; cat > ${file} <<'JSON'\n${JSON.stringify(policy, null, 2)}\nJSON\n)`;
}
