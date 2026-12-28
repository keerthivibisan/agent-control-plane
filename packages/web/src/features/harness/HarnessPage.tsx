import { useCallback, useMemo } from 'react';
import { Button } from '../../components/Button';
import { PageHeader } from '../../components/PageHeader';
import { QueryView } from '../../components/QueryView';
import {
  type ApiError,
  boardPaths,
  boardSchemas,
  createHarnessTicket,
  harnessHistoryPaths,
  harnessHistorySchemas,
  harnessSetupPaths,
  harnessSetupSchemas,
  isBoardPath,
  isProjectSetupPath,
  isVmUnavailable,
  isSetupRunsUnavailable,
  projectSetupPaths,
  projectSetupSchemas,
  projectVmPaths,
  projectVmSchemas,
  workflowGraphPaths,
  workflowGraphSchemas,
} from '../../lib/api';
import { HARNESS_BLOCKS_COPY, HARNESS_PAGE_COPY } from '../../lib/copy';
import { useApiQuery, useQueryStore } from '../../lib/query';
import { useSetupAction } from '../project-setup/actions';
import { hasVm } from '../project-setup/vm-form';
import { ChecksCard } from './ChecksCard';
import { canRunChecks, hasSetup, offerBuild, pickHarnessTicket } from './logic';
import { useMainCheckRuns } from './main-check-runs';
import { RunsCard } from './RunsCard';
import { SetupCard } from './SetupCard';
import { StatusCard, type AgentsRunIn } from './StatusCard';
import { UsageCard } from './UsageCard';

const C = HARNESS_PAGE_COPY;
const HB = HARNESS_BLOCKS_COPY.harness;

/**
 * Where the agents run, from the VM query. An error wins over cached data: a failed refetch says
 * nothing (not the last answer as if it were current), except a 404, which means a server without
 * VM routes, whose agents run on the host.
 */
export function agentsRunInOf(vm: {
  data: Parameters<typeof hasVm>[0] | undefined;
  error: ApiError | null;
}): AgentsRunIn | undefined {
  if (vm.error !== null) return isVmUnavailable(vm.error) ? 'host' : undefined;
  if (vm.data === undefined) return undefined;
  return hasVm(vm.data) ? 'vm' : 'host';
}

/**
 * `#/p/:projectId/harness` (docs/history/redesign/README.md §4.4): does the project have a harness,
 * and does it pass? The status from `GET /projects/:id/harness` (read fresh from the project
 * folder), the checks it lists, "Run checks now" on the main branch with every stored run, the
 * "Build the harness" ticket, and where the checks are used. Since ADR-0027 (H-D): the setup
 * steps with the switch "Setup may use the network" and the latest setup runs on main, each
 * check's labels and the workflow's Checks blocks that run it, and "Run setup and checks now"
 * once there is setup.
 */
export function HarnessPage({ projectId, now }: { projectId: string; now?: () => Date }) {
  const store = useQueryStore();
  const harnessPath = projectSetupPaths.harness(projectId);
  const harness = useApiQuery(harnessPath, projectSetupSchemas.harness);
  const tickets = useApiQuery(boardPaths.tickets(projectId), boardSchemas.tickets);
  const history = useApiQuery(
    harnessHistoryPaths.history(projectId),
    harnessHistorySchemas.history,
  );
  const runs = useMainCheckRuns(projectId);
  // Where the agents run: in the project's VM when it has one. A server without VM routes (404)
  // runs them on the host. While the answer is not known, or the last read failed (even with an
  // older answer cached), the card says nothing about agents.
  const vm = useApiQuery(projectVmPaths.vm(projectId), projectVmSchemas.vm);
  const agentsRunIn = agentsRunInOf(vm);
  const setup = useApiQuery(projectSetupPaths.setup(projectId), projectSetupSchemas.setup).data;
  const graph = useApiQuery(workflowGraphPaths.graph(projectId), workflowGraphSchemas.graph).data
    ?.graph;
  const setupRuns = useApiQuery(
    harnessSetupPaths.setupRuns(projectId),
    harnessSetupSchemas.setupRuns,
  );
  // A server from before ADR-0027 has no setup runs: none, not an error.
  const latestSetup = setupRuns.data ?? (isSetupRunsUnavailable(setupRuns.error) ? [] : undefined);

  const invalidate = useMemo(() => {
    const setup = isProjectSetupPath(projectId);
    return (key: string) => setup(key) || isBoardPath(key);
  }, [projectId]);
  const build = useSetupAction(createHarnessTicket, invalidate);
  const refresh = useCallback(
    () => store.invalidate((key) => key === harnessPath),
    [store, harnessPath],
  );

  const runnable = harness.data !== undefined && canRunChecks(harness.data.state);
  const ticket = pickHarnessTicket(tickets.data, build.result);
  const withSetup = hasSetup(harness.data);
  const runButton = runnable ? (
    <Button
      variant="primary"
      disabled={runs.running}
      onClick={() => void runs.start()}
      title={withSetup ? HB.runTip : undefined}
      data-testid="run-checks-now"
    >
      {runs.running ? (withSetup ? HB.running : C.runs.running) : withSetup ? HB.run : C.runs.run}
    </Button>
  ) : undefined;

  return (
    <div>
      <PageHeader title={C.title} tip={C.tip} description={C.description} actions={runButton} />
      <QueryView query={harness} loading={C.loading}>
        {(h) => {
          const canRun = canRunChecks(h.state);
          // An invalid manifest usually lists nothing usable: no empty Checks card for it.
          const hasChecks = canRun || h.checks.length > 0;
          return (
            <div className="grid grid-cols-1 items-start gap-6 xl:grid-cols-3">
              <StatusCard
                className="xl:col-span-3"
                harness={h}
                ticket={ticket}
                created={build.result !== null && ticket?.id === build.result.id}
                showBuild={offerBuild(h.state, ticket)}
                build={{
                  pending: build.pending,
                  error: build.error,
                  run: () => void build.run(projectId),
                }}
                refreshing={harness.fetching}
                onRefresh={refresh}
                agentsRunIn={agentsRunIn}
              />
              {canRun && h.setup !== undefined ? (
                <SetupCard
                  className="xl:col-span-3"
                  projectId={projectId}
                  harness={h}
                  setup={setup}
                  latest={latestSetup}
                />
              ) : null}
              {hasChecks ? (
                <ChecksCard className="xl:col-span-2" harness={h} graph={graph} />
              ) : null}
              <UsageCard
                projectId={projectId}
                className={hasChecks ? 'xl:col-span-1' : 'xl:col-span-3'}
              />
              {canRun || runs.attempts.length > 0 || (history.data?.length ?? 0) > 0 ? (
                <RunsCard
                  className="xl:col-span-3"
                  attempts={runs.attempts}
                  history={history}
                  runnable={canRun}
                  {...(now === undefined ? {} : { now })}
                />
              ) : null}
            </div>
          );
        }}
      </QueryView>
    </div>
  );
}
