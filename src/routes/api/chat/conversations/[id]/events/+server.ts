import { conversationSnapshot, getConversation, subscribeConversation } from '$lib/server/chatService';
import { requireChatUser } from '$lib/server/chatHttp';
import { fail, messageOf, statusOf } from '$lib/server/http';
import type { RequestHandler } from './$types';

/** Read-only observers never control or cancel the model request they are watching. */
export const GET: RequestHandler = async ({ locals, params, request }) => {
  try {
    const user = requireChatUser(locals.user);
    if (!getConversation(user.id, params.id)) return fail(404, 'Conversation not found');
    const encoder = new TextEncoder();
    let cleanup = () => {};
    const stream = new ReadableStream({
      start(controller) {
        let closed = false;
        let heartbeat: ReturnType<typeof setInterval>;
        let unsubscribe = () => {};
        cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(heartbeat);
          unsubscribe();
          request.signal.removeEventListener('abort', cleanup);
          try { controller.close(); } catch { /* disconnected */ }
        };
        const send = (value: unknown) => {
          if (closed) return;
          try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(value)}\n\n`)); }
          catch { cleanup(); }
        };
        const snapshot = () => {
          const state = conversationSnapshot(user.id, params.id);
          send({ type: 'snapshot', ...state });
          if (!state) cleanup();
        };
        unsubscribe = subscribeConversation(params.id, event => {
          if (event.type === 'snapshot') snapshot();
          else send(event);
        });
        heartbeat = setInterval(() => {
          try { controller.enqueue(encoder.encode(': heartbeat\n\n')); } catch { cleanup(); }
        }, 20_000);
        request.signal.addEventListener('abort', cleanup, { once: true });
        if (request.signal.aborted) cleanup();
        else snapshot();
      },
      cancel() { cleanup(); },
    });
    return new Response(stream, { headers: {
      'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
    } });
  } catch (error) { return fail(statusOf(error), messageOf(error)); }
};
