import type { RouteObject } from "react-router-dom";
import { RouteError } from "../../components/RouteError";
import { CasePage } from "./CasePage";
import { ComparePage } from "./ComparePage";
import { ConversationDetail, ConversationsPage, PlayedForm, PlayedResult, ScenarioFile } from "./ConversationsPage";
import { DatasetPage } from "./DatasetPage";
import { DatasetsPage } from "./DatasetsPage";
import { ErrorPatternsPage } from "./ErrorPatternsPage";
import { EvaluationsLayout } from "./EvaluationsLayout";
import { ExperimentPage } from "./ExperimentPage";
import { ExperimentsPage } from "./ExperimentsPage";
import { ImportPage } from "./ImportPage";
import { JudgeTrialPage } from "./JudgeTrialPage";
import { LivePage } from "./LivePage";
import { OverviewPage } from "./OverviewPage";
import { RepeatsPage } from "./RepeatsPage";
import { FindingsPage, ReportsPage } from "./ReportsPage";
// Last, so the shared evaluation rules still follow the style sheets that single components import.
import "../../components/evaluations/styles";

export const evaluationRoute: RouteObject = {
  path: "evaluations", element: <EvaluationsLayout />, errorElement: <RouteError />,
  children: [
    { index: true, element: <OverviewPage /> },
    { path: "datasets", element: <DatasetsPage /> },
    { path: "datasets/import", element: <ImportPage /> },
    { path: "datasets/:datasetId", element: <DatasetPage /> },
    { path: "datasets/:datasetId/cases/:caseId", element: <CasePage /> },
    { path: "cases/new", element: <CasePage /> },
    { path: "experiments", element: <ExperimentsPage /> },
    { path: "experiments/repeats", element: <RepeatsPage /> },
    { path: "experiments/:experimentId", element: <ExperimentPage /> },
    { path: "judge-trials", element: <JudgeTrialPage /> },
    { path: "judge-trials/:trialId", element: <JudgeTrialPage /> },
    { path: "compare", element: <ComparePage /> },
    { path: "conversations", element: <ConversationsPage /> },
    { path: "conversations/file", element: <ScenarioFile /> },
    { path: "conversations/played", element: <PlayedForm /> },
    { path: "conversations/played/:runId", element: <PlayedResult /> },
    { path: "conversations/:scenarioId", element: <ConversationDetail /> },
    { path: "live", element: <LivePage /> },
    { path: "live/patterns", element: <ErrorPatternsPage /> },
    { path: "live/patterns/:signature", element: <ErrorPatternsPage /> },
    { path: "reports", element: <ReportsPage /> },
    { path: "reports/findings", element: <FindingsPage /> },
  ].map(route => ({ ...route, errorElement: <RouteError /> })),
};
