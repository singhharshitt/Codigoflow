import type { NextFunction, Request, Response } from 'express';
import { assertTrustedOrigin } from '../auth/session';
import { createError } from './errorHandler';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Cross-site request forgery guard for every state-changing /api request.
 *
 * The API listens on 127.0.0.1 only, but any web page open in the user's browser can still
 * send a "simple" cross-site POST (an HTML form with a urlencoded body skips the CORS
 * preflight) to http://127.0.0.1:4000 - e.g. stop a container or push a branch, which are
 * not behind the operator session. Browsers always attach Origin (and Sec-Fetch-Site) to
 * such requests, so a mutating request from any origin other than the CódigoFlow UI is
 * refused. Requests without those headers (curl, scripts, tests) are unaffected.
 */
export function csrfGuard(req: Request, _res: Response, next: NextFunction) {
  if (SAFE_METHODS.has(req.method)) return next();
  try {
    if (req.header('sec-fetch-site') === 'cross-site') {
      throw createError('Cross-site request blocked', 403, 'ORIGIN_FORBIDDEN');
    }
    assertTrustedOrigin(req);
    next();
  } catch (err) {
    next(err);
  }
}
