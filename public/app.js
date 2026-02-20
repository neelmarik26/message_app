const authForm = document.getElementById("auth-form");
const usernameInput = document.getElementById("username");
const passwordInput = document.getElementById("password");
const logoutButton = document.getElementById("logout-button");
const authState = document.getElementById("auth-state");

const connectForm = document.getElementById("connect-form");
const connectButton = document.getElementById("connect-button");
const roomInput = document.getElementById("room");

const messageForm = document.getElementById("message-form");
const messageInput = document.getElementById("message-input");
const sendButton = document.getElementById("send-button");

const fileForm = document.getElementById("file-form");
const fileInput = document.getElementById("file-input");
const fileSendButton = document.getElementById("file-send-button");

const timeline = document.getElementById("timeline");
const typingIndicator = document.getElementById("typing-indicator");
const onlineUsers = document.getElementById("online-users");
const onlineCount = document.getElementById("online-count");
const roomLabel = document.getElementById("room-label");
const connectionState = document.getElementById("connection-state");
const subprotocolValue = document.getElementById("subprotocol-value");
const sessionValue = document.getElementById("session-value");
const privacyShield = document.getElementById("privacy-shield");

const AUTH_KEY = "pulse_auth";
const PROFILE_KEY = "pulse_profile";
const MAX_VISIBLE_MESSAGES = 120;
const MESSAGE_LIFETIME_MS = 45_000;

const state = {
  ws: null,
  authToken: "",
  username: "",
  room: "",
  sessionId: "",
  reconnectAttempts: 0,
  reconnectTimer: null,
  skipNextClose: false,
  shouldReconnect: false,
  typingUsers: new Map(),
  localTyping: false,
  localTypingTimer: null
};

function formatTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return "--:--";
  }
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function formatBytes(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size < 0) {
    return "unknown size";
  }
  if (size < 1024) {
    return `${size} B`;
  }
  if (size < 1024 * 1024) {
    return `${(size / 1024).toFixed(1)} KB`;
  }
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function socketUrl() {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  return `${protocol}//${window.location.host}/ws`;
}

function loadAuth() {
  try {
    const raw = sessionStorage.getItem(AUTH_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    return {
      token: typeof parsed.token === "string" ? parsed.token : "",
      username: typeof parsed.username === "string" ? parsed.username : ""
    };
  } catch (_error) {
    return null;
  }
}

function saveAuth() {
  if (!state.authToken || !state.username) {
    return;
  }
  try {
    sessionStorage.setItem(
      AUTH_KEY,
      JSON.stringify({
        token: state.authToken,
        username: state.username
      })
    );
  } catch (_error) {
    // Ignore storage errors.
  }
}

function clearAuthStorage() {
  try {
    sessionStorage.removeItem(AUTH_KEY);
  } catch (_error) {
    // Ignore storage errors.
  }
}

function loadProfile() {
  try {
    const raw = localStorage.getItem(PROFILE_KEY);
    if (!raw) {
      return null;
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") {
      return null;
    }
    return {
      room: typeof parsed.room === "string" ? parsed.room : ""
    };
  } catch (_error) {
    return null;
  }
}

function saveProfile() {
  if (!state.room) {
    return;
  }
  try {
    localStorage.setItem(PROFILE_KEY, JSON.stringify({ room: state.room }));
  } catch (_error) {
    // Ignore storage errors.
  }
}

function clearReconnectTimer() {
  if (state.reconnectTimer) {
    window.clearTimeout(state.reconnectTimer);
    state.reconnectTimer = null;
  }
}

function setConnectionState(label, tone) {
  connectionState.textContent = label;
  connectionState.className = `status-pill ${tone}`;
}

function setAuthState(label, tone) {
  authState.textContent = label;
  authState.className = `status-pill ${tone}`;
}

function setChatControlsEnabled(enabled) {
  messageInput.disabled = !enabled;
  sendButton.disabled = !enabled;
  fileInput.disabled = !enabled;
  fileSendButton.disabled = !enabled || fileInput.files.length === 0;
}

function applyAuthUi() {
  const authed = Boolean(state.authToken && state.username);
  connectButton.disabled = !authed;
  logoutButton.disabled = !authed;
  usernameInput.disabled = authed;
  passwordInput.disabled = authed;
  if (authed) {
    setAuthState(`Signed in as ${state.username}`, "online");
  } else {
    setAuthState("Signed out", "offline");
  }
}

function isSocketOpen() {
  return Boolean(state.ws && state.ws.readyState === WebSocket.OPEN);
}

function send(payload) {
  if (!isSocketOpen()) {
    return;
  }
  state.ws.send(JSON.stringify(payload));
}

function appendSystemMessage(text) {
  const item = document.createElement("article");
  item.className = "msg system";
  const body = document.createElement("p");
  body.textContent = text;
  item.appendChild(body);
  timeline.appendChild(item);
  timeline.scrollTop = timeline.scrollHeight;
  setTimeout(() => {
    item.remove();
  }, MESSAGE_LIFETIME_MS);
}

function capTimelineCount() {
  while (timeline.children.length > MAX_VISIBLE_MESSAGES) {
    timeline.firstElementChild.remove();
  }
}

function scheduleEphemeralRemoval(element) {
  setTimeout(() => {
    element.remove();
  }, MESSAGE_LIFETIME_MS);
}

function updateOnlineUsers(users) {
  const names = Array.from(new Set((Array.isArray(users) ? users : []).filter((entry) => typeof entry === "string")));
  onlineUsers.replaceChildren();
  names.forEach((name) => {
    const chip = document.createElement("li");
    chip.textContent = name;
    onlineUsers.appendChild(chip);
  });
  onlineCount.textContent = `${names.length} online`;
}

function renderTypingIndicator() {
  const names = Array.from(state.typingUsers.keys());
  if (names.length === 0) {
    typingIndicator.textContent = "";
    return;
  }
  if (names.length === 1) {
    typingIndicator.textContent = `${names[0]} is typing...`;
    return;
  }
  typingIndicator.textContent = `${names.slice(0, 2).join(", ")} and others are typing...`;
}

function setRemoteTyping(name, active) {
  if (!name || name === state.username) {
    return;
  }
  const existing = state.typingUsers.get(name);
  if (existing) {
    window.clearTimeout(existing);
    state.typingUsers.delete(name);
  }
  if (active) {
    const timeoutId = window.setTimeout(() => {
      state.typingUsers.delete(name);
      renderTypingIndicator();
    }, 1800);
    state.typingUsers.set(name, timeoutId);
  }
  renderTypingIndicator();
}

function clearTypingState() {
  for (const timeoutId of state.typingUsers.values()) {
    window.clearTimeout(timeoutId);
  }
  state.typingUsers.clear();
  renderTypingIndicator();
}

function renderMessageEvent(event) {
  const item = document.createElement("article");
  item.className = "msg";
  if (event.from === state.username) {
    item.classList.add("own");
  }

  const head = document.createElement("div");
  head.className = "msg-head";

  const from = document.createElement("strong");
  from.textContent = typeof event.from === "string" ? event.from : "Unknown";

  const time = document.createElement("time");
  time.textContent = formatTime(event.at);
  head.appendChild(from);
  head.appendChild(time);

  const body = document.createElement("p");
  body.textContent = typeof event.body === "string" ? event.body : "";

  item.appendChild(head);
  item.appendChild(body);
  timeline.appendChild(item);
  timeline.scrollTop = timeline.scrollHeight;
  capTimelineCount();
  scheduleEphemeralRemoval(item);
}

async function downloadOneTimeFile(file) {
  if (!state.authToken || !file || typeof file.url !== "string") {
    return;
  }

  try {
    const response = await fetch(file.url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${state.authToken}`
      }
    });
    if (!response.ok) {
      let message = `Download failed (${response.status})`;
      try {
        const payload = await response.json();
        if (payload && payload.message) {
          message = payload.message;
        }
      } catch (_error) {
        // Ignore JSON parse errors.
      }
      throw new Error(message);
    }

    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = objectUrl;
    anchor.download = typeof file.name === "string" ? file.name : "download";
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(objectUrl);
    appendSystemMessage("One-time file downloaded.");
  } catch (error) {
    appendSystemMessage(`File download failed: ${error.message}`);
  }
}

function renderFileEvent(event) {
  const item = document.createElement("article");
  item.className = "msg";
  if (event.from === state.username) {
    item.classList.add("own");
  }

  const head = document.createElement("div");
  head.className = "msg-head";

  const from = document.createElement("strong");
  from.textContent = typeof event.from === "string" ? event.from : "Unknown";
  const time = document.createElement("time");
  time.textContent = formatTime(event.at);
  head.appendChild(from);
  head.appendChild(time);

  const file = event.file && typeof event.file === "object" ? event.file : {};

  const link = document.createElement("button");
  link.type = "button";
  link.className = "file-link";
  link.textContent = `Download once: ${typeof file.name === "string" ? file.name : "file"}`;
  link.addEventListener("click", () => {
    downloadOneTimeFile(file);
    link.disabled = true;
    link.textContent = "Link used";
  });

  const meta = document.createElement("div");
  meta.className = "file-meta";
  const mime = typeof file.mime === "string" ? file.mime : "application/octet-stream";
  meta.textContent = `${formatBytes(file.size)} | ${mime} | one-time`;

  item.appendChild(head);
  item.appendChild(link);
  item.appendChild(meta);
  timeline.appendChild(item);
  timeline.scrollTop = timeline.scrollHeight;
  capTimelineCount();
  scheduleEphemeralRemoval(item);
}

function renderEvent(event) {
  if (!event || typeof event !== "object") {
    return;
  }
  if (event.type === "file") {
    renderFileEvent(event);
    return;
  }
  if (event.type === "message") {
    renderMessageEvent(event);
  }
}

function showPrivacyShield(show) {
  if (show) {
    privacyShield.classList.remove("hidden");
  } else {
    privacyShield.classList.add("hidden");
  }
}

function authExpired(message) {
  appendSystemMessage(message || "Authentication expired. Please sign in again.");
  forceLogout(true);
}

function handlePayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return;
  }

  switch (payload.type) {
    case "server_ready":
      subprotocolValue.textContent = payload.subprotocol || "-";
      break;
    case "welcome":
      state.sessionId = typeof payload.sessionId === "string" ? payload.sessionId : state.sessionId;
      state.username = typeof payload.username === "string" ? payload.username : state.username;
      state.reconnectAttempts = 0;
      saveAuth();
      roomLabel.textContent = `#${payload.room || state.room || "general"}`;
      sessionValue.textContent = state.sessionId || "-";
      setConnectionState(payload.resumed ? "Connected (resumed)" : "Connected", "online");
      setChatControlsEnabled(true);
      applyAuthUi();
      appendSystemMessage("Connected in ephemeral mode. Messages auto-disappear.");
      break;
    case "presence_snapshot":
      updateOnlineUsers(payload.users);
      break;
    case "presence":
      updateOnlineUsers(payload.users);
      if (payload.user && payload.user !== state.username) {
        const action = payload.action === "leave" ? "left" : "joined";
        appendSystemMessage(`${payload.user} ${action} #${state.room}.`);
      }
      break;
    case "typing":
      setRemoteTyping(payload.from, Boolean(payload.state));
      break;
    case "message":
    case "file":
      renderEvent(payload);
      break;
    case "error":
      if (payload.code === "AUTH_REQUIRED" || payload.code === "AUTH_INVALID" || payload.code === "AUTH_TIMEOUT") {
        authExpired(payload.message);
        return;
      }
      appendSystemMessage(`Protocol error: ${payload.message || payload.code || "unknown"}`);
      break;
    default:
      break;
  }
}

function scheduleReconnect(code) {
  if (!state.shouldReconnect || !state.authToken || !state.room) {
    return;
  }
  clearReconnectTimer();

  const delay = Math.min(10_000, 1_000 * 2 ** state.reconnectAttempts);
  state.reconnectAttempts += 1;

  setConnectionState(`Reconnecting in ${Math.ceil(delay / 1000)}s`, "connecting");
  appendSystemMessage(`Connection closed (${code}). Reconnecting...`);

  state.reconnectTimer = window.setTimeout(() => {
    connect(state.room);
  }, delay);
}

function connect(room) {
  if (!state.authToken || !state.username) {
    appendSystemMessage("Login required before connecting.");
    return;
  }

  clearReconnectTimer();
  clearTypingState();
  state.shouldReconnect = true;

  const normalizedRoom = room.trim().toLowerCase();
  if (normalizedRoom !== state.room) {
    state.sessionId = "";
  }
  state.room = normalizedRoom;
  saveProfile();

  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    state.skipNextClose = true;
    state.ws.close(1000, "reconnect");
  }

  setConnectionState("Connecting", "connecting");
  setChatControlsEnabled(false);
  roomLabel.textContent = `#${state.room || "general"}`;
  sessionValue.textContent = state.sessionId || "-";

  const ws = new WebSocket(socketUrl(), "rtmsg.v1.json");
  state.ws = ws;

  ws.addEventListener("open", () => {
    const hello = {
      type: "hello",
      token: state.authToken,
      room: state.room
    };
    if (state.sessionId) {
      hello.sessionId = state.sessionId;
    }
    send(hello);
  });

  ws.addEventListener("message", (event) => {
    let payload;
    try {
      payload = JSON.parse(event.data);
    } catch (_error) {
      appendSystemMessage("Ignored malformed server payload.");
      return;
    }
    handlePayload(payload);
  });

  ws.addEventListener("close", (event) => {
    state.ws = null;
    setChatControlsEnabled(false);
    setConnectionState("Offline", "offline");
    clearTypingState();

    if (state.skipNextClose) {
      state.skipNextClose = false;
      return;
    }
    scheduleReconnect(event.code);
  });

  ws.addEventListener("error", () => {
    appendSystemMessage("Network error from WebSocket transport.");
  });
}

function createClientMessageId() {
  if (window.crypto && typeof window.crypto.randomUUID === "function") {
    return window.crypto.randomUUID();
  }
  return `msg-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

async function apiJson(url, options = {}, includeAuth = false) {
  const headers = new Headers(options.headers || {});
  if (includeAuth && state.authToken) {
    headers.set("Authorization", `Bearer ${state.authToken}`);
  }
  const response = await fetch(url, {
    ...options,
    headers
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(payload.message || payload.error || `Request failed (${response.status})`);
    error.code = payload.error || `HTTP_${response.status}`;
    throw error;
  }
  return payload;
}

async function authenticate(action) {
  const username = usernameInput.value.trim();
  const password = passwordInput.value;
  if (!username || !password) {
    return;
  }

  const endpoint = action === "register" ? "/api/auth/register" : "/api/auth/login";
  const payload = await apiJson(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ username, password })
  });

  state.authToken = payload.token;
  state.username = payload.user && payload.user.username ? payload.user.username : username;
  saveAuth();
  passwordInput.value = "";
  usernameInput.value = state.username;
  applyAuthUi();
  appendSystemMessage(`${action === "register" ? "Registered" : "Logged in"} as ${state.username}.`);
}

async function restoreAuth() {
  const saved = loadAuth();
  if (!saved || !saved.token || !saved.username) {
    applyAuthUi();
    return;
  }
  state.authToken = saved.token;
  state.username = saved.username;
  usernameInput.value = saved.username;
  applyAuthUi();

  try {
    const payload = await apiJson("/api/auth/me", { method: "GET" }, true);
    if (payload.user && payload.user.username) {
      state.username = payload.user.username;
      usernameInput.value = state.username;
      saveAuth();
    }
    applyAuthUi();
  } catch (_error) {
    forceLogout(false);
    appendSystemMessage("Saved session expired. Please sign in again.");
  }
}

async function shareFile() {
  const file = fileInput.files[0];
  if (!file || !state.authToken || !state.room) {
    return;
  }

  const body = new FormData();
  body.append("file", file);
  body.append("room", state.room);

  fileSendButton.disabled = true;
  try {
    await apiJson(
      "/api/files",
      {
        method: "POST",
        body
      },
      true
    );
    fileInput.value = "";
    appendSystemMessage("One-time file sent.");
  } catch (error) {
    appendSystemMessage(`File upload failed: ${error.message}`);
  } finally {
    fileSendButton.disabled = !isSocketOpen() || fileInput.files.length === 0;
  }
}

function forceLogout(showMessage) {
  clearReconnectTimer();
  state.shouldReconnect = false;
  state.authToken = "";
  state.username = "";
  state.sessionId = "";
  state.reconnectAttempts = 0;
  clearAuthStorage();

  if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
    state.skipNextClose = true;
    state.ws.close(1000, "logout");
  }

  setChatControlsEnabled(false);
  setConnectionState("Offline", "offline");
  sessionValue.textContent = "-";
  updateOnlineUsers([]);
  applyAuthUi();
  usernameInput.disabled = false;
  passwordInput.disabled = false;
  passwordInput.value = "";

  if (showMessage) {
    appendSystemMessage("Signed out.");
  }
}

authForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const action = event.submitter && event.submitter.dataset.authAction === "register" ? "register" : "login";
  try {
    await authenticate(action);
  } catch (error) {
    appendSystemMessage(`Auth failed: ${error.message}`);
  }
});

logoutButton.addEventListener("click", async () => {
  try {
    if (state.authToken) {
      await apiJson("/api/auth/logout", { method: "POST" }, true);
    }
  } catch (_error) {
    // Ignore logout call failures.
  }
  forceLogout(true);
});

connectForm.addEventListener("submit", (event) => {
  event.preventDefault();

  if (!state.authToken || !state.username) {
    appendSystemMessage("Please login first.");
    return;
  }

  const room = roomInput.value.trim();
  if (!room) {
    return;
  }

  timeline.replaceChildren();
  state.reconnectAttempts = 0;
  appendSystemMessage(`Connecting to #${room.toLowerCase()} as ${state.username}...`);
  connect(room);
});

messageForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const body = messageInput.value.trim();
  if (!body || !isSocketOpen()) {
    return;
  }

  send({
    type: "message",
    body,
    clientMsgId: createClientMessageId()
  });

  messageInput.value = "";
  if (state.localTyping) {
    send({ type: "typing", state: false });
    state.localTyping = false;
  }
  if (state.localTypingTimer) {
    window.clearTimeout(state.localTypingTimer);
    state.localTypingTimer = null;
  }
});

messageInput.addEventListener("input", () => {
  if (!isSocketOpen()) {
    return;
  }
  if (!state.localTyping) {
    send({ type: "typing", state: true });
    state.localTyping = true;
  }
  if (state.localTypingTimer) {
    window.clearTimeout(state.localTypingTimer);
  }
  state.localTypingTimer = window.setTimeout(() => {
    if (state.localTyping && isSocketOpen()) {
      send({ type: "typing", state: false });
    }
    state.localTyping = false;
    state.localTypingTimer = null;
  }, 900);
});

fileForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  await shareFile();
});

fileInput.addEventListener("change", () => {
  fileSendButton.disabled = !isSocketOpen() || fileInput.files.length === 0;
});

document.addEventListener("visibilitychange", () => {
  showPrivacyShield(document.hidden);
});

window.addEventListener("blur", () => {
  showPrivacyShield(true);
});

window.addEventListener("focus", () => {
  if (!document.hidden) {
    showPrivacyShield(false);
  }
});

document.addEventListener("keydown", (event) => {
  if (event.key === "PrintScreen") {
    showPrivacyShield(true);
    setTimeout(() => {
      showPrivacyShield(document.hidden);
    }, 1400);
    appendSystemMessage("Screenshot shortcut detected. Privacy shield triggered.");
  }
});

for (const protectedEvent of ["contextmenu", "copy", "cut", "dragstart"]) {
  timeline.addEventListener(protectedEvent, (event) => {
    event.preventDefault();
  });
}

window.addEventListener("beforeunload", () => {
  if (isSocketOpen()) {
    state.ws.close(1000, "page_unload");
  }
});

const savedProfile = loadProfile();
roomInput.value = savedProfile && savedProfile.room ? savedProfile.room : "general";
setConnectionState("Offline", "offline");
setChatControlsEnabled(false);
applyAuthUi();
showPrivacyShield(false);
restoreAuth();
