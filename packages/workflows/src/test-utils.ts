/**
 * Test factories for workflow types.
 * Use these instead of inline fixture objects -- schema changes update one file.
 */
import { workflowDefinitionSchema } from './schemas/workflow';
import type { WorkflowDefinition, WorkflowWithSource, WorkflowSource } from './schemas/workflow';
import type { executeWorkflow } from './executor';
import type { RunAuthorityRecord } from './reliability/types';

const DEFAULT_NODE = { id: 'default', command: 'test-command' };

type TestWorkflowOverrides = {
  name: string;
  nodes?: unknown[];
} & Partial<Omit<WorkflowDefinition, 'name' | 'nodes'>>;

export function makeTestWorkflow(overrides: TestWorkflowOverrides): WorkflowDefinition {
  return workflowDefinitionSchema.parse({
    description: `${overrides.name} test workflow`,
    nodes: [DEFAULT_NODE],
    ...overrides,
  });
}

export function makeTestWorkflowList(names: string[]): WorkflowDefinition[] {
  return names.map(name => makeTestWorkflow({ name }));
}

/** Wrap a WorkflowDefinition as a WorkflowWithSource entry for test mocks. */
export function makeTestWorkflowWithSource(
  overrides: TestWorkflowOverrides,
  source: WorkflowSource = 'bundled'
): WorkflowWithSource {
  return { workflow: makeTestWorkflow(overrides), source };
}

/**
 * Wrap `executeWorkflow` for tests that are not about run authority. A workflow
 * without the block may not start (bdc-xo#7451), so this gives such a workflow the
 * block and a stored record that matches the call. A workflow that declares its own
 * block, `required: false` included, is passed through untouched.
 */
export function withTestRunAuthority(execute: typeof executeWorkflow): typeof executeWorkflow {
  return (...args) => {
    const [deps, , , cwd, workflow, , , codebaseId] = args;
    if (workflow.run_authority) return execute(...args);
    const record = { workflowName: workflow.name, codebaseId, worktreePath: cwd };
    args[0] = {
      ...deps,
      store: Object.assign(Object.create(deps.store) as typeof deps.store, {
        getRunAuthority: async () => record as RunAuthorityRecord,
      }),
    };
    args[4] = {
      ...workflow,
      run_authority: {
        required: true,
        spec_repository: 'test/specs',
        spec_revision: 'main',
        spec_paths: ['specs/{WO_ID}.md'],
      },
    };
    return execute(...args);
  };
}
