import { useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Field, Select } from "./field";
import { previewThreshold, type judgeCalibration, type reviewBreakdown, type SamplePercent } from "./review-model";

type Breakdown = ReturnType<typeof reviewBreakdown>;
type Calibration = ReturnType<typeof judgeCalibration>[number];

function ThresholdPreview({ group }: { group: Calibration }) {
  const { rule, version, pairs } = group;
  const [value, setValue] = useState(String(rule.threshold));
  const threshold = Number(value);
  const valid = value.trim() !== "" && Number.isFinite(threshold) && threshold >= 0 && threshold <= 1;
  const preview = valid ? previewThreshold(pairs, threshold) : null;
  return <div className="space-y-3 border-t border-rp-line-muted py-3">
    <p className="break-words font-medium">{rule.provider === "openai" ? "OpenAI" : "Anthropic"} · {rule.model}
      <span className="rp-meta ml-2">{version}</span></p>
    <p className="max-w-prose whitespace-pre-wrap break-words text-rp-ink-muted">{rule.rubric}</p>
    <div className="flex flex-wrap items-end gap-3">
      <Field label="Preview passing score">
        <Input className="max-w-40" type="number" min={0} max={1} step="any" value={value}
          aria-invalid={!valid} onChange={event => setValue(event.target.value)} />
      </Field>
      <Button type="button" size="sm" variant="outline" onClick={() => setValue(String(rule.threshold))}>Reset to {rule.threshold}</Button>
    </div>
    <p role="status" className="tabular-nums">{preview
      ? `${preview.agree} of ${pairs.length} agree · False passes ${preview.falsePass} · False failures ${preview.falseFail}`
      : "Enter a score from 0 to 1."}</p>
  </div>;
}

export function ReviewFilters({ summary, calibration, total, sample, filter, onFilter, onSample, disabled }: {
  summary: Breakdown; calibration: Calibration[]; total: number; sample: SamplePercent; filter: string;
  onFilter: (value: string) => void; onSample: (value: SamplePercent) => void; disabled: boolean;
}) {
  const { groups, agreements, compared, falsePasses, falseFailures } = summary;
  const reviewed = total - (groups.get("Unreviewed")?.size ?? 0);
  const options: [string, number][] = [["All cases", total], ...Array.from(groups, ([name, group]): [string, number] => [name, group.size])];
  return <section aria-label="Review coverage" className="space-y-3 border-t border-rp-line pt-4 text-13">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3>Review coverage</h3>
      <div className="flex items-center gap-3">
        <div role="progressbar" aria-label="Cases reviewed" aria-valuenow={reviewed} aria-valuemin={0}
          aria-valuemax={Math.max(1, total)} aria-valuetext={`${reviewed} of ${total} reviewed`}
          className="h-1.5 w-24 overflow-hidden rounded-full bg-rp-line-muted">
          <div className="h-full bg-rp-blue motion-safe:transition-[width]" style={{ width: `${100 * reviewed / Math.max(1, total)}%` }} />
        </div>
        <span className="tabular-nums">{reviewed} of {total} reviewed</span>
      </div>
    </div>
    {!!compared && <p>Human and automatic verdicts agree on {agreements} of {compared} graded cases reviewed.
      {compared > agreements && <span className="text-rp-ink-muted"> False passes {falsePasses} · False failures {falseFailures}</span>}
    </p>}
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="evaluation-filter-chips" role="group" aria-label="Review filters">
        {options.map(([name, count]) => <button key={name} type="button" aria-pressed={filter === name}
          disabled={disabled} onClick={() => onFilter(name)}>{name} {count}</button>)}
      </div>
      <label className="flex items-center gap-2 text-xs text-rp-ink-muted">Sample
        <Select className="w-auto" value={sample} disabled={disabled} onChange={event => onSample(Number(event.target.value) as SamplePercent)}>
          {[10, 20, 50].map(rate => <option key={rate} value={rate}>{rate}%</option>)}
        </Select>
      </label>
    </div>
    <p className="evaluation-meta">The sample stays fixed as you rate cases. Groups can overlap. Only the latest rating counts.</p>
    {calibration.length > 0 && <details>
      <summary>Compare model scores with human ratings</summary>
      <p className="evaluation-meta max-w-prose pb-3">Compare cases scored by the same single rubric. Preview a different passing score locally. Saved results stay the same.</p>
      {calibration.map(group => <ThresholdPreview key={JSON.stringify([group.rule, group.version])} group={group} />)}
    </details>}
  </section>;
}
