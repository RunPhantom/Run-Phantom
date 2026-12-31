import type { ReactNode } from "react";
import { Link } from "react-router-dom";

const RUNS = <>No runs yet. <Link to="/connect">Connect an agent</Link> to capture the first one.</>;
const NONE = {
  run: RUNS, inspection: RUNS,
  check: <>No saved checks yet. Run one in <Link to="/verification">Verification</Link> first.</>,
  experiment: <>No experiments yet. <Link to="/evaluations/datasets">Open a dataset</Link> and start one.</>,
  dataset_revision: <>No datasets yet. <Link to="/evaluations/datasets">Create a dataset</Link> first.</>,
} satisfies Record<string, ReactNode>;

/** Stands in for a list with nothing to choose. The page itself says when the list could not be read. */
export function NoWork({ kind, list }: { kind: keyof typeof NONE; list: { isLoading: boolean; isError: boolean } }) {
  if (list.isError) return null;
  return <p role="status" className="evidence-empty">{list.isLoading ? "Loading…" : NONE[kind]}</p>;
}
