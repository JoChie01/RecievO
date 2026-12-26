"use strict";

/* ==========================================================================
   ReceivO v2.2 — Environment Configuration (Separated from SDK Bridge)
   Swap values here for local/staging vs. production without editing app code.
   To pin CDN Subresource Integrity (SRI), run in terminal:
     curl -s https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/dist/umd/supabase.min.js \
       | openssl dgst -sha384 -binary | openssl base64 -A
   and paste "sha384-<hash>" into SUPABASE_SDK_INTEGRITY below (or self-host
   supabase.min.js locally and point SUPABASE_SDK_URL to "./vendor/supabase.min.js").
   ========================================================================== */

window.RECEIVO_CONFIG = {
  SUPABASE_URL: "https://badelrcjcbarzloebdzd.supabase.co",
  SUPABASE_PUBLISHABLE_KEY: "sb_publishable_bYwNbrynn-9Y7pwHmSRC-Q_AQSsxi1_",
  SUPABASE_SDK_URL: "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.49.4/dist/umd/supabase.min.js",
  SUPABASE_SDK_INTEGRITY: "sha384-2zrRDgDHSYB/GN3nFW3fsZXoxEhKIr3N2h63Tc6DEOB9JJdFIu8xMJT2Cph/gBil"
};
