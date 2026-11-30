// Firebase bootstrap: App, App Check (required by AI Logic), Auth, Firestore, Remote Config.
// Config comes from .env.local (never committed). See .env.example.
import { initializeApp } from "firebase/app";
import { initializeAppCheck, ReCaptchaEnterpriseProvider } from "firebase/app-check";
import { getAuth, signInAnonymously, type User } from "firebase/auth";
import { getFirestore } from "firebase/firestore";
import { getRemoteConfig, fetchAndActivate, getValue } from "firebase/remote-config";
import { getAI, GoogleAIBackend } from "firebase/ai";

// Explicit accesses only: `import.meta.env` as a whole object would inline every VITE_ var into the bundle.
const PUBLIC_CONFIG: Record<string, string | undefined> = {
  VITE_FIREBASE_API_KEY: import.meta.env.VITE_FIREBASE_API_KEY,
  VITE_FIREBASE_AUTH_DOMAIN: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  VITE_FIREBASE_PROJECT_ID: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  VITE_FIREBASE_STORAGE_BUCKET: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  VITE_FIREBASE_MESSAGING_SENDER_ID: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  VITE_FIREBASE_APP_ID: import.meta.env.VITE_FIREBASE_APP_ID,
  VITE_RECAPTCHA_ENTERPRISE_SITE_KEY: import.meta.env.VITE_RECAPTCHA_ENTERPRISE_SITE_KEY,
};

function required(name: string): string {
  const v = PUBLIC_CONFIG[name];
  if (!v) throw new Error(`Missing ${name} — copy .env.example to .env.local and fill it in.`);
  return v;
}

export const app = initializeApp({
  apiKey: required("VITE_FIREBASE_API_KEY"),
  authDomain: required("VITE_FIREBASE_AUTH_DOMAIN"),
  projectId: required("VITE_FIREBASE_PROJECT_ID"),
  storageBucket: PUBLIC_CONFIG.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: PUBLIC_CONFIG.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: required("VITE_FIREBASE_APP_ID"),
});

// App Check debug provider for localhost. The token is printed to the console on first run;
// register it in Firebase console → App Check → Manage debug tokens. Never commit it.
// Read the token ONLY inside the DEV branch via a direct import.meta.env access, so Vite strips it
// from production bundles (a debug token in a public bundle would let anyone bypass App Check).
if (import.meta.env.DEV) {
  (self as unknown as { FIREBASE_APPCHECK_DEBUG_TOKEN: string | boolean }).FIREBASE_APPCHECK_DEBUG_TOKEN =
    import.meta.env.VITE_APPCHECK_DEBUG_TOKEN || true;
}
export const appCheck = initializeAppCheck(app, {
  provider: new ReCaptchaEnterpriseProvider(required("VITE_RECAPTCHA_ENTERPRISE_SITE_KEY")),
  isTokenAutoRefreshEnabled: true,
});

export const auth = getAuth(app);
export const db = getFirestore(app);
export const ai = getAI(app, { backend: new GoogleAIBackend() });

// Remote Config: routing thresholds live here so they can be changed without a redeploy.
export const remoteConfig = getRemoteConfig(app);
remoteConfig.settings.minimumFetchIntervalMillis = import.meta.env.DEV ? 0 : 3_600_000;
remoteConfig.defaultConfig = {
  // PROVISIONAL: Firebase docs state a 9216-token on-device limit. This leaves room for the
  // prompt preamble + output. Measure on the target Chrome before trusting it.
  max_on_device_tokens: 6000,
  // Per-deployment kill switch: when false, nothing may leave the device.
  cloud_egress_allowed: true,
  cloud_model: "gemini-3.5-flash-lite",
  max_tool_rounds: 4,
  // Measured: nominal noise peaks at z≈4.2, real faults score 40–65; stable for 6–12 (tests/core.test.ts).
  onset_z_threshold: 8,
  min_on_device_verified_rate: 0.5,
};

export interface RoutingConfig {
  maxOnDeviceTokens: number;
  cloudEgressAllowed: boolean;
  cloudModel: string;
  maxToolRounds: number;
  onsetZThreshold: number;
  minOnDeviceVerifiedRate: number;
}

export const DEFAULT_ROUTING: RoutingConfig = {
  maxOnDeviceTokens: 6000,
  cloudEgressAllowed: true,
  cloudModel: "gemini-3.5-flash-lite",
  maxToolRounds: 4,
  onsetZThreshold: 8,
  minOnDeviceVerifiedRate: 0.5,
};

/** Anonymous sign-in so judges never hit a login wall; findings are scoped to this uid. */
export async function ensureUser(): Promise<User> {
  if (auth.currentUser) return auth.currentUser;
  const cred = await signInAnonymously(auth);
  return cred.user;
}

export async function loadRoutingConfig(): Promise<RoutingConfig> {
  try {
    await fetchAndActivate(remoteConfig);
  } catch (err) {
    // Offline or blocked: defaults still apply, but say so rather than pretend we fetched.
    console.warn("[remote-config] fetch failed, using in-app defaults:", err);
  }
  return {
    maxOnDeviceTokens: getValue(remoteConfig, "max_on_device_tokens").asNumber(),
    cloudEgressAllowed: getValue(remoteConfig, "cloud_egress_allowed").asBoolean(),
    cloudModel: getValue(remoteConfig, "cloud_model").asString(),
    maxToolRounds: getValue(remoteConfig, "max_tool_rounds").asNumber(),
    onsetZThreshold: getValue(remoteConfig, "onset_z_threshold").asNumber(),
    minOnDeviceVerifiedRate: getValue(remoteConfig, "min_on_device_verified_rate").asNumber(),
  };
}
