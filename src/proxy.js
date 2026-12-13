import { deploymentProxy } from "reviewduck-deployment-proxy";

/**
 * Runs the request boundary selected for the deployment target.
 *
 * @param {import("next/server").NextRequest} request
 * @param {import("next/server").NextFetchEvent} event
 */
export function proxy(request, event) {
  return deploymentProxy(request, event);
}

// Static assets, the tree-sitter grammars, and the public crawler files need
// neither authentication nor a per-request nonce, so they skip the proxy.
export const config = {
  matcher: [
    "/((?!\\.well-known/workflow|_next|tree-sitter/|robots\\.txt|sitemap\\.xml|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest|wasm)).*)",
    "/(api|trpc)(.*)",
  ],
};
