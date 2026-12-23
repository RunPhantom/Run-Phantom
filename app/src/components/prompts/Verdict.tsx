import { CircleCheck, CircleHelp, CircleX } from "lucide-react";
import type { Status } from "../../api/evaluations";
import { STATUS_WORDS } from "../evaluations/check-text";

const ICONS = { pass: CircleCheck, fail: CircleX, inconclusive: CircleHelp } as const;
export function Verdict({ status }: { status: Status }) {
  const Icon = ICONS[status];
  return <span className="prompt-verdict" data-status={status}><Icon aria-hidden="true" />{STATUS_WORDS[status]}</span>;
}
