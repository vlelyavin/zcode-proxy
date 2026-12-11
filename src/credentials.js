// Чтение локальных кредов ZCode: JWT старт-плана и device-mid.
// Поддерживаются оба формата клиента:
//   enc:v1:<iv>.<tag>.<data>              — AES-256-GCM, ключ sha256(секрета)
//   enc:v2:env:<keyid>:<iv>.<tag>.<data>  — клиент 4.x, ключ = sha256(managed-секрета)
//   enc:v2:os:<keyid>:<iv>.<tag>.<data>   — клиент 4.x, ключ в OS keyring (снаружи не читаем)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const PREFIX = "enc:v1:";
const V2_ENV_PREFIX = "enc:v2:env:";
const V2_OS_PREFIX = "enc:v2:os:";
const JWT_KEY = "zcodejwttoken";
// клиент 4.x кладёт токен ещё и в oauth-снапшот; берём его, если основного ключа нет
const JWT_KEYS = [JWT_KEY, "oauth:zai:access_token"];
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

export function expandHome(p) {
  if (!p) return p;
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return os.homedir() + p.slice(1);
  return p;
}

// Секрет-фолбэк v1: детерминированный, повторяет рантайм клиента.
export function credentialSecret(env = process.env) {
  const explicit = (env.ZCODE_CREDENTIAL_SECRET || "").trim();
  if (explicit) return explicit;
  let user = "unknown";
  try {
    user = os.userInfo().username;
  } catch {}
  return `zcode-credential-fallback:${os.platform()}:${os.homedir()}:${user}`;
}

// Managed-секрет v2: env-переменная, файл из env или credential-secret рядом с кредами.
// Содержимое файла хешируется как есть, без trim — так же делает рантайм.
export function managedSecret({ credentialsPath, env = process.env } = {}) {
  const explicit = (env.ZCODE_CREDENTIAL_SECRET || "").trim();
  if (explicit) return explicit;
  const files = [];
  const fromEnv = (env.ZCODE_CREDENTIAL_SECRET_FILE || "").trim();
  if (fromEnv) files.push(expandHome(fromEnv));
  if (credentialsPath) files.push(path.join(path.dirname(expandHome(credentialsPath)), "credential-secret"));
  for (const file of files) {
    try {
      const value = fs.readFileSync(file, "utf8");
      if (value.length >= 32 && value.length <= 4096) return value;
    } catch {}
  }
  return "";
}

function deriveKey(secret) {
  return crypto.createHash("sha256").update(secret).digest();
}

function openGcm(payload, key) {
  const [iv, tag, data] = payload.split(".");
  if (!iv || !tag || !data) throw new Error("credential decrypt failed: bad ciphertext");
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(data, "base64url")), d.final()]).toString("utf-8");
  } catch {
    throw new Error("credential decrypt failed: key mismatch or corrupted ciphertext");
  }
}

export function decryptValue(value, key) {
  if (typeof value !== "string") throw new Error("credential decrypt failed: not a string");
  if (value.startsWith(PREFIX)) return openGcm(value.slice(PREFIX.length), key);
  for (const prefix of [V2_ENV_PREFIX, V2_OS_PREFIX]) {
    if (!value.startsWith(prefix)) continue;
    const rest = value.slice(prefix.length);
    const sep = rest.indexOf(":");
    const payload = sep >= 0 ? rest.slice(sep + 1) : "";
    if (!payload) throw new Error("credential decrypt failed: bad ciphertext");
    return openGcm(payload, key);
  }
  if (value.startsWith("enc:")) throw new Error("credential decrypt failed: unsupported format");
  return value;
}

export function readCredentialRecord(file) {
  return JSON.parse(fs.readFileSync(expandHome(file), "utf8"));
}

export function readJwt({ credentialsPath, secret } = {}) {
  const record = readCredentialRecord(credentialsPath);
  const keyName = JWT_KEYS.find((k) => typeof record[k] === "string" && record[k]);
  const raw = keyName ? record[keyName] : "";
  if (!raw) throw new Error(`no ${JWT_KEY} in ${credentialsPath} — run the login first`);

  let jwt = "";
  if (raw.startsWith(V2_ENV_PREFIX) || raw.startsWith(V2_OS_PREFIX)) {
    const managed = secret || managedSecret({ credentialsPath });
    if (!managed) {
      throw new Error(
        "credentials are sealed with the OS keyring (enc:v2:os); set ZCODE_CREDENTIAL_SECRET or re-login with a managed secret",
      );
    }
    jwt = decryptValue(raw, deriveKey(managed)).trim();
  } else {
    let lastErr;
    for (const candidate of [secret, managedSecret({ credentialsPath }), credentialSecret()]) {
      if (!candidate) continue;
      try {
        jwt = decryptValue(raw, deriveKey(candidate)).trim();
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!jwt) throw lastErr || new Error("credential decrypt failed");
  }
  if (jwt.split(".").length !== 3) throw new Error("decrypted token is not a JWT");
  return jwt;
}

export function readDeviceMid({ telemetryPath } = {}) {
  const candidates = telemetryPath
    ? [telemetryPath]
    : ["~/.zcode/v2/telemetry-state.json", "~/.zcode/v2/setting.json"];
  for (const c of candidates) {
    if (!c) continue;
    try {
      const m = fs.readFileSync(expandHome(c), "utf8").match(UUID_RE);
      if (m) return m[0];
    } catch {}
  }
  return null;
}
