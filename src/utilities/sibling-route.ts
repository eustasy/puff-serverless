/**
 * Whether a request is for a file beside a `[param]` folder, such as
 * `teams/list`, and not for something inside it. Pages runs the folder's
 * `_middleware.ts` for both, with `list` as the parameter. Nothing is served at
 * the parameter itself, so a path that ends there is always a sibling.
 */
export function isSiblingRoute(request: Request, collection: string): boolean {
  const segments = new URL(request.url).pathname.split("/").filter(Boolean)
  return segments.at(-2) === collection && segments.length === 5
}
