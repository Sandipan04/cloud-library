/**
 * Pages Function: /s/* → Worker
 *
 * Forwards public share links from the Pages domain to the Worker via the
 * `API` service binding, so share cookies stay same-origin.
 */
export function onRequest(context) {
  return context.env.API.fetch(context.request);
}
