import { bindings, defineConfig, defineWorker } from "cf/config";

export default defineConfig({
  accountId: "f89e2d214cb8ecd2f04c4ac75f77a6f6",
  worker: defineWorker({
    name: "thhf-blog",
    entrypoint: "vinext/server/fetch-handler",
    compatibilityDate: "2026-12-17",
    compatibilityFlags: ["nodejs_compat"],
    // Uncomment once tbilisihiphop.com is active in this Cloudflare account:
    // domains: ["blog.tbilisihiphop.com"],
    observability: {
      enabled: true,
    },
    assets: {
      htmlHandling: "none",
      notFoundHandling: "none",
      runWorkerFirst: ["/*", "!/_next/static/*", "!/*/_next/static/*"],
    },
    env: {
      ASSETS: bindings.assets(),
      VINEXT_KV_CACHE: bindings.kv(),
    },
  }),
});
