import { useEffect, useState } from 'react';
import { authApi } from '../../services/authApi';
import { OperatorAuthPanel } from './OperatorAuthPanel';

/**
 * DevOps tool pages run privileged operations that need an operator session. Without one the
 * server answers "Unauthorized DevOps mutation", so show the sign-in panel inline instead of
 * letting every button fail. Renders nothing once a session exists.
 */
export function OperatorSessionNotice() {
  const [needsLogin, setNeedsLogin] = useState(false);

  useEffect(() => {
    let alive = true;
    void authApi.status().then((res) => {
      if (alive && res.success && res.data) setNeedsLogin(!res.data.authenticated && res.data.tokenConfigured);
    });
    return () => {
      alive = false;
    };
  }, []);

  if (!needsLogin) return null;
  return (
    <div className="relative z-10">
      <OperatorAuthPanel />
    </div>
  );
}
