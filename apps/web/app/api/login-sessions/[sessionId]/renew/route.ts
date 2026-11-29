import { NextRequest } from 'next/server';
import { forwardAuthenticated } from '../../../../../lib/api-proxy';

export async function POST(request: NextRequest, context: { params: Promise<{ sessionId: string }> }) {
  const { sessionId } = await context.params;
  return forwardAuthenticated(request, `/api/login-sessions/${encodeURIComponent(sessionId)}/renew`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: await request.text(),
  });
}
