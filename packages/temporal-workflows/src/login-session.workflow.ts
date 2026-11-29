import { patched, proxyActivities } from '@temporalio/workflow';
import type {
  LoginSessionResult,
  LoginSessionWorkflowInput,
} from '@socio/contracts';

export interface LoginSessionActivities {
  runInteractiveLoginSession(
    input: LoginSessionWorkflowInput,
  ): Promise<LoginSessionResult>;
}

const { runInteractiveLoginSession } = proxyActivities<LoginSessionActivities>({
  startToCloseTimeout: '35 minutes',
  heartbeatTimeout: '2 minutes',
  cancellationType: 'WAIT_CANCELLATION_COMPLETED',
  retry: { maximumAttempts: 1 },
});

export async function loginSessionWorkflow(
  input: LoginSessionWorkflowInput,
): Promise<LoginSessionResult> {
  if (patched('renewable-login-sessions-v1')) {
    // Explicit renewals are capped at 24 hours by the API; allow cleanup time.
    // Expiry is still enforced from the database by the activity and worker.
    const renewable = proxyActivities<LoginSessionActivities>({
      startToCloseTimeout: '25 hours',
      heartbeatTimeout: '2 minutes',
      cancellationType: 'WAIT_CANCELLATION_COMPLETED',
      retry: { maximumAttempts: 1 },
    });
    return renewable.runInteractiveLoginSession(input);
  }
  return runInteractiveLoginSession(input);
}
