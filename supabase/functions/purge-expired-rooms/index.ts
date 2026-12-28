import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.4";

const ROOM_BATCH_LIMIT = 50;
const STORAGE_REMOVE_CHUNK = 100;
const ANON_USER_BATCH_LIMIT = 50;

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

  // 1. Delete expired rooms in a bounded batch (max 50 rooms per run) to avoid timeouts
  const { data, error } = await supabase.rpc("admin_purge_expired_rooms", {
    p_batch_limit: ROOM_BATCH_LIMIT
  });
  if (error) {
    console.error("admin_purge_expired_rooms failed:", error.message);
    return Response.json({ ok: false, error: "Expired room purge failed" }, { status: 500 });
  }

  const pathSet = new Set<string>();
  const knownPaths: unknown[] = Array.isArray(data?.storagePathsToRemove) ? data.storagePathsToRemove : [];
  for (const p of knownPaths) {
    if (typeof p === "string" && p.startsWith("rooms/")) pathSet.add(p);
  }

  const storageErrors: string[] = [];
  const expiredRoomIds: string[] = Array.isArray(data?.expiredRoomIds)
    ? data.expiredRoomIds
        .filter((id: unknown): id is string => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id))
        .slice(0, ROOM_BATCH_LIMIT)
    : [];

  // List each expired rooms/<roomId>/ folder in small parallel waves (5 at a time)
  for (let i = 0; i < expiredRoomIds.length; i += 5) {
    const wave = expiredRoomIds.slice(i, i + 5);
    await Promise.all(
      wave.map(async (roomId) => {
        const prefix = `rooms/${roomId}`;
        const { data: listed, error: listErr } = await supabase.storage
          .from("wallet-qrs")
          .list(prefix, { limit: 100 });
        if (listErr) {
          console.error(`list ${prefix} failed:`, listErr.message);
          storageErrors.push(`list_failed:${roomId}`);
          return;
        }
        for (const item of listed ?? []) {
          if (item && item.name) {
            pathSet.add(`${prefix}/${item.name}`);
          }
        }
      })
    );
  }

  const paths = Array.from(pathSet);
  let removedFiles = 0;

  for (let i = 0; i < paths.length; i += STORAGE_REMOVE_CHUNK) {
    const chunk = paths.slice(i, i + STORAGE_REMOVE_CHUNK);
    const { error: rmErr } = await supabase.storage.from("wallet-qrs").remove(chunk);
    if (rmErr) {
      console.error("wallet-qrs remove chunk failed:", rmErr.message);
      storageErrors.push(`remove_chunk_${i}`);
    } else {
      removedFiles += chunk.length;
    }
  }

  // 2. Purge stale anonymous auth.users (>30d old with zero active rooms/seats) in bounded batch
  let deletedAnonUsers = 0;
  const authErrors: string[] = [];
  const { data: staleUserIds, error: staleErr } = await supabase.rpc("admin_list_stale_anon_users", {
    p_limit: ANON_USER_BATCH_LIMIT
  });
  if (staleErr) {
    console.error("admin_list_stale_anon_users failed:", staleErr.message);
    authErrors.push("stale_list_failed");
  } else if (Array.isArray(staleUserIds)) {
    for (const uid of staleUserIds.slice(0, ANON_USER_BATCH_LIMIT)) {
      if (typeof uid !== "string") continue;
      const { error: delUserErr } = await supabase.auth.admin.deleteUser(uid);
      if (delUserErr) {
        console.error("deleteUser failed:", delUserErr.message);
        authErrors.push("delete_user_failed");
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
      hasMore: Boolean(data?.hasMore),
      removedFiles,
      deletedAnonUsers,
      storageErrorCount: storageErrors.length,
      authErrorCount: authErrors.length
    },
    { status: ok ? 200 : 207 }
  );
});
