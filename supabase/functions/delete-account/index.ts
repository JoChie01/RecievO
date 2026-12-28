import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.4";

const ALLOWED_ORIGINS = new Set([
  "https://jochie01.github.io",
  "https://receivo.app",
  "http://localhost:3000",
  "http://localhost:8080",
  "http://localhost:8765",
  "http://127.0.0.1:8080",
  "http://127.0.0.1:8765"
]);

function getCorsHeaders(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  const extraOrigin = (Deno.env.get("ALLOWED_ORIGIN") ?? "").trim();
  const isAllowed =
    ALLOWED_ORIGINS.has(origin) ||
    (extraOrigin.length > 0 && origin === extraOrigin);
  return {
    "Access-Control-Allow-Origin": isAllowed ? origin : "https://jochie01.github.io",
    "Vary": "Origin",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS"
  };
}

Deno.serve(async (req) => {
  const corsHeaders = getCorsHeaders(req);
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (req.method !== "POST") {
    return Response.json({ ok: false, error: "Method Not Allowed" }, { status: 405, headers: corsHeaders });
  }

  const authHeader = req.headers.get("authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) {
    return Response.json({ ok: false, error: "Missing Authorization token" }, { status: 401, headers: corsHeaders });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    return Response.json({ ok: false, error: "Server configuration error" }, { status: 500, headers: corsHeaders });
  }

  const admin = createClient(supabaseUrl, serviceRoleKey);
  const { data: userData, error: userErr } = await admin.auth.getUser(token);
  if (userErr || !userData?.user) {
    return Response.json({ ok: false, error: "Invalid or expired session" }, { status: 401, headers: corsHeaders });
  }

  const user = userData.user;
  const uid = user.id;

  // Gather all Storage folders owned by this user: users/<uid>/ and rooms/<ownedRoomId>/ (capped at 100 rooms)
  const { data: ownedRooms } = await admin
    .from("rooms")
    .select("id")
    .eq("host_uid", uid)
    .limit(100);

  const prefixes = [`users/${uid}`];
  for (const r of ownedRooms ?? []) {
    if (r?.id) prefixes.push(`rooms/${r.id}`);
  }

  const filesToDelete: string[] = [];
  for (let i = 0; i < prefixes.length; i += 5) {
    const wave = prefixes.slice(i, i + 5);
    await Promise.all(
      wave.map(async (prefix) => {
        const { data: listed } = await admin.storage
          .from("wallet-qrs")
          .list(prefix, { limit: 100 });
        for (const item of listed ?? []) {
          if (item?.name) filesToDelete.push(`${prefix}/${item.name}`);
        }
      })
    );
  }

  for (let i = 0; i < filesToDelete.length; i += 100) {
    await admin.storage.from("wallet-qrs").remove(filesToDelete.slice(i, i + 100));
  }

  // Delete auth user (cascades rooms, saved_wallets, participants, items, payments)
  const { error: delErr } = await admin.auth.admin.deleteUser(uid);
  if (delErr) {
    console.error("deleteUser failed:", delErr.message);
    return Response.json({ ok: false, error: "Could not delete account" }, { status: 500, headers: corsHeaders });
  }

  return Response.json(
    { ok: true, deletedRooms: (ownedRooms ?? []).length, removedFiles: filesToDelete.length },
    { status: 200, headers: corsHeaders }
  );
});
