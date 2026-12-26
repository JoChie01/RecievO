import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.4";

function timingSafeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i += 1) {
    diff |= (aBytes[i] ?? 0) ^ (bBytes[i] ?? 0);
  }
  return diff === 0;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const cronSecret = (Deno.env.get("CRON_SECRET") ?? "").trim();
  const sentSecret = (req.headers.get("x-cron-secret") ?? "").trim();
  if (!cronSecret || !sentSecret || !timingSafeEqual(sentSecret, cronSecret)) {
    return new Response("Unauthorized", { status: 401 });
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseUrl || !serviceRoleKey) {
    return Response.json(
      { ok: false, error: "Missing Supabase environment configuration" },
      { status: 500 }
    );
  }

  const supabase = createClient(supabaseUrl, serviceRoleKey);

  // 1. Delete expired rooms and gather expired room IDs + known QR paths
  const { data, error } = await supabase.rpc("admin_purge_expired_rooms");
  if (error) {
    console.error("admin_purge_expired_rooms failed:", error.message);
    return Response.json({ ok: false, error: error.message }, { status: 500 });
  }

  const pathSet = new Set<string>();
  const knownPaths: unknown[] = Array.isArray(data?.storagePathsToRemove) ? data.storagePathsToRemove : [];
  for (const p of knownPaths) {
    if (typeof p === "string" && p.startsWith("rooms/")) pathSet.add(p);
  }

  const storageErrors: string[] = [];
  const expiredRoomIds: string[] = Array.isArray(data?.expiredRoomIds)
    ? data.expiredRoomIds.filter((id: unknown): id is string => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id))
    : [];

  // Also list each expired rooms/<roomId>/ folder so orphaned uploads are wiped too
  for (const roomId of expiredRoomIds) {
    const prefix = `rooms/${roomId}`;
    const { data: listed, error: listErr } = await supabase.storage
      .from("wallet-qrs")
      .list(prefix, { limit: 200 });
    if (listErr) {
      storageErrors.push(`list ${prefix}: ${listErr.message}`);
      continue;
    }
    for (const item of listed ?? []) {
      if (item && item.name) {
        pathSet.add(`${prefix}/${item.name}`);
      }
    }
  }

  const paths = Array.from(pathSet);
  let removedFiles = 0;

  for (let i = 0; i < paths.length; i += 100) {
    const chunk = paths.slice(i, i + 100);
    const { error: rmErr } = await supabase.storage.from("wallet-qrs").remove(chunk);
    if (rmErr) {
      console.error("wallet-qrs remove chunk failed:", rmErr.message);
      storageErrors.push(rmErr.message);
    } else {
      removedFiles += chunk.length;
    }
  }

  // 2. Purge stale anonymous auth.users (>30d old with zero active rooms/seats)
  let deletedAnonUsers = 0;
  const authErrors: string[] = [];
  const { data: staleUserIds, error: staleErr } = await supabase.rpc("admin_list_stale_anon_users", {
    p_limit: 50
  });
  if (staleErr) {
    authErrors.push(staleErr.message);
  } else if (Array.isArray(staleUserIds)) {
    for (const uid of staleUserIds) {
      if (typeof uid !== "string") continue;
      const { error: delUserErr } = await supabase.auth.admin.deleteUser(uid);
      if (delUserErr) {
        authErrors.push(`${uid}: ${delUserErr.message}`);
      } else {
        deletedAnonUsers += 1;
      }
    }
  }

  const ok = storageErrors.length === 0 && authErrors.length === 0;
  return Response.json(
    {
      ok,
      deletedRooms: data?.deletedRooms ?? 0,
      removedFiles,
      deletedAnonUsers,
      storageErrors,
      authErrors
    },
    { status: ok ? 200 : 207 }
  );
});
