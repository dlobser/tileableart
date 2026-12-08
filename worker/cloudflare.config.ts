// Configuration for the Cloudflare CLI (`cf deploy`). See worker/README.md.
// Secrets (STRIPE_KEY, SIGNING_SECRET, GIFT_CODES) are never written here; set them with
// `cf workers secrets update` or in the Cloudflare dashboard.
import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "tileableart-unlock",
    compatibilityDate: "2026-12-01",
    entrypoint: "./src/index.js",
    env: {
      ALLOWED_ORIGINS: bindings.text("https://tileableart.com,https://www.tileableart.com"),
      // Uncomment and fill in to accept only purchases made through this Payment Link:
      // PAYMENT_LINK_ID: bindings.text("plink_..."),
      STRIPE_KEY: bindings.secret(),
      SIGNING_SECRET: bindings.secret(),
      // At most 10 redeem attempts per client IP per minute, counted per Cloudflare location.
      // The namespace id must be unique among the rate limiters in your account; change it if 7301 is taken.
      REDEEM_LIMITER: bindings.rateLimit({ namespace: "7301", simple: { limit: 10, period: 60 } }),
    },
  },
});
