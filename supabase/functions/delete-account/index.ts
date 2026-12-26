import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.4";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS"
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") {
    return Response.json({ ok: false, error: "Method Not Allowed" }, { status: 405, headers: CORS_HEADERS });
  }

  const authHeader = req.headers.get("authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) {
    return Response.json({ ok: false, error: "Missing Authorization token" }, { status: 401, headers: CORS_HEADERS });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    return Response.json({ ok: false, error: "Server configuration error" }, { status: 500, headers: CORS_HEADERS });
  }

  const admin = createClient(supabaseUrl, serviceRoleKey);
  const { data: userData, error: userErr } = await admin.auth.getUser(token);
  if (userErr || !userData?.user) {
    return Response.json({ ok: false, error: "Invalid or expired session" }, { status: 401, headers: CORS_HEADERS });
  }

  const user = userData.user;
  const uid = user.id;

  // Gather all Storage folders owned by this user: users/<uid>/ and rooms/<ownedRoomId>/
  const { data: ownedRooms } = await admin
    .from("rooms")
    .select("id")
    .eq("host_uid", uid);

  const prefixes = [`users/${uid}`];
  for (const r of ownedRooms ?? []) {
    if (r?.id) prefixes.push(`rooms/${r.id}`);
  }

  const filesToDelete: string[] = [];
  for (const prefix of prefixes) {
    const { data: listed } = await admin.storage
      .from("wallet-qrs")
      .list(prefix, { limit: 200 });
    for (const item of listed ?? []) {
      if (item?.name) filesToDelete.push(`${prefix}/${item.name}`);
    }
  }

  for (let i = 0; i < filesToDelete.length; i += 100) {
    await admin.storage.from("wallet-qrs").remove(filesToDelete.slice(i, i + 100));
  }

  // Delete auth user (cascades rooms, saved_wallets, participants, items, payments)
  const { error: delErr } = await admin.auth.admin.deleteUser(uid);
  if (delErr) {
    console.error("deleteUser failed:", delErr.message);
    return Response.json({ ok: false, error: "Could not delete account" }, { status: 500, headers: CORS_HEADERS });
  }

  return Response.json(
    { ok: true, deletedRooms: (ownedRooms ?? []).length, removedFiles: filesToDelete.length },
    { status: 200, headers: CORS_HEADERS }
  );
});
