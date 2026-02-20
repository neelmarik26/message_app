const fs = require("fs/promises");
const path = require("path");
const { randomUUID, randomBytes, scryptSync, timingSafeEqual } = require("crypto");

const DATA_DIR = path.join(__dirname, "data");
const STORE_FILE = path.join(DATA_DIR, "store.json");
const UPLOADS_DIR = path.join(__dirname, "uploads");
const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

let store = null;
let initPromise = null;
let writeQueue = Promise.resolve();

function baseStore() {
  return {
    schemaVersion: 2,
    users: [],
    authTokens: []
  };
}

function normalizeStore(raw) {
  const normalized = baseStore();
  if (!raw || typeof raw !== "object") {
    return normalized;
  }

  if (Array.isArray(raw.users)) {
    normalized.users = raw.users.filter(
      (user) =>
        user &&
        typeof user.id === "string" &&
        typeof user.username === "string" &&
        typeof user.usernameKey === "string" &&
        typeof user.passwordHash === "string" &&
        Number.isFinite(user.createdAt)
    );
  }

  if (Array.isArray(raw.authTokens)) {
    normalized.authTokens = raw.authTokens.filter(
      (token) =>
        token &&
        typeof token.token === "string" &&
        typeof token.userId === "string" &&
        Number.isFinite(token.createdAt) &&
        Number.isFinite(token.expiresAt)
    );
  }

  return normalized;
}

function pruneExpiredTokens(draft, now = Date.now()) {
  draft.authTokens = draft.authTokens.filter((token) => token.expiresAt > now);
}

async function persistStore() {
  const payload = JSON.stringify(store, null, 2);
  const tempFile = `${STORE_FILE}.tmp`;
  await fs.writeFile(tempFile, payload, "utf8");
  await fs.rename(tempFile, STORE_FILE);
}

async function ensureStoreReady() {
  if (initPromise) {
    await initPromise;
    return;
  }

  initPromise = (async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.mkdir(UPLOADS_DIR, { recursive: true });

    try {
      const raw = await fs.readFile(STORE_FILE, "utf8");
      store = normalizeStore(JSON.parse(raw));
    } catch (_error) {
      store = baseStore();
    }

    pruneExpiredTokens(store);
    await persistStore();
  })();

  await initPromise;
}

async function withWrite(mutator) {
  await ensureStoreReady();
  const run = writeQueue.then(async () => {
    const result = mutator(store);
    pruneExpiredTokens(store);
    await persistStore();
    return result;
  });

  writeQueue = run.then(
    () => undefined,
    () => undefined
  );

  return run;
}

async function withRead(reader) {
  await ensureStoreReady();
  await writeQueue;
  pruneExpiredTokens(store);
  return reader(store);
}

function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password, encoded) {
  if (typeof encoded !== "string") {
    return false;
  }
  const [salt, hashHex] = encoded.split(":");
  if (!salt || !hashHex) {
    return false;
  }
  const derived = scryptSync(password, salt, 64);
  const stored = Buffer.from(hashHex, "hex");
  if (stored.length !== derived.length) {
    return false;
  }
  return timingSafeEqual(stored, derived);
}

function safeUser(user) {
  return {
    id: user.id,
    username: user.username,
    createdAt: user.createdAt
  };
}

async function registerUser(username, password) {
  const usernameKey = username.trim().toLowerCase();
  return withWrite((draft) => {
    const exists = draft.users.some((user) => user.usernameKey === usernameKey);
    if (exists) {
      return null;
    }
    const createdAt = Date.now();
    const user = {
      id: randomUUID(),
      username: username.trim(),
      usernameKey,
      passwordHash: hashPassword(password),
      createdAt
    };
    draft.users.push(user);
    return safeUser(user);
  });
}

async function authenticateUser(username, password) {
  const usernameKey = username.trim().toLowerCase();
  return withRead((draft) => {
    const user = draft.users.find((entry) => entry.usernameKey === usernameKey);
    if (!user) {
      return null;
    }
    if (!verifyPassword(password, user.passwordHash)) {
      return null;
    }
    return safeUser(user);
  });
}

async function issueAuthToken(userId) {
  const now = Date.now();
  const token = randomBytes(48).toString("base64url");
  const expiresAt = now + TOKEN_TTL_MS;
  await withWrite((draft) => {
    draft.authTokens.push({
      token,
      userId,
      createdAt: now,
      expiresAt
    });
  });
  return {
    token,
    expiresAt
  };
}

async function getUserByToken(token) {
  if (typeof token !== "string" || !token) {
    return null;
  }
  return withRead((draft) => {
    const authToken = draft.authTokens.find((entry) => entry.token === token);
    if (!authToken || authToken.expiresAt <= Date.now()) {
      return null;
    }
    const user = draft.users.find((entry) => entry.id === authToken.userId);
    if (!user) {
      return null;
    }
    return safeUser(user);
  });
}

async function revokeAuthToken(token) {
  if (typeof token !== "string" || !token) {
    return;
  }
  await withWrite((draft) => {
    draft.authTokens = draft.authTokens.filter((entry) => entry.token !== token);
  });
}

module.exports = {
  UPLOADS_DIR,
  TOKEN_TTL_MS,
  ensureStoreReady,
  registerUser,
  authenticateUser,
  issueAuthToken,
  getUserByToken,
  revokeAuthToken
};
