/**
 * Pages Function: /api/* → Worker
 *
 * Forwards all API traffic from the Pages domain to the Worker via the `API`
 * service binding, so auth cookies stay same-origin.
 */
export function onRequest(context) {
  return context.env.API.fetch(context.request);
}
