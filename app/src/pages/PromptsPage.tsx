import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { promptRunsApi } from "../api/evaluations-g";
import { CaseChecks } from "../components/prompts/CaseChecks";
import { localPromptClient } from "../components/prompts/client";
import { CompareRevisions } from "../components/prompts/CompareRevisions";
import { PromptRunPanel } from "../components/prompts/PromptRunPanel";
import { PromptWorkspace, type PromptTools } from "../components/prompts/PromptWorkspace";
import { useRunPhantomEvent } from "../hooks/use-runphantom-ws";

const tools = (generation: number): PromptTools => ({
  dataset: props => <PromptRunPanel key={generation} {...props} />,
  revisions: props => <CompareRevisions key={generation} client={localPromptClient} {...props} />,
  checks: comparisonId => <CaseChecks key={`${generation}:${comparisonId}`} apply={async rules => (await promptRunsApi.checkComparison(comparisonId, rules)).attempts.map(({ model, status, checks }) => ({ title: model, status, checks }))} />,
});
export function PromptsPage() {
  const client = useQueryClient(), [generation, setGeneration] = useState(0);
  // Prompts survive a workspace clear, so an unsaved draft does too. Runs, results and datasets do not.
  useRunPhantomEvent("clear", () => { client.removeQueries({ queryKey: ["evaluations"] }); setGeneration(value => value + 1); });
  return <PromptWorkspace client={localPromptClient} canEdit canDelete scopeLabel="Local workspace" tools={useMemo(() => tools(generation), [generation])} />;
}
