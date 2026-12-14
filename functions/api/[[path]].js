const CATALOG_KEY = "catalog.json";
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_VIDEO_BYTES = 25 * 1024 * 1024;
const IMAGE_TYPES = new Map([
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"]
]);
const VIDEO_TYPES = new Map([["video/mp4", "mp4"], ["video/webm", "webm"]]);
const STANDARD_CATEGORIES = new Map([
  ["charging", "Charging"],
  ["power-banks", "Power Banks"],
  ["cables", "Cables"],
  ["audio", "Audio & Earbuds"],
  ["smartwatches", "Smartwatches & Fitness Bands"],
  ["phone-cases", "Cases & Screen Guards"],
  ["storage", "Storage & Memory"],
  ["networking", "Wi-Fi & Networking"],
  ["lighting", "Ring Lights & Tripods"],
  ["gaming", "Gaming Accessories"],
  ["car-gadgets", "Car Gadgets"],
  ["smart-home", "Smart Home & Security"],
  ["portable-cooling", "Mini Fans & Cooling"],
  ["personal-care", "Clippers & Grooming"],
  ["accessories", "Accessories"],
  ["gadgets", "Gadgets"]
]);
const SESSION_COOKIE = "aa-admin-session";
const SESSION_SECONDS = 8 * 60 * 60;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_ATTEMPTS = 5;
const loginAttempts = new Map();

function clientIp(request) {
  return (
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

function getRateLimit(ip, now = Date.now()) {
  if (loginAttempts.size > 200) {
    for (const [key, entry] of loginAttempts) {
      if (now - entry.start >= LOGIN_WINDOW_MS) loginAttempts.delete(key);
    }
  }
  const entry = loginAttempts.get(ip);
  if (!entry || now - entry.start >= LOGIN_WINDOW_MS) return { limited: false, retryAfter: 0 };
  if (entry.count >= LOGIN_MAX_ATTEMPTS) {
    return { limited: true, retryAfter: Math.max(1, Math.ceil((LOGIN_WINDOW_MS - (now - entry.start)) / 1000)) };
  }
  return { limited: false, retryAfter: 0 };
}

function recordFailedLogin(ip, now = Date.now()) {
  const entry = loginAttempts.get(ip);
  if (!entry || now - entry.start >= LOGIN_WINDOW_MS) {
    loginAttempts.set(ip, { count: 1, start: now });
  } else {
    entry.count += 1;
  }
}
const OLD_STARTER_PRODUCTS = new Map([
  ["starter-01", ["Everyday charging set", "A handy mix of chargers and cables"]],
  ["starter-02", ["Cable colour collection", "Cable options in a range of colours"]],
  ["starter-03", ["Phone accessory bundle", "A little bit of everything for your phone"]],
  ["starter-04", ["Charging & adapter picks", "Adapters and charging accessories"]],
  ["starter-05", ["Cable & connector mix", "Different cable and connector styles"]],
  ["starter-06", ["Mobile essentials bundle", "Useful add-ons for your everyday carry"]],
  ["starter-07", ["Power & charging picks", "Chargers and leads for daily use"]],
  ["starter-08", ["Cable essentials", "Browse the available cable selection"]],
  ["starter-09", ["Handy gadget selection", "Small tech finds for home and travel"]],
  ["starter-10", ["Adapter & audio accessories", "Ask which options work with your device"]],
  ["starter-11", ["Phone accessories, assorted", "More useful extras in one collection"]]
]);

export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, "") || "/";

  try {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request, url) });
    if (request.method === "GET" && path === "/api/health") return json({ ok: true });
    if (request.method === "GET" && path === "/api/products") {
      const products = await readCatalog(context);
      return json(products.filter(product => !product.deleted_at && product.is_published !== false && product.is_published !== 0));
    }
    if (request.method === "GET" && path.startsWith("/api/images/")) {
      return serveImage(path.slice("/api/images/".length), env);
    }
    if ((request.method === "GET" || request.method === "HEAD") && path.startsWith("/api/videos/")) {
      return serveVideo(path.slice("/api/videos/".length), request, env);
    }
    if (path === "/api/admin/login" && request.method === "POST") return login(request, env, url);
    if (path === "/api/admin/logout" && request.method === "POST") {
      await requireAdmin(request, env);
      assertSameOrigin(request, url);
      return new Response(null, { status: 204, headers: { "Set-Cookie": expiredCookie() } });
    }

    if (!path.startsWith("/api/admin/")) return json({ error: "Not found." }, 404);
    await requireAdmin(request, env);
    if (request.method !== "GET") assertSameOrigin(request, url);

    if (path === "/api/admin/products" && request.method === "GET") return json(await readCatalog(context));
    if (path === "/api/admin/products" && request.method === "POST") return createProduct(request, context);
    if (path === "/api/admin/products" && request.method === "PUT") return restoreProducts(request, context);
    if (path === "/api/admin/images" && request.method === "POST") return uploadImage(request, env, url);
    if (path.startsWith("/api/admin/images/") && request.method === "DELETE") {
      return deleteImage(path.slice("/api/admin/images/".length), env);
    }
    if (path === "/api/admin/videos" && request.method === "POST") return uploadVideo(request, env);
    if (path.startsWith("/api/admin/videos/") && request.method === "DELETE") {
      return deleteVideo(path.slice("/api/admin/videos/".length), env);
    }
    const restoreMatch = path.match(/^\/api\/admin\/products\/([a-zA-Z0-9-]+)\/restore$/);
    if (restoreMatch && request.method === "POST") return restoreTrashedProduct(restoreMatch[1], context);
    const productMatch = path.match(/^\/api\/admin\/products\/([a-zA-Z0-9-]+)$/);
    if (productMatch && request.method === "PATCH") return updateProduct(request, productMatch[1], context);
    if (productMatch && request.method === "DELETE") return deleteProduct(productMatch[1], context, url);
    return json({ error: "Not found." }, 404);
  } catch (error) {
    const status = error.status || 500;
    if (status >= 500) console.error("AA Digital World Pages API error", error.message);
    return json({ error: status >= 500 ? "The request could not be completed." : error.message }, status);
  }
}

function json(value, status = 200, extraHeaders = {}) {
  const headers = new Headers(extraHeaders);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify(value), { status, headers });
}

function corsHeaders(request, url) {
  const origin = request.headers.get("Origin");
  const headers = new Headers({ "Vary": "Origin", "Access-Control-Allow-Methods": "GET,POST,PATCH,DELETE,OPTIONS", "Access-Control-Allow-Headers": "Content-Type" });
  if (origin === url.origin) headers.set("Access-Control-Allow-Origin", origin);
  return headers;
}

function assertSameOrigin(request, url) {
  if (request.headers.get("Origin") !== url.origin) throw httpError("Request origin is not allowed.", 403);
}

async function login(request, env, url) {
  assertSameOrigin(request, url);
  if (!env.ADMIN_EMAIL || !env.ADMIN_PASSWORD || !env.SESSION_SECRET) {
    return json({ error: "Admin login is not configured yet." }, 503);
  }
  const ip = clientIp(request);
  const limit = getRateLimit(ip);
  if (limit.limited) {
    return json({ error: "Too many sign-in attempts. Please wait a few minutes and try again." }, 429, { "Retry-After": String(limit.retryAfter) });
  }
  const body = await request.json();
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  const emailMatches = await constantTimeEqual(email, env.ADMIN_EMAIL.trim().toLowerCase());
  const passwordMatches = await constantTimeEqual(password, env.ADMIN_PASSWORD);
  if (!emailMatches || !passwordMatches) {
    recordFailedLogin(ip);
    return json({ error: "Email or password is incorrect." }, 401);
  }
  loginAttempts.delete(ip);
  const token = await createToken(env.ADMIN_EMAIL.trim().toLowerCase(), env.SESSION_SECRET);
  return json({ email: env.ADMIN_EMAIL.trim().toLowerCase() }, 200, {
    "Set-Cookie": `${SESSION_COOKIE}=${token}; Path=/api/admin; Max-Age=${SESSION_SECONDS}; HttpOnly; Secure; SameSite=Strict`
  });
}

async function requireAdmin(request, env) {
  const token = readCookie(request.headers.get("Cookie") || "", SESSION_COOKIE);
  if (!token || !env.SESSION_SECRET || !env.ADMIN_EMAIL) throw httpError("Sign in to manage the catalog.", 401);
  const payload = await verifyToken(token, env.SESSION_SECRET);
  if (!payload || payload.sub !== env.ADMIN_EMAIL.trim().toLowerCase() || payload.exp <= Math.floor(Date.now() / 1000)) {
    throw httpError("Your admin session has expired. Please sign in again.", 401);
  }
}

function readCookie(header, name) {
  for (const part of header.split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return "";
}

function expiredCookie() {
  return `${SESSION_COOKIE}=; Path=/api/admin; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
}

async function createToken(email, secret) {
  const payload = base64url(JSON.stringify({ sub: email, exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS }));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return `${payload}.${base64url(signature)}`;
}

async function verifyToken(token, secret) {
  try {
    const [payloadPart, signaturePart] = token.split(".");
    if (!payloadPart || !signaturePart) return null;
    const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const valid = await crypto.subtle.verify("HMAC", key, fromBase64url(signaturePart), new TextEncoder().encode(payloadPart));
    return valid ? JSON.parse(new TextDecoder().decode(fromBase64url(payloadPart))) : null;
  } catch { return null; }
}

function base64url(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  return Uint8Array.from(atob(padded), character => character.charCodeAt(0));
}

async function constantTimeEqual(leftValue, rightValue) {
  const encoder = new TextEncoder();
  const [left, right] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(leftValue)),
    crypto.subtle.digest("SHA-256", encoder.encode(rightValue))
  ]);
  const a = new Uint8Array(left), b = new Uint8Array(right);
  let difference = 0;
  for (let index = 0; index < a.length; index++) difference |= a[index] ^ b[index];
  return difference === 0;
}

function toHex(buffer) {
  return Array.from(new Uint8Array(buffer))
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

async function sha256Hex(data) {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : (data instanceof Uint8Array ? data : new Uint8Array(data));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return toHex(hash);
}

async function hmacSha256(key, data) {
  const dataBytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  let cryptoKey;
  if (key instanceof CryptoKey) {
    cryptoKey = key;
  } else {
    const rawKey = typeof key === "string" ? new TextEncoder().encode(key) : key;
    cryptoKey = await crypto.subtle.importKey(
      "raw",
      rawKey,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
  }
  return await crypto.subtle.sign("HMAC", cryptoKey, dataBytes);
}

function parseContentRange(header) {
  if (!header) return null;
  const match = header.match(/^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/);
  if (!match) return null;
  const offset = parseInt(match[1], 10);
  const end = parseInt(match[2], 10);
  const total = match[3] !== "*" ? parseInt(match[3], 10) : undefined;
  return { offset, length: end - offset + 1, total };
}

function createS3Storage(env) {
  const bucket = env.AWS_S3_BUCKET || env.S3_BUCKET || "aa-digital-world-product-images";
  const region = env.AWS_REGION || env.AWS_DEFAULT_REGION || "eu-west-2";
  const accessKeyId = env.AWS_ACCESS_KEY_ID;
  const secretAccessKey = env.AWS_SECRET_ACCESS_KEY;

  if (!accessKeyId || !secretAccessKey) {
    throw httpError("AWS S3 credentials missing. Please set AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.", 503);
  }

  const host = `${bucket}.s3.${region}.amazonaws.com`;
  const endpoint = `https://${host}`;

  async function request(method, key, options = {}) {
    const canonicalUri = "/" + key.split("/").map(encodeURIComponent).join("/");
    const url = new URL(canonicalUri, endpoint);

    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    const dateStamp = amzDate.slice(0, 8);

    const bodyBytes = options.body
      ? (typeof options.body === "string"
          ? new TextEncoder().encode(options.body)
          : (options.body instanceof Uint8Array
              ? options.body
              : (options.body instanceof ArrayBuffer
                  ? new Uint8Array(options.body)
                  : new Uint8Array(await new Response(options.body).arrayBuffer()))))
      : new Uint8Array(0);

    const payloadHash = await sha256Hex(bodyBytes);

    const headersToSign = new Map();
    headersToSign.set("host", host);
    headersToSign.set("x-amz-date", amzDate);
    headersToSign.set("x-amz-content-sha256", payloadHash);

    if (options.contentType) {
      headersToSign.set("content-type", options.contentType);
    }
    if (options.cacheControl) {
      headersToSign.set("cache-control", options.cacheControl);
    }
    if (options.range) {
      headersToSign.set("range", options.range);
    }

    const sortedHeaderKeys = Array.from(headersToSign.keys()).sort();
    const canonicalHeaders = sortedHeaderKeys.map(k => `${k}:${headersToSign.get(k).trim()}\n`).join("");
    const signedHeaders = sortedHeaderKeys.join(";");

    const canonicalRequest = [
      method,
      canonicalUri,
      "",
      canonicalHeaders,
      signedHeaders,
      payloadHash
    ].join("\n");

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      await sha256Hex(canonicalRequest)
    ].join("\n");

    const kDate = await hmacSha256("AWS4" + secretAccessKey, dateStamp);
    const kRegion = await hmacSha256(kDate, region);
    const kService = await hmacSha256(kRegion, "s3");
    const kSigning = await hmacSha256(kService, "aws4_request");
    const signature = toHex(await hmacSha256(kSigning, stringToSign));

    const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const headers = new Headers();
    for (const [k, v] of headersToSign.entries()) {
      headers.set(k, v);
    }
    headers.set("Authorization", authorization);

    return await fetch(url.toString(), {
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : bodyBytes
    });
  }

  return {
    async get(key, options = {}) {
      let rangeHeader = undefined;
      if (options.range) {
        if (typeof options.range === "string") {
          rangeHeader = options.range;
        } else if (typeof options.range.get === "function") {
          rangeHeader = options.range.get("Range") || options.range.get("range");
        } else if (typeof options.range.range === "string") {
          rangeHeader = options.range.range;
        }
      }

      const res = await request("GET", key, { range: rangeHeader });
      if (res.status === 404) return null;
      if (!res.ok && res.status !== 206) {
        throw new Error(`S3 GetObject failed (${res.status}): ${await res.text()}`);
      }

      const rangeParsed = parseContentRange(res.headers.get("Content-Range"));
      const totalSize = rangeParsed?.total ?? Number(res.headers.get("Content-Length") || 0);

      return {
        body: res.body,
        status: res.status,
        async text() { return await res.text(); },
        async arrayBuffer() { return await res.arrayBuffer(); },
        async json() { return await res.json(); },
        httpMetadata: {
          contentType: res.headers.get("Content-Type") || "",
          cacheControl: res.headers.get("Cache-Control") || ""
        },
        httpEtag: res.headers.get("ETag") || "",
        size: totalSize,
        range: rangeParsed ? { offset: rangeParsed.offset, length: rangeParsed.length } : null,
        writeHttpMetadata(targetHeaders) {
          const ct = res.headers.get("Content-Type");
          if (ct) targetHeaders.set("Content-Type", ct);
          const cc = res.headers.get("Cache-Control");
          if (cc) targetHeaders.set("Cache-Control", cc);
        }
      };
    },

    async head(key) {
      const res = await request("HEAD", key);
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`S3 HeadObject failed (${res.status})`);
      }
      return {
        httpMetadata: {
          contentType: res.headers.get("Content-Type") || "",
          cacheControl: res.headers.get("Cache-Control") || ""
        },
        httpEtag: res.headers.get("ETag") || "",
        size: Number(res.headers.get("Content-Length") || 0),
        range: null,
        writeHttpMetadata(targetHeaders) {
          const ct = res.headers.get("Content-Type");
          if (ct) targetHeaders.set("Content-Type", ct);
          const cc = res.headers.get("Cache-Control");
          if (cc) targetHeaders.set("Cache-Control", cc);
        }
      };
    },

    async put(key, body, options = {}) {
      const contentType = options.httpMetadata?.contentType || "application/octet-stream";
      const cacheControl = options.httpMetadata?.cacheControl;
      const res = await request("PUT", key, {
        body,
        contentType,
        cacheControl
      });
      if (!res.ok) {
        throw new Error(`S3 PutObject failed (${res.status}): ${await res.text()}`);
      }
      return { key };
    },

    async delete(key) {
      const res = await request("DELETE", key);
      if (!res.ok && res.status !== 404) {
        throw new Error(`S3 DeleteObject failed (${res.status}): ${await res.text()}`);
      }
    }
  };
}

function getStorage(env) {
  const hasS3Config = Boolean(env.AWS_S3_BUCKET || env.S3_BUCKET || env.AWS_ACCESS_KEY_ID);
  const preferS3 = env.STORAGE_BACKEND === "s3" || env.USE_S3 === "true";
  const preferR2 = env.STORAGE_BACKEND === "r2" || env.USE_R2 === "true";

  if (preferS3 || (!preferR2 && hasS3Config && !env.PRODUCT_IMAGES)) {
    return createS3Storage(env);
  }
  if (!preferS3 && env.PRODUCT_IMAGES) {
    return env.PRODUCT_IMAGES;
  }
  if (hasS3Config) {
    return createS3Storage(env);
  }
  throw httpError("Storage is not configured: neither Cloudflare R2 binding nor AWS S3 is available.", 503);
}

async function readCatalog(context) {
  const { env, request } = context;
  const storage = getStorage(env);
  const stored = await storage.get(CATALOG_KEY);
  if (stored) {
    try {
      const catalog = JSON.parse(await stored.text());
      if (Array.isArray(catalog)) return await migrateStarterProducts(catalog, context);
    } catch { throw new Error("The stored catalog is invalid JSON."); }
    throw new Error("The stored catalog is not a product list.");
  }

  // Seed the catalog from the checked-in starter list on the first request.
  const assetUrl = new URL("/catalog.json", request.url);
  const asset = await env.ASSETS.fetch(new Request(assetUrl));
  if (!asset.ok) return [];
  const catalog = await asset.json();
  if (!Array.isArray(catalog)) throw new Error("The starter catalog is invalid.");
  await saveCatalog(env, catalog);
  return catalog;
}

async function migrateStarterProducts(catalog, context) {
  const candidates = catalog.filter(product => {
    const old = OLD_STARTER_PRODUCTS.get(product.id);
    return old && product.name === old[0] && product.detail === old[1]
      && product.price_ngn == null && product.stock_quantity === 0
      && !product.sku && !product.brand && !product.compatibility && !product.updated_at
      && product.is_available === true && product.is_published === true;
  });
  if (!candidates.length) return catalog;

  const asset = await context.env.ASSETS.fetch(new Request(new URL("/catalog.json", context.request.url)));
  if (!asset.ok) return catalog;
  const seeds = await asset.json();
  const byId = new Map(seeds.map(product => [product.id, product]));
  const upgrades = new Map(candidates.map(product => [product.id, byId.get(product.id)]));
  let changed = false;
  const migrated = catalog.map(product => {
    const replacement = upgrades.get(product.id);
    if (!replacement) return product;
    changed = true;
    return { ...replacement, ...(product.created_at ? { created_at: product.created_at } : {}) };
  });
  if (changed) await saveCatalog(context.env, migrated);
  return migrated;
}

async function saveCatalog(env, catalog) {
  const storage = getStorage(env);
  await storage.put(CATALOG_KEY, JSON.stringify(catalog), {
    httpMetadata: { contentType: "application/json; charset=utf-8", cacheControl: "no-store" }
  });
}

async function serveImage(rawKey, env) {
  let key;
  try { key = rawKey.split("/").map(decodeURIComponent).join("/"); }
  catch { return json({ error: "Image not found." }, 404); }
  if (!/^products\/[a-f0-9-]+\.(jpg|png|webp)$/i.test(key)) return json({ error: "Image not found." }, 404);
  const storage = getStorage(env);
  const object = await storage.get(key);
  if (!object) return json({ error: "Image not found." }, 404);
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("ETag", object.httpEtag);
  if (headers.get("Content-Type")?.startsWith("image/svg")) return json({ error: "Image not found." }, 404);
  return new Response(object.body, { headers });
}

async function serveVideo(rawKey, request, env) {
  let key;
  try { key = rawKey.split("/").map(decodeURIComponent).join("/"); }
  catch { return json({ error: "Video not found." }, 404); }
  if (!/^videos\/[a-f0-9-]+\.(mp4|webm)$/i.test(key)) return json({ error: "Video not found." }, 404);
  const storage = getStorage(env);
  const object = request.method === "HEAD"
    ? await storage.head(key)
    : await storage.get(key, request.headers.has("Range") ? { range: request.headers } : undefined);
  if (!object) return json({ error: "Video not found." }, 404);
  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set("Content-Type", object.httpMetadata?.contentType || (key.endsWith(".webm") ? "video/webm" : "video/mp4"));
  headers.set("Cache-Control", "public, max-age=31536000, immutable");
  headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Length", String(object.range?.length ?? object.size));
  headers.set("ETag", object.httpEtag);
  headers.set("X-Content-Type-Options", "nosniff");
  if (object.range) {
    headers.set("Content-Range", `bytes ${object.range.offset}-${object.range.offset + object.range.length - 1}/${object.size}`);
  }
  const status = object.range ? 206 : 200;
  return new Response(request.method === "HEAD" ? null : object.body, { status, headers });
}

async function uploadImage(request, env, url) {
  const type = (request.headers.get("Content-Type") || "").toLowerCase();
  const extension = IMAGE_TYPES.get(type);
  if (!extension) return json({ error: "Choose a JPG, PNG or WebP image." }, 415);
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > MAX_IMAGE_BYTES) return json({ error: "The image must be 5 MB or smaller." }, 413);
  const body = await request.arrayBuffer();
  if (!body.byteLength || body.byteLength > MAX_IMAGE_BYTES) return json({ error: "The image must be between 1 byte and 5 MB." }, 413);
  const key = `products/${crypto.randomUUID()}.${extension}`;
  const storage = getStorage(env);
  await storage.put(key, body, {
    httpMetadata: { contentType: type, cacheControl: "public, max-age=31536000, immutable" }
  });
  return json({ key, imageUrl: `${url.origin}/api/images/${key}` }, 201);
}

async function deleteImage(rawKey, env) {
  let key;
  try { key = rawKey.split("/").map(decodeURIComponent).join("/"); }
  catch { return json({ error: "Invalid image path." }, 400); }
  if (!/^products\/[a-f0-9-]+\.(jpg|png|webp)$/i.test(key)) return json({ error: "Invalid image path." }, 400);
  const storage = getStorage(env);
  await storage.delete(key);
  return new Response(null, { status: 204 });
}

async function uploadVideo(request, env) {
  const type = (request.headers.get("Content-Type") || "").toLowerCase();
  const extension = VIDEO_TYPES.get(type);
  if (!extension) return json({ error: "Choose an MP4 or WebM video." }, 415);
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > MAX_VIDEO_BYTES) return json({ error: "The video must be 25 MB or smaller." }, 413);
  const body = await request.arrayBuffer();
  if (!body.byteLength || body.byteLength > MAX_VIDEO_BYTES) return json({ error: "The video must be between 1 byte and 25 MB." }, 413);
  const key = `videos/${crypto.randomUUID()}.${extension}`;
  const storage = getStorage(env);
  await storage.put(key, body, {
    httpMetadata: { contentType: type, cacheControl: "public, max-age=31536000, immutable" }
  });
  return json({ key, videoUrl: `/api/videos/${key}` }, 201);
}

async function deleteVideo(rawKey, env) {
  let key;
  try { key = rawKey.split("/").map(decodeURIComponent).join("/"); }
  catch { return json({ error: "Invalid video path." }, 400); }
  if (!/^videos\/[a-f0-9-]+\.(mp4|webm)$/i.test(key)) return json({ error: "Invalid video path." }, 400);
  const storage = getStorage(env);
  await storage.delete(key);
  return new Response(null, { status: 204 });
}

function normalizeProduct(body, imageUrl) {
  const name = String(body.name || "").trim();
  const detail = String(body.detail || "").trim();
  const rawCategory = String(body.category_name || body.category || "").trim().replace(/\s+/g, " ");
  const category = rawCategory.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const categoryName = STANDARD_CATEGORIES.get(category) || rawCategory;
  const price = body.price_ngn === "" || body.price_ngn == null ? null : Number(body.price_ngn);
  const stock = body.stock_quantity === "" || body.stock_quantity == null ? null : Number(body.stock_quantity);
  const videoUrl = body.video_url == null || body.video_url === "" ? null : String(body.video_url).trim();

  let images = [];
  if (Array.isArray(body.images)) {
    images = body.images.filter(url => typeof url === "string" && url.trim().length <= 500 && url.trim().length > 0).map(url => url.trim());
  }
  imageUrl = typeof imageUrl === "string" ? imageUrl.trim() : "";
  if (imageUrl && !images.includes(imageUrl)) {
    images.unshift(imageUrl);
  }
  const primaryImageUrl = images[0] || imageUrl;

  if (name.length < 2 || name.length > 90) throw httpError("Product name must be 2–90 characters.", 400);
  if (rawCategory.length < 2 || rawCategory.length > 40 || !category || category.length > 50) {
    throw httpError("Enter a category between 2 and 40 characters.", 400);
  }
  if (detail.length < 2 || detail.length > 180) throw httpError("Description must be 2–180 characters.", 400);
  if (price !== null && (!Number.isFinite(price) || price < 0)) throw httpError("Enter a valid price in naira.", 400);
  if (stock !== null && (!Number.isInteger(stock) || stock < 0)) throw httpError("Stock quantity must be zero or more.", 400);
  if (!primaryImageUrl || primaryImageUrl.length > 500) throw httpError("Upload at least one valid product photo.", 400);
  if (videoUrl && !/^\/api\/videos\/videos\/[a-f0-9-]+\.(mp4|webm)$/i.test(videoUrl)) throw httpError("Upload a valid MP4 or WebM product video.", 400);
  const variants = [];
  if (Array.isArray(body.variants)) {
    if (body.variants.length > 30) throw httpError("A product can have up to 30 variants.", 400);
    for (const v of body.variants) {
      if (!v || typeof v !== "object") continue;
      const label = String(v.label || "").trim().slice(0, 40);
      if (!label) continue;
      const vPrice = v.price_ngn === "" || v.price_ngn == null ? null : Number(v.price_ngn);
      if (vPrice !== null && (!Number.isFinite(vPrice) || vPrice < 0)) {
        throw httpError("Enter a valid variant price in naira.", 400);
      }
      variants.push({ label, price_ngn: vPrice });
    }
  }

  return {
    name, category, category_name: categoryName, tag: String(body.tag || STANDARD_CATEGORIES.get(category) || categoryName), detail,
    sku: String(body.sku || "").trim() || null,
    brand: String(body.brand || "").trim() || null,
    compatibility: String(body.compatibility || "").trim() || null,
    price_ngn: price,
    stock_quantity: stock,
    variants,
    is_available: Boolean(body.is_available),
    is_published: Boolean(body.is_published),
    image_url: primaryImageUrl,
    images: images.length ? images : [primaryImageUrl],
    video_url: videoUrl
  };
}

async function createProduct(request, context) {
  const body = await request.json();
  const catalog = await readCatalog(context);
  const values = normalizeProduct(body, body.image_url);
  if (values.sku && catalog.some(item => item.sku && item.sku.toLowerCase() === values.sku.toLowerCase())) {
    throw httpError("That item code is already in use.", 409);
  }
  const product = { id: crypto.randomUUID(), ...values, created_at: new Date().toISOString() };
  catalog.unshift(product);
  await saveCatalog(context.env, catalog);
  return json(product, 201);
}

async function updateProduct(request, id, context) {
  const body = await request.json();
  const catalog = await readCatalog(context);
  const index = catalog.findIndex(item => item.id === id);
  if (index < 0) return json({ error: "Product not found." }, 404);
  const values = normalizeProduct({
    ...body,
    images: Object.hasOwn(body, "images") ? body.images : catalog[index].images,
    video_url: Object.hasOwn(body, "video_url") ? body.video_url : catalog[index].video_url,
    variants: Object.hasOwn(body, "variants") ? body.variants : catalog[index].variants
  }, body.image_url || catalog[index].image_url);
  if (values.sku && catalog.some((item, itemIndex) => itemIndex !== index && item.sku && item.sku.toLowerCase() === values.sku.toLowerCase())) {
    throw httpError("That item code is already in use.", 409);
  }
  const product = { ...catalog[index], ...values, updated_at: new Date().toISOString() };
  catalog[index] = product;
  await saveCatalog(context.env, catalog);
  return json(product);
}

async function restoreProducts(request, context) {
  const backup = await request.json();
  if (backup?.format !== "aa-digital-world-catalog" || backup.version !== 1 || !Array.isArray(backup.products)) {
    throw httpError("This is not a supported AA Digital World catalog backup.", 400);
  }
  if (backup.products.length > 500) throw httpError("A catalog backup can contain up to 500 products.", 400);
  const ids = new Set();
  const skus = new Set();
  const catalog = backup.products.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw httpError("The backup contains an invalid product record.", 400);
    const id = String(item?.id || "");
    if (!/^[a-zA-Z0-9-]{1,80}$/.test(id) || ids.has(id)) throw httpError("The backup has an invalid or repeated product ID.", 400);
    ids.add(id);
    const values = normalizeProduct(item, item.image_url);
    if (values.sku) {
      const sku = values.sku.toLowerCase();
      if (skus.has(sku)) throw httpError("The backup has repeated item codes.", 400);
      skus.add(sku);
    }
    return {
      id,
      ...values,
      created_at: typeof item.created_at === "string" ? item.created_at : new Date().toISOString(),
      ...(typeof item.updated_at === "string" ? { updated_at: item.updated_at } : {})
    };
  });
  await saveCatalog(context.env, catalog);
  return json(catalog);
}

async function restoreTrashedProduct(id, context) {
  const catalog = await readCatalog(context);
  const index = catalog.findIndex(item => item.id === id);
  if (index < 0) return json({ error: "Product not found." }, 404);
  const updated = { ...catalog[index], updated_at: new Date().toISOString() };
  delete updated.deleted_at;
  catalog[index] = updated;
  await saveCatalog(context.env, catalog);
  return json(updated);
}

async function deleteProduct(id, context, url) {
  const catalog = await readCatalog(context);
  const index = catalog.findIndex(item => item.id === id);
  if (index < 0) return json({ error: "Product not found." }, 404);
  const permanent = url.searchParams.get("permanent") === "1" || Boolean(catalog[index].deleted_at);
  if (!permanent) {
    catalog[index] = {
      ...catalog[index],
      is_published: false,
      deleted_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    await saveCatalog(context.env, catalog);
    return json(catalog[index]);
  }
  const [product] = catalog.splice(index, 1);
  await saveCatalog(context.env, catalog);
  const storage = getStorage(context.env);

  const productImages = Array.isArray(product.images) && product.images.length ? product.images : (product.image_url ? [product.image_url] : []);
  for (const imgUrlStr of productImages) {
    let imageUrl;
    try { imageUrl = new URL(imgUrlStr, url.origin); }
    catch { imageUrl = null; }
    const imagePrefix = "/api/images/";
    if (imageUrl?.origin === url.origin && imageUrl.pathname.startsWith(imagePrefix)) {
      let key;
      try { key = imageUrl.pathname.slice(imagePrefix.length).split("/").map(decodeURIComponent).join("/"); }
      catch { key = ""; }
      if (/^products\/[a-f0-9-]+\.(jpg|png|webp)$/i.test(key)
        && !catalog.some(item => (Array.isArray(item.images) ? item.images.includes(imgUrlStr) : item.image_url === imgUrlStr))) {
        await storage.delete(key);
      }
    }
  }

  const videoKey = storedVideoKey(product.video_url, url.origin);
  if (videoKey && !catalog.some(item => item.video_url === product.video_url)) {
    await storage.delete(videoKey);
  }
  return new Response(null, { status: 204 });
}

function storedVideoKey(value, origin) {
  try {
    const videoUrl = new URL(value, origin);
    if (videoUrl.origin !== origin || !videoUrl.pathname.startsWith("/api/videos/")) return null;
    const key = videoUrl.pathname.slice("/api/videos/".length).split("/").map(decodeURIComponent).join("/");
    return /^videos\/[a-f0-9-]+\.(mp4|webm)$/i.test(key) ? key : null;
  } catch { return null; }
}

function httpError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}
