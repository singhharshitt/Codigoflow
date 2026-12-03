import { Router, Request, Response, NextFunction } from 'express';
import { getControlNodeStatus } from '../devops/adapters';
import { detectDevOpsTools } from '../devops/services/toolDetection';
import { runDevOpsPreflight, getDevOpsWorkspaceRoot } from '../devops/services/preflight';
import terraformRouter from './devopsTerraform';
import ansibleRouter from './devopsAnsible';
import deploymentRouter from './devopsDeployment';
import puppetRouter from './devopsPuppet';
import nagiosRouter from './devopsNagios';
import labRouter from './devopsLab';
import { assessPipelineReadiness } from '../devops/services/pipelineReadiness';
import { requireDevOpsMutationAuth } from '../middleware/devopsAuth';

const router = Router();

/** Protect mutating DevOps operations; keep GET status/preflight readable on localhost. */
function protectMutations(req: Request, res: Response, next: NextFunction) {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    next();
    return;
  }
  requireDevOpsMutationAuth(req, res, next);
}

router.get('/status', async (req: Request, res: Response, next: NextFunction) => {
  try {
    // ?refresh=1 waits for a fresh probe; otherwise answer from the executor cache.
    const control = await getControlNodeStatus(req.query.refresh === '1');
    // Reuse the probe just made instead of re-probing the control node.
    const tools = await detectDevOpsTools(false);
    res.json({
      success: true,
      data: {
        control,
        tools,
        workspaceRoot: getDevOpsWorkspaceRoot(),
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get('/preflight', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const data = await runDevOpsPreflight();
    res.json({ success: true, data });
  } catch (err) {
    next(err);
  }
});

router.get('/pipeline', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json({ success: true, data: await assessPipelineReadiness() });
  } catch (err) {
    next(err);
  }
});

router.use('/terraform', protectMutations, terraformRouter);
router.use('/ansible', protectMutations, ansibleRouter);
router.use('/deployment', deploymentRouter);
router.use('/puppet', protectMutations, puppetRouter);
router.use('/nagios', protectMutations, nagiosRouter);
router.use('/lab', labRouter);

export default router;
