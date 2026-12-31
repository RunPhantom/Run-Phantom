import { useId } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getAgentAccess, setAgentAccess } from "../api/agents";
import { providerLabel, type SwitchableProviderId } from "../utils/agent-provider";

const ACCESS_KEY = ["agent-access"];

export function AgentAccessSwitch({ provider }: { provider: SwitchableProviderId }) {
  const queryClient = useQueryClient();
  const { data, error: loadError } = useQuery({ queryKey: ACCESS_KEY, queryFn: getAgentAccess, staleTime: 0 });
  const save = useMutation({
    mutationFn: (allowed: boolean) => setAgentAccess(provider, allowed),
    onMutate: () => queryClient.cancelQueries({ queryKey: ACCESS_KEY }),
    onSuccess: next => queryClient.setQueryData(ACCESS_KEY, next),
  });
  const access = data?.[provider];
  const name = providerLabel(provider);
  const error = save.error ?? loadError;
  const hintId = useId();
  return (
    <div>
      <label className={`rp-ease flex min-h-11 items-start gap-3 rounded-lg border border-rp-line bg-rp-surface px-4 py-3.5 text-left ${access?.variable ? "" : "cursor-pointer hover:border-rp-wash-border"}`}>
        <input
          type="checkbox"
          role="switch"
          aria-label={`Let ${name} change files and run commands without asking`}
          aria-describedby={hintId}
          className="mt-0.5 size-4 shrink-0 cursor-pointer accent-[color:var(--rp-blue)] disabled:cursor-not-allowed"
          checked={save.isPending ? save.variables : access?.allowed ?? false}
          disabled={!access || access.variable !== null}
          onChange={event => { if (!save.isPending) save.mutate(event.target.checked); }}
        />
        <span className="min-w-0">
          <span className="block text-[13px] font-medium text-rp-ink">Let {name} change files and run commands without asking</span>
          <span id={hintId} className="mt-0.5 block text-12 leading-5 text-rp-ink-muted">
            {name} can then also replay runs and use every other Run Phantom tool. Text inside a recorded run could tell it to do any of this.
            {access?.variable && <span className="mt-1 block">This is {access.allowed ? "on" : "off"} because <code className="break-all">{access.variable}</code> is set. Remove it and restart Run Phantom to choose here.</span>}
          </span>
        </span>
      </label>
      {error && <p role="alert" className="mt-2 text-left text-12 text-rp-danger">{save.error ? "Your choice was not saved." : "Could not read this choice."} {error.message}</p>}
    </div>
  );
}
