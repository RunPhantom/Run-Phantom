import { useEffect, useRef, useState } from "react";
import { Link, NavigationType, useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { useQueryClient } from "@tanstack/react-query";
import { usePolledQuery } from "../../../hooks/use-polled-query";
import { Bot, FileJson, Plus, Trash2 } from "lucide-react";
import { conversationsApi, type ScenarioSummary } from "../../../api/evaluations-e";
import { ago, plural } from "../../../utils/helpers";
import { CONVERSATIONS_PATH } from "../../../pages/evaluations/legacy-path";
import { useMounted } from "../../../hooks/use-mounted";
import { useEvaluationWorkspace, WorkspaceNotice } from "../../../pages/evaluations/workspace";
import { useRunPhantomEvent } from "../../../hooks/use-runphantom-ws";
import { Button } from "../../ui/button";
import { ConfirmDialog } from "../../ui/confirm-dialog";
import { Skeleton } from "../../ui/skeleton";
import { PageHeader } from "../../ui/typography";
import { focusHeading, isPlaying, Mark, playMark } from "./outcome";
import { PLAYED_PATH } from "./PlayedPage";
import { HISTORY_REFRESH_MS } from "./use-play";

export const conversationPath = (id: string) => `${CONVERSATIONS_PATH}/${encodeURIComponent(id)}`;
export const NEW_PATH = `${CONVERSATIONS_PATH}/new`, FILE_PATH = `${CONVERSATIONS_PATH}/file`;

function Rows() {
  return <div className="conversation-table" aria-hidden="true">{[0, 1, 2].map(row => <div key={row} className="p-4"><Skeleton className="h-5 w-1/2" /></div>)}</div>;
}

export function ConversationList() {
  const queryClient = useQueryClient(), navigate = useNavigate(), { notify, isCurrent } = useEvaluationWorkspace(), mounted = useMounted(), heading = useRef<HTMLHeadingElement>(null), page = useRef<HTMLDivElement>(null);
  // The saved list goes away with its last conversation.
  function afterDelete() { const title = heading.current ?? page.current?.querySelector("h1"); if (title) title.tabIndex = -1; return title; }
  const saved = usePolledQuery({ queryKey: ["evaluations", "conversations"], queryFn: ({ signal }) => conversationsApi.list(signal), retry: false, refetchInterval: query => query.state.data?.some(item => item.lastRun && isPlaying(item.lastRun)) ? 2000 : HISTORY_REFRESH_MS });
  const played = usePolledQuery({ queryKey: ["evaluations", "conversations-played"], queryFn: ({ signal }) => conversationsApi.playedHistory(signal), retry: false, refetchInterval: query => query.state.data?.items.some(isPlaying) ? 2000 : HISTORY_REFRESH_MS });
  const [removing, setRemoving] = useState<ScenarioSummary | null>(null), [slow, setSlow] = useState(false);
  // A clear opens this list while something else had the cursor. Opening it from a link or a bookmark needs no help.
  const { state } = useLocation(), arrival = useNavigationType(), replaced = useRef(arrival === NavigationType.Replace && !!(state as { keepControlFocus?: boolean } | null)?.keepControlFocus);
  useEffect(() => { if (replaced.current) focusHeading(); }, []);
  useEffect(() => { const timer = setTimeout(() => setSlow(true), 150); return () => clearTimeout(timer); }, []);
  useRunPhantomEvent("clear", () => { setRemoving(null); void saved.refetch(); void played.refetch(); });
  const items = saved.data, plays = played.data?.items ?? [], error = saved.error ?? played.error;
  const empty = !!items && !items.length && !plays.length;
  return <div ref={page} className="evaluation-workspace conversation-page">
    <PageHeader className="evaluation-header" title="Conversations" description={empty ? undefined : "Play the same conversation after every change, and check what your agent says and does at each turn."}
      actions={<>
        <Button asChild variant="outline"><Link to={FILE_PATH}><FileJson aria-hidden="true" />Open a scenario file</Link></Button>
        {!empty && <Button asChild variant="outline"><Link to={PLAYED_PATH}><Bot aria-hidden="true" />Let a model play</Link></Button>}
        {!empty && <Button asChild><Link to={NEW_PATH}><Plus aria-hidden="true" />Write a conversation</Link></Button>}
      </>} />
    <WorkspaceNotice />
    {error && <div role="alert" className="evaluation-alert"><span>{items ? "The list could not be updated. " : "Your conversations could not be loaded. They are safe. "}{error.message}</span><Button size="sm" variant="destructive-outline" onClick={() => { void saved.refetch(); void played.refetch(); }}>Try again</Button></div>}
    {saved.isLoading && slow && <><p role="status" className="sr-only">Loading conversations…</p><Rows /></>}
    {empty && <section className="evaluation-panel conversation-empty">
      <h2>Play the same conversation after every change.</h2>
      <p>Write what the user says and what must be true at each turn. Run Phantom sends the messages to your agent one at a time, and stops at the first problem.</p>
      <ol aria-label="Example"><li><span>“Can I return order 4471?”</span><em>Looks up the order</em></li><li><span>“How much would I get?”</span><em>Names the amount. No tool runs.</em></li><li><span>“Yes, refund it.”</span><em>Refunds once</em></li></ol>
      <div className="flex flex-wrap gap-2"><Button asChild><Link to={NEW_PATH}><Plus aria-hidden="true" />Write a conversation</Link></Button>
        <Button asChild variant="outline"><Link to={`${NEW_PATH}?from=run`}>Start from a captured run</Link></Button><Button asChild variant="ghost"><Link to={PLAYED_PATH}>Let a model play the user</Link></Button></div>
    </section>}
    {!!items?.length && <section aria-label="Saved conversations">
      <h2 ref={heading} tabIndex={-1} className="conversation-list-title">Saved <span className="evaluation-meta">{plural(items.length, "conversation")}</span></h2>
      <div className="conversation-table"><table><thead><tr><th scope="col">Name</th><th scope="col">Last result</th><th scope="col">Latest revision</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead><tbody>
        {items.map(item => <tr key={item.scenarioId}>
          <th scope="row"><Link to={conversationPath(item.scenarioId)}>{item.name}</Link><span className="evaluation-meta">{plural(item.turns, "turn")}</span></th>
          <td>{item.lastRun ? <><Mark name={playMark(item.lastRun)} /><span className="evaluation-meta">{ago(item.lastRun.createdAt)}{item.lastRun.version !== item.version && `, revision ${item.lastRun.version}`}</span></> : <span className="evaluation-meta">Not played yet</span>}</td>
          <td>Revision {item.version}<span className="evaluation-meta">saved {ago(item.updatedAt)}</span></td>
          <td><Button variant="ghost" size="icon" aria-label={`Delete ${item.name}`} onClick={() => setRemoving(item)}><Trash2 aria-hidden="true" /></Button></td>
        </tr>)}
      </tbody></table></div>
    </section>}
    {!!plays.length && <section aria-label="Played by a model">
      <h2 className="conversation-list-title">Played by a model <span className="evaluation-meta">Results vary between runs</span></h2>
      <div className="conversation-table"><table><thead><tr><th scope="col">Name</th><th scope="col">Result</th><th scope="col">Cost of the player</th></tr></thead><tbody>
        {plays.map(run => <tr key={run.id}>
          <th scope="row"><Link to={`${PLAYED_PATH}/${encodeURIComponent(run.id)}`}>{run.name}</Link><span className="evaluation-meta">{plural(run.playedTurns, "turn")} with {run.endpointName}</span></th>
          <td><Mark name={playMark(run)} /><span className="evaluation-meta">{ago(run.createdAt)}</span></td>
          <td className="conversation-cost"><span>Player: </span>{run.playerCostUsd === null ? "Not reported" : `$${run.playerCostUsd.toFixed(4)}`}</td>
        </tr>)}
      </tbody></table></div>
      {!!played.data?.unreadable && <p className="evaluation-meta">{plural(played.data.unreadable, "saved result")} could not be read.</p>}
      {played.data?.hasMore && <p className="evaluation-meta">The latest {plays.length} are shown.</p>}
    </section>}
    <ConfirmDialog open={!!removing} title={`Delete “${removing?.name ?? ""}”?`} confirmLabel="Delete conversation" returnFocus={afterDelete}
      description="Every revision and the transcript of every play go with it. The captured runs stay. This cannot be undone." onOpenChange={open => { if (!open) setRemoving(null); }}
      onConfirm={async () => {
        if (!removing) return;
        await conversationsApi.remove(removing.scenarioId);
        if (!isCurrent()) return;
        notify(`“${removing.name}” was deleted.`);
        await queryClient.invalidateQueries({ queryKey: ["evaluations", "conversations"] });
        if (mounted()) void navigate(CONVERSATIONS_PATH, { replace: true, state: { keepControlFocus: true } });
      }} />
  </div>;
}
