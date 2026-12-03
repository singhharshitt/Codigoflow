import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import {
  listWorkflows,
  getWorkflow,
  createWorkflow,
  updateWorkflow,
  deleteWorkflow,
} from '../database/repositories/workflowRepository';
import { createError } from '../middleware/errorHandler';
import {
  validateWorkflowGraph,
  runWorkflowExecution,
  listNodeRuns,
  type WorkflowNodeConfig,
  type WorkflowEdge,
} from '../devops/workflow-engine';
import { requireWorkflowRunAuth } from '../middleware/devopsAuth';

const router = Router();

const WorkflowBodySchema = z.object({
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  nodes: z.array(z.unknown()).optional(),
  edges: z.array(z.unknown()).optional(),
  workflow_json: z.string().optional(),
});

/**
 * Reject graphs the editor cannot render. Positions are optional (the editor lays out nodes
 * that lack one) but, when present, must be finite numbers; ids must be unique strings and
 * edges must reference existing nodes.
 */
export function graphShapeErrors(nodes: unknown[] | undefined, edges: unknown[] | undefined): string[] {
  const errors: string[] = [];
  const ids = new Set<string>();
  (nodes ?? []).forEach((n, i) => {
    const node = n as { id?: unknown; position?: { x?: unknown; y?: unknown } } | null;
    if (!node || typeof node !== 'object') return void errors.push(`node #${i + 1} is not an object`);
    if (typeof node.id !== 'string' || !node.id) return void errors.push(`node #${i + 1} has no id`);
    if (ids.has(node.id)) errors.push(`duplicate node id "${node.id}"`);
    ids.add(node.id);
    if (node.position !== undefined) {
      const p = node.position;
      if (!p || typeof p !== 'object' || !Number.isFinite(p.x) || !Number.isFinite(p.y)) {
        errors.push(`node "${node.id}" has an invalid position (x and y must be numbers)`);
      }
    }
  });
  (edges ?? []).forEach((e, i) => {
    const edge = e as { source?: unknown; target?: unknown } | null;
    if (!edge || typeof edge.source !== 'string' || typeof edge.target !== 'string') {
      errors.push(`edge #${i + 1} needs string source and target`);
    } else if (nodes !== undefined && (!ids.has(edge.source) || !ids.has(edge.target))) {
      errors.push(`edge ${edge.source} -> ${edge.target} references a missing node`);
    }
  });
  return errors;
}

function assertRenderableGraph(body: { nodes?: unknown[]; edges?: unknown[]; workflow_json?: string }) {
  let nodes = body.nodes;
  let edges = body.edges;
  if (body.workflow_json) {
    try {
      const parsed = JSON.parse(body.workflow_json) as { nodes?: unknown; edges?: unknown };
      nodes = Array.isArray(parsed.nodes) ? parsed.nodes : [];
      edges = Array.isArray(parsed.edges) ? parsed.edges : [];
    } catch {
      throw createError('workflow_json is not valid JSON', 400, 'WORKFLOW_INVALID_JSON');
    }
  }
  const errors = graphShapeErrors(nodes, edges);
  if (errors.length) {
    throw createError(`Workflow graph is invalid: ${errors.slice(0, 5).join('; ')}`, 400, 'WORKFLOW_INVALID_GRAPH');
  }
}

function toJsonPayload(body: z.infer<typeof WorkflowBodySchema>): string {
  if (body.workflow_json) return body.workflow_json;
  return JSON.stringify({
    name: body.name,
    nodes: body.nodes ?? [],
    edges: body.edges ?? [],
  });
}

function parseGraph(workflowJson: string): {
  nodes: WorkflowNodeConfig[];
  edges: WorkflowEdge[];
} {
  const parsed = JSON.parse(workflowJson) as {
    nodes?: Array<{
      id?: string;
      data?: { kind?: string; label?: string; config?: Record<string, unknown> };
      kind?: string;
      config?: Record<string, unknown>;
    }>;
    edges?: Array<{ id?: string; source: string; target: string }>;
  };

  const nodes: WorkflowNodeConfig[] = (parsed.nodes ?? []).map((n, idx) => ({
    id: n.id ?? `node-${idx}`,
    kind: n.data?.kind ?? n.kind ?? '',
    label: n.data?.label,
    config: n.data?.config ?? n.config ?? {},
  }));
  const edges: WorkflowEdge[] = (parsed.edges ?? []).map((e) => ({
    id: e.id,
    source: e.source,
    target: e.target,
  }));
  return { nodes, edges };
}

function validateStoredWorkflow(workflowJson: string) {
  try {
    const { nodes, edges } = parseGraph(workflowJson);
    return validateWorkflowGraph(nodes, edges);
  } catch {
    return { valid: false, errors: ['workflow_json is not valid JSON'] };
  }
}

router.get('/', (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: listWorkflows() });
  } catch (err) {
    next(err);
  }
});

router.post('/', (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = WorkflowBodySchema.parse(req.body);
    assertRenderableGraph(body);
    const workflow_json = toJsonPayload(body);
    const row = createWorkflow({
      name: body.name,
      description: body.description,
      workflow_json,
    });
    res.status(201).json({ success: true, data: row });
  } catch (err) {
    next(err);
  }
});

router.get('/:id', (req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: getWorkflow(req.params.id) });
  } catch (err) {
    next(err);
  }
});

router.put('/:id', (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = WorkflowBodySchema.partial({ name: true })
      .extend({
        name: z.string().min(1).max(200).optional(),
      })
      .parse(req.body);
    if (body.nodes || body.edges || body.workflow_json) assertRenderableGraph(body);
    const existing = getWorkflow(req.params.id);
    const workflow_json = body.workflow_json
      ? body.workflow_json
      : body.nodes || body.edges
        ? toJsonPayload({
            name: body.name ?? existing.name,
            nodes: body.nodes,
            edges: body.edges,
            description: body.description,
          })
        : undefined;
    const row = updateWorkflow(req.params.id, {
      name: body.name,
      description: body.description,
      workflow_json,
    });
    res.json({ success: true, data: row });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', (req: Request, res: Response, next: NextFunction) => {
  try {
    deleteWorkflow(req.params.id);
    res.json({ success: true, message: 'Workflow deleted' });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/validate', (req: Request, res: Response, next: NextFunction) => {
  try {
    const wf = getWorkflow(req.params.id);
    const result = validateStoredWorkflow(wf.workflow_json);
    res.json({ success: true, data: result });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/runs/:jobId/nodes', (req: Request, res: Response, next: NextFunction) => {
  try {
    getWorkflow(req.params.id);
    res.json({ success: true, data: listNodeRuns(req.params.jobId) });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/run', requireWorkflowRunAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const wf = getWorkflow(req.params.id);
    const { nodes, edges } = parseGraph(wf.workflow_json);
    const validation = validateWorkflowGraph(nodes, edges);
    if (!validation.valid) {
      throw createError(
        `Workflow is not executable: ${validation.errors.join('; ')}`,
        400,
        'WORKFLOW_INVALID',
      );
    }

    const { job, result } = await runWorkflowExecution({
      workflowId: wf.id,
      nodes,
      edges,
    });

    if (job.status === 'failed') {
      res.status(500).json({
        success: false,
        error: {
          message: job.error_message || 'Workflow failed',
          code: 'WORKFLOW_FAILED',
          jobId: job.id,
          nodeRuns: listNodeRuns(job.id),
        },
      });
      return;
    }

    res.json({
      success: true,
      data: {
        job,
        result,
        nodeRuns: listNodeRuns(job.id),
      },
      message: 'Workflow execution completed',
    });
  } catch (err) {
    next(err);
  }
});

export default router;
