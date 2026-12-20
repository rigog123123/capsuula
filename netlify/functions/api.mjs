// Netlify Function (v2) — API de la Cápsula del Tiempo
// Base de datos: Netlify Blobs (incluida en Netlify, sin configurar nada extra)
import { getStore } from "@netlify/blobs";
import crypto from "node:crypto";

export const config = { path: ["/api/*", "/c/*"] };

/* ---------- utilidades ---------- */
const THEMES = ["peach", "lilac", "mint", "sky", "lemon", "berry", "night"];
const DAY = 86400000;
const TOKEN_TTL = 365 * DAY;
const MAX_CAPSULES_PER_USER = 8;
const MAX_MESSAGES_PER_CAPSULE = 300;
const MAX_PHOTO_BYTES = 1_000_000;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
const fail = (msg, status = 400) => json({ error: msg }, status);

const rid = (bytes = 6) => crypto.randomBytes(bytes).toString("base64url");
const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// una línea, sin caracteres de control
const cleanLine = (v, max) =>
  String(v ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
// varias líneas permitidas
const cleanText = (v, max) =>
  String(v ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, max);
const cleanEmoji = (v) => {
  const s = String(v ?? "").trim();
  return s.length > 0 && s.length <= 12 && !/[<>&"'\\]/.test(s) ? s : null;
};

function makeDb() {
  const st = (name) => getStore({ name, consistency: "strong" });
  return {
    users: st("users"),
    capsules: st("capsules"),
    messages: st("messages"),
    photos: st("photos"),
    meta: st("meta"),
  };
}

/* ---------- sesiones (token firmado, sin guardar sesiones) ---------- */
let secretCache = null;
async function getSecret(db) {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (secretCache) return secretCache;
  let s = await db.meta.get("secret");
  if (!s) {
    s = crypto.randomBytes(32).toString("hex");
    await db.meta.set("secret", s);
  }
  secretCache = s;
  return s;
}
async function signToken(db, payload) {
  const secret = await getSecret(db);
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  return `${body}.${sig}`;
}
async function userIdFromRequest(db, req) {
  const h = req.headers.get("authorization") || "";
  const token = h.startsWith("Bearer ") ? h.slice(7) : "";
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const secret = await getSecret(db);
  const expected = crypto.createHmac("sha256", secret).update(body).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    return p.exp > Date.now() ? p.uid : null;
  } catch {
    return null;
  }
}

/* ---------- helpers de datos ---------- */
const validId = (id) => typeof id === "string" && /^[A-Za-z0-9_-]{6,16}$/.test(id);
const loadCapsule = async (db, id) => (validId(id) ? db.capsules.get(`c/${id}`, { type: "json" }) : null);

async function listMessages(db, capId) {
  const { blobs } = await db.messages.list({ prefix: `${capId}/` });
  const all = await Promise.all(blobs.map((b) => db.messages.get(b.key, { type: "json" })));
  return all.filter(Boolean).sort((a, b) => a.createdAt - b.createdAt);
}
async function countMessages(db, capId) {
  const { blobs } = await db.messages.list({ prefix: `${capId}/` });
  return blobs.length;
}

async function publicCapsule(db, cap, uid) {
  const isOwner = !!uid && uid === cap.ownerId;
  const opened = Date.now() >= cap.openAt;
  const out = {
    id: cap.id,
    name: cap.name,
    owner: cap.owner,
    message: cap.message,
    theme: cap.theme,
    face: cap.face,
    badge: cap.badge,
    openAt: cap.openAt,
    opened,
    isOwner,
    createdAt: cap.createdAt,
  };
  if (isOwner && opened) {
    out.messages = await listMessages(db, cap.id);
    out.count = out.messages.length;
  } else {
    out.count = await countMessages(db, cap.id);
  }
  return out;
}

function parseCapsuleInput(body) {
  const name = cleanLine(body.name, 40);
  if (!name) return { error: "Ponle un nombre a tu cápsula" };
  const theme = THEMES.includes(body.theme) ? body.theme : "peach";
  const face = Number.isInteger(body.face) && body.face >= 0 && body.face <= 3 ? body.face : 0;
  const badge = cleanEmoji(body.badge) || "star";
  const openAt = Number(body.openAt);
  const now = Date.now();
  if (!Number.isFinite(openAt) || openAt < now - 2 * DAY) return { error: "Elige una fecha de apertura válida" };
  if (openAt > now + 5 * 365 * DAY) return { error: "La fecha de apertura puede ser dentro de máximo 5 años" };
  return {
    value: {
      name,
      owner: cleanLine(body.owner, 30),
      message: cleanLine(body.message, 120) || "Ayúdame a llenar mi cápsula del tiempo 💌",
      theme,
      face,
      badge,
      openAt,
    },
  };
}

/* ---------- handler ---------- */
export default async (req) => {
  const url = new URL(req.url);
  const db = makeDb();
  try {
    if (url.pathname.startsWith("/c/")) return await sharePage(db, req, url);
    return await route(db, req, url);
  } catch (e) {
    console.error("API error:", e);
    return fail("Error del servidor, intenta de nuevo", 500);
  }
};

async function route(db, req, url) {
  const parts = url.pathname.replace(/^\/api\/?/, "").split("/").filter(Boolean);
  const method = req.method;
  const [a, b, c, d] = parts;

  /* --- registro: solo nombre y apellido (sin contraseña ni correo) --- */
  if (a === "auth" && b === "signup" && method === "POST") {
    const body = await req.json().catch(() => ({}));
    const nombre = cleanLine(body.nombre, 40);
    const apellido = cleanLine(body.apellido, 40);
    if (!/\p{L}/u.test(nombre) || !/\p{L}/u.test(apellido)) return fail("Escribe tu nombre y tu apellido");
    const user = { id: rid(9), nombre, apellido, createdAt: Date.now() };
    await db.users.setJSON(`u/${user.id}`, user);
    const token = await signToken(db, { uid: user.id, exp: Date.now() + TOKEN_TTL });
    return json({ token, user: { id: user.id, nombre, apellido } }, 201);
  }

  /* --- admin: ver quién se registró --- */
  if (a === "admin" && b === "users" && method === "GET") {
    const key = process.env.ADMIN_KEY;
    const given = req.headers.get("x-admin-key") || url.searchParams.get("key") || "";
    if (!key || given.length !== key.length || !crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key))) {
      return fail("No autorizado", 401);
    }
    const { blobs } = await db.users.list({ prefix: "u/" });
    const users = await Promise.all(
      blobs.map(async (x) => {
        const u = await db.users.get(x.key, { type: "json" });
        if (!u) return null;
        const caps = await db.capsules.list({ prefix: `o/${u.id}/` });
        return {
          nombre: u.nombre,
          apellido: u.apellido,
          creadoEn: new Date(u.createdAt).toISOString(),
          capsulas: caps.blobs.length,
        };
      })
    );
    const list = users.filter(Boolean).sort((p, q) => (p.creadoEn < q.creadoEn ? 1 : -1));
    return json({ total: list.length, users: list });
  }

  /* --- fotos --- */
  if (a === "photos" && method === "GET" && b) {
    if (!validId(b)) return fail("No encontrada", 404);
    const buf = await db.photos.get(b, { type: "arrayBuffer" });
    if (!buf) return fail("No encontrada", 404);
    return new Response(buf, {
      headers: { "content-type": "image/jpeg", "cache-control": "private, max-age=31536000, immutable" },
    });
  }

  const uid = await userIdFromRequest(db, req);

  /* --- mi cuenta --- */
  if (a === "me" && method === "GET") {
    if (!uid) return fail("Inicia sesión", 401);
    const user = await db.users.get(`u/${uid}`, { type: "json" });
    if (!user) return fail("Inicia sesión", 401);
    const { blobs } = await db.capsules.list({ prefix: `o/${uid}/` });
    const caps = await Promise.all(
      blobs.map(async (x) => {
        const cap = await loadCapsule(db, x.key.split("/")[2]);
        return cap ? publicCapsule(db, { ...cap }, uid).then((p) => ({ ...p, messages: undefined })) : null;
      })
    );
    return json({
      user: { id: uid, nombre: user.nombre, apellido: user.apellido },
      capsules: caps.filter(Boolean).sort((p, q) => q.createdAt - p.createdAt),
    });
  }

  /* --- cápsulas --- */
  if (a === "capsules") {
    // crear
    if (!b && method === "POST") {
      if (!uid) return fail("Inicia sesión para crear tu cápsula", 401);
      const body = await req.json().catch(() => ({}));
      const parsed = parseCapsuleInput(body);
      if (parsed.error) return fail(parsed.error);
      const mine = await db.capsules.list({ prefix: `o/${uid}/` });
      if (mine.blobs.length >= MAX_CAPSULES_PER_USER) return fail(`Puedes tener hasta ${MAX_CAPSULES_PER_USER} cápsulas`);
      const cap = { id: rid(6), ownerId: uid, createdAt: Date.now(), ...parsed.value };
      await db.capsules.setJSON(`c/${cap.id}`, cap);
      await db.capsules.set(`o/${uid}/${cap.id}`, "1");
      return json(await publicCapsule(db, cap, uid), 201);
    }

    if (!validId(b)) return fail("Cápsula no encontrada", 404);
    const cap = await loadCapsule(db, b);
    if (!cap) return fail("Cápsula no encontrada", 404);

    // ver
    if (!c && method === "GET") return json(await publicCapsule(db, cap, uid));

    // editar
    if (!c && method === "PUT") {
      if (!uid || uid !== cap.ownerId) return fail("Esta cápsula no es tuya", 403);
      const body = await req.json().catch(() => ({}));
      const parsed = parseCapsuleInput(body);
      if (parsed.error) return fail(parsed.error);
      const updated = { ...cap, ...parsed.value };
      await db.capsules.setJSON(`c/${cap.id}`, updated);
      return json(await publicCapsule(db, updated, uid));
    }

    // borrar cápsula
    if (!c && method === "DELETE") {
      if (!uid || uid !== cap.ownerId) return fail("Esta cápsula no es tuya", 403);
      const msgs = await listMessages(db, cap.id);
      await Promise.all(
        msgs.flatMap((m) => [db.messages.delete(`${cap.id}/${m.id}`), m.photoId ? db.photos.delete(m.photoId) : null])
      );
      await db.capsules.delete(`c/${cap.id}`);
      await db.capsules.delete(`o/${uid}/${cap.id}`);
      return json({ ok: true });
    }

    // dejar un mensaje (cualquiera, sin cuenta)
    if (c === "messages" && !d && method === "POST") {
      if (Date.now() >= cap.openAt) return fail("Esta cápsula ya se abrió y no recibe más mensajes");
      const body = await req.json().catch(() => ({}));
      const text = cleanText(body.text, 400);
      const author = cleanLine(body.author, 30) || "Alguien especial";
      const stickers = (Array.isArray(body.stickers) ? body.stickers : []).slice(0, 8).map(cleanEmoji).filter(Boolean);

      let photoBuf = null;
      if (body.photo) {
        const prefix = "data:image/jpeg;base64,";
        if (typeof body.photo !== "string" || !body.photo.startsWith(prefix)) return fail("La foto no es válida");
        photoBuf = Buffer.from(body.photo.slice(prefix.length), "base64");
        if (photoBuf.length < 100 || photoBuf[0] !== 0xff || photoBuf[1] !== 0xd8) return fail("La foto no es válida");
        if (photoBuf.length > MAX_PHOTO_BYTES) return fail("La foto es muy pesada, prueba con otra");
      }
      if (!text && !stickers.length && !photoBuf) return fail("Agrega un mensaje, un sticker o una foto");

      if ((await countMessages(db, cap.id)) >= MAX_MESSAGES_PER_CAPSULE) return fail("Esta cápsula ya está llena 🥲");

      let photoId = null;
      if (photoBuf) {
        photoId = rid(12);
        await db.photos.set(photoId, photoBuf.buffer.slice(photoBuf.byteOffset, photoBuf.byteOffset + photoBuf.length));
      }
      const msg = { id: rid(6), author, text, stickers, photoId, createdAt: Date.now() };
      await db.messages.setJSON(`${cap.id}/${msg.id}`, msg);
      return json({ ok: true, count: await countMessages(db, cap.id) }, 201);
    }

    // borrar un mensaje (solo la dueña/o)
    if (c === "messages" && d && method === "DELETE") {
      if (!uid || uid !== cap.ownerId) return fail("Esta cápsula no es tuya", 403);
      if (!validId(d)) return fail("Mensaje no encontrado", 404);
      const m = await db.messages.get(`${cap.id}/${d}`, { type: "json" });
      if (!m) return fail("Mensaje no encontrado", 404);
      await db.messages.delete(`${cap.id}/${d}`);
      if (m.photoId) await db.photos.delete(m.photoId);
      return json({ ok: true });
    }
  }

  return fail("No encontrado", 404);
}

/* ---------- página /c/:id con vista previa para WhatsApp, Facebook, etc. ---------- */
async function sharePage(db, req, url) {
  const id = url.pathname.split("/")[2];
  let html;
  try {
    const shell = await fetch(new URL("/", url.origin));
    html = await shell.text();
  } catch {
    return new Response("Cápsula del tiempo", { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } });
  }
  const cap = await loadCapsule(db, id);
  if (cap) {
    const title = `${cap.name} · Cápsula del tiempo`;
    const desc = `${cap.owner ? cap.owner + ": " : ""}${cap.message}`;
    const meta =
      `<meta property="og:title" content="${esc(title)}">` +
      `<meta property="og:description" content="${esc(desc)}">` +
      `<meta property="og:type" content="website">` +
      `<meta property="og:url" content="${esc(url.href)}">` +
      `<meta property="og:image" content="${esc(url.origin + "/og.png")}">` +
      `<meta name="twitter:card" content="summary_large_image">` +
      `<meta name="description" content="${esc(desc)}">`;
    html = html.replace("<!--META-->", meta).replace(/<title>[^<]*<\/title>/, `<title>${esc(title)}</title>`);
  }
  return new Response(html, {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" },
  });
}
