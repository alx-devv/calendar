const { app, BrowserWindow, dialog, ipcMain, shell, safeStorage } = require("electron");
const { autoUpdater } = require("electron-updater");
const path = require("path");
const fs = require("fs");
const http = require("http");
const crypto = require("crypto");

/* ---------- Guardado cifrado de las credenciales de Google ---------- */
const authFile = () => path.join(app.getPath("userData"), "google-auth.bin");

function loadAuth() {
  try {
    const b = fs.readFileSync(authFile());
    const t = safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(b) : b.toString();
    return JSON.parse(t);
  } catch (e) {
    return {};
  }
}

function saveAuth(o) {
  const s = JSON.stringify(o);
  fs.writeFileSync(authFile(), safeStorage.isEncryptionAvailable() ? safeStorage.encryptString(s) : Buffer.from(s));
}

async function wrap(f) {
  try {
    return { ok: true, data: await f() };
  } catch (e) {
    return { ok: false, error: { code: (e && e.code) || "upstream_error", message: (e && e.message) || "" } };
  }
}

/* ---------- OAuth con Google (cliente de escritorio, PKCE) ---------- */
const SCOPES = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.calendarlist.readonly https://www.googleapis.com/auth/calendar.app.created";
let access = null;
let accessExp = 0;

async function tokenRequest(params) {
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw { code: j.error === "invalid_grant" ? "needs_reauth" : "upstream_error", message: j.error_description || j.error || String(r.status) };
  }
  return j;
}

async function getAccess() {
  const a = loadAuth();
  if (!a.refresh) throw { code: "needs_reauth" };
  if (access && Date.now() < accessExp - 60000) return access;
  const j = await tokenRequest({
    client_id: a.clientId,
    client_secret: a.clientSecret,
    refresh_token: a.refresh,
    grant_type: "refresh_token"
  });
  access = j.access_token;
  accessExp = Date.now() + j.expires_in * 1000;
  return access;
}

ipcMain.handle("g:status", () => {
  const a = loadAuth();
  return { configured: !!(a.clientId && a.clientSecret), signedIn: !!a.refresh && a.scopeV === 2, clientId: a.clientId || "" };
});

ipcMain.handle("g:config", (e, c) => {
  const a = loadAuth();
  c = c || {};
  if (c.clientId && c.clientId.trim() && c.clientId.trim() !== a.clientId) {
    a.clientId = c.clientId.trim();
    delete a.refresh;
    access = null;
  }
  if (c.clientSecret && c.clientSecret.trim()) a.clientSecret = c.clientSecret.trim();
  saveAuth(a);
  return true;
});

ipcMain.handle("g:signout", () => {
  const a = loadAuth();
  delete a.refresh;
  access = null;
  saveAuth(a);
  return true;
});

ipcMain.handle("g:signin", () =>
  wrap(async () => {
    const a = loadAuth();
    if (!a.clientId || !a.clientSecret) throw { code: "not_configured" };
    const verifier = crypto.randomBytes(32).toString("base64url");
    const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
    const state = crypto.randomBytes(16).toString("hex");
    let redirect = "";

    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        srv.close();
        reject({ code: "timeout" });
      }, 180000);
      const srv = http.createServer((req, res) => {
        const u = new URL(req.url, "http://127.0.0.1");
        if (u.pathname !== "/cb") {
          res.writeHead(404);
          res.end();
          return;
        }
        const ok = u.searchParams.get("state") === state && u.searchParams.get("code");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          '<html><head><meta charset="utf-8"></head><body style="font-family:sans-serif;padding:40px">' +
            (ok ? "Listo, ya podés volver al calendario." : "No se pudo conectar. Cerrá esta pestaña e intentá de nuevo.") +
            "</body></html>"
        );
        clearTimeout(timer);
        srv.close();
        if (ok) resolve(u.searchParams.get("code"));
        else reject({ code: "denied" });
      });
      srv.listen(0, "127.0.0.1", () => {
        redirect = "http://127.0.0.1:" + srv.address().port + "/cb";
        const q = new URLSearchParams({
          client_id: a.clientId,
          redirect_uri: redirect,
          response_type: "code",
          scope: SCOPES,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state: state,
          access_type: "offline",
          prompt: "consent"
        });
        shell.openExternal("https://accounts.google.com/o/oauth2/v2/auth?" + q.toString());
      });
    });

    const j = await tokenRequest({
      client_id: a.clientId,
      client_secret: a.clientSecret,
      code: code,
      code_verifier: verifier,
      redirect_uri: redirect,
      grant_type: "authorization_code"
    });
    if (!j.refresh_token) throw { code: "upstream_error", message: "Google no devolvió el permiso permanente. Probá de nuevo." };
    a.refresh = j.refresh_token;
    a.scopeV = 2;
    saveAuth(a);
    access = j.access_token;
    accessExp = Date.now() + j.expires_in * 1000;
    return true;
  })
);

ipcMain.handle("g:api", (e, o) =>
  wrap(async () => {
    const t = await getAccess();
    const url = new URL("https://www.googleapis.com/calendar/v3" + o.path);
    Object.entries(o.query || {}).forEach(([k, v]) => {
      if (v != null) url.searchParams.set(k, v);
    });
    const r = await fetch(url, {
      method: o.method || "GET",
      headers: Object.assign({ Authorization: "Bearer " + t }, o.body ? { "Content-Type": "application/json" } : {}),
      body: o.body ? JSON.stringify(o.body) : undefined
    });
    if (r.status === 204) return {};
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      throw {
        code: r.status === 401 ? "needs_reauth" : r.status === 403 ? "forbidden" : "upstream_error",
        message: (j.error && j.error.message) || String(r.status)
      };
    }
    return j;
  })
);

ipcMain.handle("u:version", () => app.getVersion());

ipcMain.handle("u:check", () =>
  wrap(async () => {
    if (!app.isPackaged) return { state: "dev", current: app.getVersion() };
    const r = await autoUpdater.checkForUpdates();
    const v = r && r.updateInfo && r.updateInfo.version;
    return { state: v && v !== app.getVersion() ? "available" : "none", version: v, current: app.getVersion() };
  })
);

/* ---------- Ventana y actualizaciones ---------- */
function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 760,
    minHeight: 560,
    backgroundColor: "#ffffff",
    autoHideMenuBar: true,
    title: "Calendario",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "preload.js")
    }
  });
  win.loadFile(path.join(__dirname, "index.html"));
  return win;
}

function setupUpdates(win) {
  if (!app.isPackaged) return;
  autoUpdater.autoDownload = true;
  autoUpdater.on("update-downloaded", (info) => {
    dialog
      .showMessageBox(win, {
        type: "info",
        buttons: ["Reiniciar ahora", "Más tarde"],
        defaultId: 0,
        cancelId: 1,
        title: "Actualización lista",
        message: "Hay una versión nueva del calendario (" + info.version + ").",
        detail: "Reiniciá la app para usarla."
      })
      .then((r) => {
        if (r.response === 0) autoUpdater.quitAndInstall();
      });
  });
  autoUpdater.on("error", () => {});
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  check();
  setInterval(check, 4 * 60 * 60 * 1000);
}

app.whenReady().then(() => {
  const win = createWindow();
  setupUpdates(win);
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
