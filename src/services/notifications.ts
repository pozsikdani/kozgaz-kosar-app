import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import Constants from 'expo-constants';
import { Platform } from 'react-native';
import { doc, updateDoc, getDoc, arrayUnion, arrayRemove } from 'firebase/firestore';
import { db } from '../../firebaseConfig';

// Configure how notifications are displayed when app is in foreground
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
    shouldShowBanner: true,
    shouldShowList: true,
  }),
});

// ─── Types ─────────────────────────────────────────────
export type PushStatus =
  | 'active' // token registered and saved in Firestore
  | 'not-device' // running on simulator/emulator — push not available
  | 'denied' // user denied notification permission
  | 'error'; // failed to get or save token

export interface PushResult {
  status: PushStatus;
  token: string | null;
  error?: string;
}

// ─── Helpers ───────────────────────────────────────────
const PROJECT_ID =
  Constants.expoConfig?.extra?.eas?.projectId ??
  (Constants as any).easConfig?.projectId;

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Android requires a notification channel to exist before tokens/notifications work
async function ensureAndroidChannel() {
  if (Platform.OS !== 'android') return;
  await Notifications.setNotificationChannelAsync('default', {
    name: 'Default',
    importance: Notifications.AndroidImportance.MAX,
    vibrationPattern: [0, 250, 250, 250],
    lightColor: '#C41E3A',
    sound: 'default',
  });
}

// Get this device's current Expo push token (3 retries). Does NOT save anything.
async function fetchExpoToken(): Promise<{ token: string | null; error?: string }> {
  let lastError = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const tokenData = await Notifications.getExpoPushTokenAsync({
        projectId: PROJECT_ID,
      });
      if (tokenData?.data) return { token: tokenData.data };
      lastError = 'Empty token response';
    } catch (e: any) {
      lastError = e?.message || String(e);
    }
    if (attempt < 3) await delay(attempt * 1500);
  }
  return { token: null, error: lastError };
}

// ─── Register for push notifications ───────────────────
// Robust: retries token fetch + Firestore save, reports a clear status.
// Safe to call repeatedly (e.g. on every app foreground).
export async function registerForPushNotifications(
  userId: string,
  opts: { promptIfNeeded?: boolean } = {}
): Promise<PushResult> {
  const { promptIfNeeded = true } = opts;

  if (!Device.isDevice) {
    console.log('[push] Not a physical device — skipping registration');
    return { status: 'not-device', token: null };
  }

  // Android channel must exist before requesting a token
  try {
    await ensureAndroidChannel();
  } catch (e) {
    console.warn('[push] Failed to create Android channel:', e);
  }

  // Check / request permission
  let { status } = await Notifications.getPermissionsAsync();
  if (status !== 'granted' && promptIfNeeded) {
    const res = await Notifications.requestPermissionsAsync();
    status = res.status;
  }
  if (status !== 'granted') {
    console.log('[push] Permission not granted:', status);
    return { status: 'denied', token: null };
  }

  // Fetch the Expo push token (with retry)
  const { token, error: tokenError } = await fetchExpoToken();
  if (!token) {
    console.error('[push] Failed to get token:', tokenError);
    return { status: 'error', token: null, error: tokenError };
  }

  // Save the token to Firestore (with retry)
  let saveError = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await updateDoc(doc(db, 'users', userId), {
        pushTokens: arrayUnion(token),
        lastPushRegisterAt: new Date().toISOString(),
        lastPushPlatform: Platform.OS,
      });
      console.log('[push] Token registered successfully');
      return { status: 'active', token };
    } catch (e: any) {
      saveError = e?.message || String(e);
      console.warn(`[push] Save attempt ${attempt} failed:`, saveError);
      if (attempt < 3) await delay(attempt * 1500);
    }
  }

  console.error('[push] Failed to save token to Firestore:', saveError);
  return { status: 'error', token, error: saveError };
}

// ─── Check push status ─────────────────────────────────
// Reports whether THIS device's token is currently registered in Firestore.
// Used by the Profile screen diagnostic. Does not prompt for permission.
export async function checkPushStatus(userId: string): Promise<PushResult> {
  if (!Device.isDevice) {
    return { status: 'not-device', token: null };
  }

  const { status } = await Notifications.getPermissionsAsync();
  if (status !== 'granted') {
    return { status: 'denied', token: null };
  }

  const { token, error: tokenError } = await fetchExpoToken();
  if (!token) {
    return { status: 'error', token: null, error: tokenError };
  }

  try {
    const userSnap = await getDoc(doc(db, 'users', userId));
    const tokens: string[] = userSnap.data()?.pushTokens || [];
    if (tokens.includes(token)) {
      return { status: 'active', token };
    }
    return { status: 'error', token, error: 'Token not registered' };
  } catch (e: any) {
    return { status: 'error', token, error: e?.message || String(e) };
  }
}

// ─── Remove a push token ───────────────────────────────
export async function removePushToken(userId: string, token: string) {
  try {
    await updateDoc(doc(db, 'users', userId), {
      pushTokens: arrayRemove(token),
    });
  } catch (e) {
    console.error('[push] Failed to remove push token:', e);
  }
}
