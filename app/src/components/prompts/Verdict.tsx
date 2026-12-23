import { CircleCheck, CircleHelp, CircleX } from "lucide-react";
import type { Status } from "../../api/evaluations";

const VERDICTS = { pass: { label: "Passed", Icon: CircleCheck }, fail: { label: "Failed", Icon: CircleX }, inconclusive: { label: "Could not check", Icon: CircleHelp } } as const;
export function Verdict({ status }: { status: Status }) {
  const { label, Icon } = VERDICTS[status];
  return <span className="prompt-verdict" data-status={status}><Icon aria-hidden="true" />{label}</span>;
}
