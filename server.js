const path = require("path");
const fs = require("fs");
const fsp = require("fs/promises");
const http = require("http");
const { randomUUID, randomBytes } = require("crypto");
const express = require("express");
const multer = require("multer");
const { WebSocketServer } = require("ws");
const {
  UPLOADS_DIR,
  TOKEN_TTL_MS,
  ensureStoreReady,
  registerUser,
  authenticateUser,
  issueAuthToken,
  getUserByToken,
  revokeAuthToken
} = require("./storage");

const PORT = Number(process.env.PORT) || 3000;
const SUBPROTOCOL = "rtmsg.v1.json";
const WS_OPEN = 1;
const HEARTBEAT_MS = 25_000;
const SESSION_TTL_MS = 3 * 60_000;
const WS_AUTH_TIMEOUT_MS = 10_000;
const MAX_MESSAGE_LENGTH = 1_500;
const MAX_ROOM_LENGTH = 32;
const MIN_USERNAME_LENGTH = 3;
const MAX_USERNAME_LENGTH = 24;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 72;
const MAX_FILE_SIZE_BYTES = 8 * 1024 * 1024;
const ONE_TIME_FILE_TTL_MS = 5 * 60_000;
const RATE_WINDOW_MS = 10 * 60_000;
const PUBLIC_DIR = path.join(__dirname, "public");

const app = express();
const server = http.createServer(app);
const rooms = new Map();
const sessions = new Map();
const roomSeq = new Map();
const oneTimeFiles = new Map();
const rateBuckets = new Map();

const ALLOWED_FILE_MIME_PREFIXES = ["image/", "text/"];
const ALLOWED_FILE_MIME_EXACT = new Set([
  "application/pdf",
  "application/zip",
  "application/json",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
]);

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, callback) => {
      callback(null, UPLOADS_DIR);
    },
    filename: (_req, file, callback) => {
      const rawExtension = path.extname(file.originalname || "").toLowerCase();
      const safeExtension = rawExtension.replace(/[^a-z0-9.]/g, "").slice(0, 10);
      callback(null, `${randomUUID()}${safeExtension}`);
    }
  }),
  limits: {
    files: 1,
    fileSize: MAX_FILE_SIZE_BYTES
  },
  fileFilter: (_req, file, callback) => {
    const mime = typeof file.mimetype === "string" ? file.mimetype.toLowerCase() : "";
    const allowed =
      ALLOWED_FILE_MIME_EXACT.has(mime) || ALLOWED_FILE_MIME_PREFIXES.some((prefix) => mime.startsWith(prefix));
    if (!allowed) {
      callback(new Error("UNSUPPORTED_FILE_TYPE"));
      return;
    }
    callback(null, true);
  }
});

const wss = new WebSocketServer({
  server,
  path: "/ws",
  maxPayload: 64 * 1024,
  handleProtocols(protocols) {
    const offered = Array.from(protocols);
    return offered.includes(SUBPROTOCOL) ? SUBPROTOCOL : false;
  }
});

function nowIso() {
  return new Date().toISOString();
}

function parsePositiveInt(raw, fallback = 0) {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    return fallback;
  }
  return value;
}

function cleanRoom(raw) {
  if (typeof raw !== "string") {
    return "general";
  }
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, "-").slice(0, MAX_ROOM_LENGTH);
  const safe = normalized.replace(/[^a-z0-9_-]/g, "");
  return safe || "general";
}

function cleanAuthUsername(raw) {
  if (typeof raw !== "string") {
    return "";
  }
  const username = raw.trim();
  const validLength = username.length >= MIN_USERNAME_LENGTH && username.length <= MAX_USERNAME_LENGTH;
  if (!validLength) {
    return "";
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
    return "";
  }
  return username;
}

function passwordIsValid(raw) {
  return typeof raw === "string" && raw.length >= MIN_PASSWORD_LENGTH && raw.length <= MAX_PASSWORD_LENGTH;
}

function cleanFileName(raw) {
  if (typeof raw !== "string") {
    return "file";
  }
  const base = path.basename(raw);
  const safe = base.replace(/[^\w.\- ()]/g, "_").trim().slice(0, 120);
  return safe || "file";
}

function contentDispositionFileName(name) {
  return cleanFileName(name).replace(/"/g, "");
}

function createRateLimiter(maxPerWindow, scope = "") {
  return (req, res, next) => {
    const now = Date.now();
    const keyScope = scope || req.path;
    const key = `${req.ip}:${keyScope}`;
    const current = rateBuckets.get(key);

    if (!current || current.expiresAt <= now) {
      rateBuckets.set(key, {
        count: 1,
        expiresAt: now + RATE_WINDOW_MS
      });
      next();
      return;
    }

    current.count += 1;
    if (current.count > maxPerWindow) {
      const retryAfter = Math.max(1, Math.ceil((current.expiresAt - now) / 1000));
      res.setHeader("Retry-After", String(retryAfter));
      res.status(429).json({
        ok: false,
        error: "RATE_LIMITED",
        message: "Too many requests. Please try again shortly."
      });
      return;
    }

    next();
  };
}

function extractBearerToken(req) {
  const header = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
  if (!header.startsWith("Bearer ")) {
    return "";
  }
  return header.slice("Bearer ".length).trim();
}

function originIsAllowed(req) {
  const originHeader = typeof req.headers.origin === "string" ? req.headers.origin : "";
  if (!originHeader) {
    return true;
  }
  const host = typeof req.headers.host === "string" ? req.headers.host : "";
  if (!host) {
    return false;
  }
  try {
    const originUrl = new URL(originHeader);
    return originUrl.host === host;
  } catch (_error) {
    return false;
  }
}

function setSecurityHeaders(req, res, next) {
  const wsScheme = req.secure ? "wss:" : "ws:";
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), usb=()");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' ${wsScheme} wss:; font-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'`
  );
  next();
}

async function requireAuth(req, res, next) {
  try {
    const token = extractBearerToken(req);
    if (!token) {
      res.status(401).json({
        ok: false,
        error: "AUTH_REQUIRED",
        message: "Use Authorization: Bearer <token>."
      });
      return;
    }
    const user = await getUserByToken(token);
    if (!user) {
      res.status(401).json({
        ok: false,
        error: "AUTH_INVALID",
        message: "Token is missing, expired, or invalid."
      });
      return;
    }
    req.authToken = token;
    req.authUser = user;
    next();
  } catch (error) {
    next(error);
  }
}

function getOrCreateRoom(roomName) {
  if (rooms.has(roomName)) {
    return rooms.get(roomName);
  }
  const room = {
    name: roomName,
    clients: new Set()
  };
  rooms.set(roomName, room);
  return room;
}

function listUsers(room) {
  return Array.from(room.clients, (client) => client.username).sort((a, b) => a.localeCompare(b));
}

function nextRoomSeq(roomName) {
  const current = roomSeq.get(roomName) || 1;
  roomSeq.set(roomName, current + 1);
  return current;
}

function send(ws, payload) {
  if (!ws || ws.readyState !== WS_OPEN) {
    return;
  }
  ws.send(JSON.stringify(payload));
}

function sendError(ws, code, message) {
  send(ws, {
    type: "error",
    code,
    message,
    at: nowIso()
  });
}

function broadcast(room, payload, excludeClient = null) {
  for (const client of room.clients) {
    if (excludeClient && client === excludeClient) {
      continue;
    }
    send(client, payload);
  }
}

function getSession(sessionId) {
  if (typeof sessionId !== "string" || !sessionId) {
    return null;
  }
  const session = sessions.get(sessionId);
  if (!session) {
    return null;
  }
  if (!session.connected && session.expiresAt && session.expiresAt <= Date.now()) {
    sessions.delete(sessionId);
    return null;
  }
  return session;
}

function applyAck(ws, seq) {
  const parsed = parsePositiveInt(seq, -1);
  if (parsed < 0) {
    return;
  }
  ws.lastSeenSeq = Math.max(ws.lastSeenSeq, parsed);
  const session = sessions.get(ws.sessionId);
  if (session) {
    session.lastSeenSeq = Math.max(session.lastSeenSeq || 0, ws.lastSeenSeq);
    session.updatedAt = Date.now();
  }
}

function joinRoom(ws, roomName) {
  const room = getOrCreateRoom(roomName);
  room.clients.add(ws);
  ws.roomName = room.name;
  return room;
}

function leaveRoom(ws, reason = "disconnect") {
  if (!ws.authenticated || !ws.roomName) {
    return;
  }
  const room = rooms.get(ws.roomName);
  if (!room) {
    return;
  }

  room.clients.delete(ws);

  const session = sessions.get(ws.sessionId);
  if (session) {
    session.connected = false;
    session.lastSeenSeq = Math.max(session.lastSeenSeq || 0, ws.lastSeenSeq || 0);
    session.expiresAt = Date.now() + SESSION_TTL_MS;
    session.updatedAt = Date.now();
  }

  broadcast(room, {
    type: "presence",
    action: "leave",
    user: ws.username,
    reason,
    users: listUsers(room),
    at: nowIso()
  });

  ws.authenticated = false;
}

async function handleHello(ws, payload) {
  if (ws.authenticated) {
    sendError(ws, "ALREADY_AUTHENTICATED", "hello has already been processed for this connection.");
    return;
  }

  const token = typeof payload.token === "string" ? payload.token : "";
  const user = await getUserByToken(token);
  if (!user) {
    sendError(ws, "AUTH_REQUIRED", "Provide a valid auth token from /api/auth/login.");
    ws.close(4401, "auth_required");
    return;
  }

  const requestedSessionId = typeof payload.sessionId === "string" ? payload.sessionId : "";
  const roomName = cleanRoom(payload.room);
  const clientLastSeen = parsePositiveInt(payload.lastSeenSeq, 0);

  let session = getSession(requestedSessionId);
  let resumed = false;

  const canResume =
    session &&
    !session.connected &&
    session.userId === user.id &&
    session.room === roomName &&
    session.username === user.username;

  if (canResume) {
    resumed = true;
  } else {
    session = {
      id: randomUUID(),
      userId: user.id,
      username: user.username,
      room: roomName,
      lastSeenSeq: clientLastSeen,
      connected: false,
      expiresAt: 0,
      updatedAt: Date.now()
    };
    sessions.set(session.id, session);
  }

  ws.sessionId = session.id;
  ws.userId = user.id;
  ws.username = user.username;
  ws.lastSeenSeq = Math.max(session.lastSeenSeq || 0, clientLastSeen);
  ws.authenticated = true;

  if (ws.authTimeout) {
    clearTimeout(ws.authTimeout);
    ws.authTimeout = null;
  }

  session.connected = true;
  session.lastSeenSeq = ws.lastSeenSeq;
  session.expiresAt = 0;
  session.updatedAt = Date.now();

  const room = joinRoom(ws, session.room);

  send(ws, {
    type: "welcome",
    resumed,
    username: ws.username,
    room: room.name,
    sessionId: session.id,
    lastSeenSeq: ws.lastSeenSeq,
    heartbeatMs: HEARTBEAT_MS,
    sessionTtlMs: SESSION_TTL_MS,
    maxMessageLength: MAX_MESSAGE_LENGTH,
    subprotocol: SUBPROTOCOL,
    authTokenTtlMs: TOKEN_TTL_MS,
    ephemeral: true,
    historyAvailable: false,
    singleViewFiles: true,
    at: nowIso()
  });

  send(ws, {
    type: "presence_snapshot",
    users: listUsers(room),
    at: nowIso()
  });

  broadcast(room, {
    type: "presence",
    action: "join",
    user: ws.username,
    users: listUsers(room),
    at: nowIso()
  });
}

async function handleChatMessage(ws, payload) {
  if (!ws.authenticated) {
    sendError(ws, "NOT_AUTHENTICATED", "Send hello before messaging.");
    return;
  }
  if (typeof payload.body !== "string") {
    sendError(ws, "BAD_MESSAGE", "body must be a string.");
    return;
  }

  const body = payload.body.trim();
  if (!body) {
    return;
  }
  if (body.length > MAX_MESSAGE_LENGTH) {
    sendError(ws, "MESSAGE_TOO_LONG", `body exceeds ${MAX_MESSAGE_LENGTH} characters.`);
    return;
  }

  const room = rooms.get(ws.roomName);
  if (!room) {
    sendError(ws, "ROOM_NOT_FOUND", "Room not found.");
    return;
  }

  const event = {
    type: "message",
    id: randomUUID(),
    seq: nextRoomSeq(room.name),
    room: room.name,
    from: ws.username,
    body,
    ephemeral: true,
    at: nowIso(),
    clientMsgId: typeof payload.clientMsgId === "string" ? payload.clientMsgId.slice(0, 80) : null
  };

  broadcast(room, event);

  if (event.clientMsgId) {
    send(ws, {
      type: "message_ack",
      clientMsgId: event.clientMsgId,
      serverMessageId: event.id,
      seq: event.seq,
      at: event.at
    });
  }
}

function handleTyping(ws, payload) {
  if (!ws.authenticated) {
    sendError(ws, "NOT_AUTHENTICATED", "Send hello before typing events.");
    return;
  }
  const room = rooms.get(ws.roomName);
  if (!room) {
    return;
  }
  broadcast(
    room,
    {
      type: "typing",
      from: ws.username,
      state: Boolean(payload.state),
      at: nowIso()
    },
    ws
  );
}

async function handleProtocolMessage(ws, payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    sendError(ws, "BAD_PAYLOAD", "Payload must be an object.");
    return;
  }
  const type = typeof payload.type === "string" ? payload.type : "";

  if (type === "hello") {
    await handleHello(ws, payload);
    return;
  }

  if (type === "message") {
    await handleChatMessage(ws, payload);
    return;
  }

  if (type === "typing") {
    handleTyping(ws, payload);
    return;
  }

  if (type === "ack") {
    applyAck(ws, payload.seq);
    return;
  }

  if (type === "resync") {
    sendError(ws, "EPHEMERAL_MODE", "History and replay are disabled in single-time mode.");
    return;
  }

  sendError(ws, "UNKNOWN_TYPE", `Unknown message type: ${type || "empty"}`);
}

async function safeDeleteFile(filePath) {
  if (!filePath) {
    return;
  }
  try {
    await fsp.unlink(filePath);
  } catch (error) {
    if (error && error.code !== "ENOENT") {
      // eslint-disable-next-line no-console
      console.warn("[rtmsg] failed deleting temp file", error.message);
    }
  }
}

function createOneTimeFile(file, roomName, userId) {
  const token = randomBytes(24).toString("base64url");
  const record = {
    token,
    filePath: file.path,
    name: cleanFileName(file.originalname),
    mime: file.mimetype || "application/octet-stream",
    size: file.size,
    roomName,
    userId,
    createdAt: Date.now(),
    expiresAt: Date.now() + ONE_TIME_FILE_TTL_MS,
    used: false
  };
  oneTimeFiles.set(token, record);
  return record;
}

async function cleanupExpiredFiles() {
  const now = Date.now();
  const expired = [];

  for (const [token, record] of oneTimeFiles.entries()) {
    if (record.used || record.expiresAt <= now) {
      oneTimeFiles.delete(token);
      expired.push(record.filePath);
    }
  }

  await Promise.all(expired.map((filePath) => safeDeleteFile(filePath)));
}

app.disable("x-powered-by");
app.use(setSecurityHeaders);
app.use(express.json({ limit: "256kb" }));
app.use(
  express.static(PUBLIC_DIR, {
    etag: false,
    lastModified: false
  })
);

app.post("/api/auth/register", createRateLimiter(12, "auth-register"), async (req, res) => {
  const username = cleanAuthUsername(req.body && req.body.username);
  const password = req.body && req.body.password;

  if (!username) {
    res.status(400).json({
      ok: false,
      error: "INVALID_USERNAME",
      message: `Username must match [a-zA-Z0-9_-] and be ${MIN_USERNAME_LENGTH}-${MAX_USERNAME_LENGTH} characters.`
    });
    return;
  }
  if (!passwordIsValid(password)) {
    res.status(400).json({
      ok: false,
      error: "INVALID_PASSWORD",
      message: `Password must be ${MIN_PASSWORD_LENGTH}-${MAX_PASSWORD_LENGTH} characters.`
    });
    return;
  }

  const user = await registerUser(username, password);
  if (!user) {
    res.status(409).json({
      ok: false,
      error: "USERNAME_TAKEN",
      message: "Username is already registered."
    });
    return;
  }

  const token = await issueAuthToken(user.id);
  res.status(201).json({
    ok: true,
    token: token.token,
    tokenExpiresAt: new Date(token.expiresAt).toISOString(),
    user
  });
});

app.post("/api/auth/login", createRateLimiter(20, "auth-login"), async (req, res) => {
  const username = cleanAuthUsername(req.body && req.body.username);
  const password = req.body && req.body.password;
  if (!username || typeof password !== "string") {
    res.status(400).json({
      ok: false,
      error: "BAD_REQUEST",
      message: "username and password are required."
    });
    return;
  }

  const user = await authenticateUser(username, password);
  if (!user) {
    res.status(401).json({
      ok: false,
      error: "INVALID_CREDENTIALS",
      message: "Username or password is incorrect."
    });
    return;
  }

  const token = await issueAuthToken(user.id);
  res.json({
    ok: true,
    token: token.token,
    tokenExpiresAt: new Date(token.expiresAt).toISOString(),
    user
  });
});

app.get("/api/auth/me", createRateLimiter(120, "auth-me"), requireAuth, (req, res) => {
  res.json({
    ok: true,
    user: req.authUser
  });
});

app.post("/api/auth/logout", createRateLimiter(60, "auth-logout"), requireAuth, async (req, res) => {
  await revokeAuthToken(req.authToken);
  res.json({ ok: true });
});

app.post("/api/files", createRateLimiter(40, "file-upload"), requireAuth, upload.single("file"), async (req, res) => {
  if (!req.file) {
    res.status(400).json({
      ok: false,
      error: "FILE_REQUIRED",
      message: "Attach one file in field 'file'."
    });
    return;
  }

  const roomName = cleanRoom(req.body && req.body.room);
  const record = createOneTimeFile(req.file, roomName, req.authUser.id);
  const event = {
    type: "file",
    id: randomUUID(),
    seq: nextRoomSeq(roomName),
    room: roomName,
    from: req.authUser.username,
    ephemeral: true,
    at: nowIso(),
    file: {
      url: `/api/files/one-time/${encodeURIComponent(record.token)}`,
      name: record.name,
      mime: record.mime,
      size: record.size,
      oneTime: true,
      expiresAt: new Date(record.expiresAt).toISOString()
    }
  };

  const room = getOrCreateRoom(roomName);
  broadcast(room, event);

  res.status(201).json({
    ok: true,
    event
  });
});

app.get("/api/files/one-time/:token", createRateLimiter(80, "file-download"), requireAuth, (req, res) => {
  const token = typeof req.params.token === "string" ? req.params.token : "";
  const record = oneTimeFiles.get(token);
  if (!record) {
    res.status(410).json({
      ok: false,
      error: "LINK_EXPIRED",
      message: "This one-time file link is expired or already used."
    });
    return;
  }
  if (record.expiresAt <= Date.now()) {
    oneTimeFiles.delete(token);
    safeDeleteFile(record.filePath).catch(() => {});
    res.status(410).json({
      ok: false,
      error: "LINK_EXPIRED",
      message: "This one-time file link has expired."
    });
    return;
  }
  if (record.used) {
    oneTimeFiles.delete(token);
    safeDeleteFile(record.filePath).catch(() => {});
    res.status(410).json({
      ok: false,
      error: "LINK_USED",
      message: "This one-time file link was already used."
    });
    return;
  }

  record.used = true;
  oneTimeFiles.delete(token);

  res.setHeader("Content-Type", record.mime);
  res.setHeader("Content-Disposition", `attachment; filename="${contentDispositionFileName(record.name)}"`);
  res.setHeader("Cache-Control", "no-store");

  const stream = fs.createReadStream(record.filePath);
  stream.on("error", () => {
    if (!res.headersSent) {
      res.status(500).json({
        ok: false,
        error: "FILE_READ_ERROR",
        message: "Could not read temporary file."
      });
    }
  });
  res.on("close", () => {
    safeDeleteFile(record.filePath).catch(() => {});
  });
  stream.pipe(res);
});

app.get("/healthz", (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString(), ephemeral: true });
});

app.use((error, _req, res, next) => {
  if (error instanceof multer.MulterError) {
    if (error.code === "LIMIT_FILE_SIZE") {
      res.status(413).json({
        ok: false,
        error: "FILE_TOO_LARGE",
        message: `Max file size is ${Math.floor(MAX_FILE_SIZE_BYTES / (1024 * 1024))}MB.`
      });
      return;
    }
    res.status(400).json({
      ok: false,
      error: "UPLOAD_ERROR",
      message: error.message
    });
    return;
  }

  if (error && error.message === "UNSUPPORTED_FILE_TYPE") {
    res.status(415).json({
      ok: false,
      error: "UNSUPPORTED_FILE_TYPE",
      message: "Allowed types: images, text, PDF, ZIP, JSON, DOCX, XLSX."
    });
    return;
  }

  if (error) {
    // eslint-disable-next-line no-console
    console.error("[rtmsg] server error", error);
    res.status(500).json({
      ok: false,
      error: "INTERNAL_ERROR",
      message: "Unexpected server error."
    });
    return;
  }

  next();
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "index.html"));
});

wss.on("connection", (ws, req) => {
  if (!originIsAllowed(req)) {
    ws.close(1008, "bad_origin");
    return;
  }

  ws.isAlive = true;
  ws.authenticated = false;
  ws.userId = "";
  ws.username = "";
  ws.roomName = "";
  ws.sessionId = "";
  ws.lastSeenSeq = 0;
  ws.authTimeout = setTimeout(() => {
    if (!ws.authenticated) {
      sendError(ws, "AUTH_TIMEOUT", "Authenticate quickly with hello.");
      ws.close(4401, "auth_timeout");
    }
  }, WS_AUTH_TIMEOUT_MS);

  send(ws, {
    type: "server_ready",
    subprotocol: SUBPROTOCOL,
    heartbeatMs: HEARTBEAT_MS,
    sessionTtlMs: SESSION_TTL_MS,
    maxMessageLength: MAX_MESSAGE_LENGTH,
    authRequired: true,
    ephemeral: true,
    historyAvailable: false,
    at: nowIso()
  });

  ws.on("pong", () => {
    ws.isAlive = true;
  });

  ws.on("message", (raw, isBinary) => {
    if (isBinary) {
      sendError(ws, "BINARY_NOT_SUPPORTED", "Use JSON text frames.");
      return;
    }
    let payload;
    try {
      payload = JSON.parse(raw.toString());
    } catch (_error) {
      sendError(ws, "BAD_JSON", "Invalid JSON.");
      return;
    }
    handleProtocolMessage(ws, payload).catch((error) => {
      // eslint-disable-next-line no-console
      console.error("[rtmsg] websocket error", error);
      sendError(ws, "INTERNAL_ERROR", "Internal server error.");
    });
  });

  ws.on("close", () => {
    if (ws.authTimeout) {
      clearTimeout(ws.authTimeout);
    }
    leaveRoom(ws, "disconnect");
  });

  ws.on("error", () => {
    if (ws.authTimeout) {
      clearTimeout(ws.authTimeout);
    }
    leaveRoom(ws, "socket_error");
  });
});

const maintenanceTimer = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }

  const now = Date.now();
  for (const [sessionId, session] of sessions.entries()) {
    if (!session.connected && session.expiresAt && session.expiresAt <= now) {
      sessions.delete(sessionId);
    }
  }
}, HEARTBEAT_MS);
maintenanceTimer.unref();

const cleanupTimer = setInterval(() => {
  cleanupExpiredFiles().catch((error) => {
    // eslint-disable-next-line no-console
    console.warn("[rtmsg] cleanup warning", error.message);
  });

  const now = Date.now();
  for (const [key, bucket] of rateBuckets.entries()) {
    if (bucket.expiresAt <= now) {
      rateBuckets.delete(key);
    }
  }
}, 60_000);
cleanupTimer.unref();

async function start() {
  await ensureStoreReady();
  server.listen(PORT, () => {
    // eslint-disable-next-line no-console
    console.log(`[rtmsg] listening on http://localhost:${PORT} (ephemeral mode)`);
  });
}

start().catch((error) => {
  // eslint-disable-next-line no-console
  console.error("[rtmsg] failed to start", error);
  process.exit(1);
});
