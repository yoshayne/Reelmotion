import { useAuth, useUser } from "@clerk/clerk-expo";
import * as Linking from "expo-linking";
import * as WebBrowser from "expo-web-browser";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, AppState, Platform, StyleSheet, View } from "react-native";
import { WebView } from "react-native-webview";

WebBrowser.maybeCompleteAuthSession();

const APP_URL = "https://reelmotionapp.com";

// Only our own HTTPS pages may be opened externally via the OPEN_URL bridge.
const EXTERNAL_URL_HOSTS = ["reelmotionapp.com", "www.reelmotionapp.com"];

// Regex instead of URL(): React Native's URL polyfill doesn't implement hostname.
function isAllowedExternalUrl(raw: string): boolean {
  const match = /^https:\/\/([^/?#:@]+)(?:[/?#]|$)/i.exec(raw);
  return !!match && EXTERNAL_URL_HOSTS.includes(match[1].toLowerCase());
}

// Clerk session tokens expire after ~60s; refresh the copy inside the WebView before that.
const TOKEN_REFRESH_MS = 45_000;

const CHROME_UA =
  Platform.OS === "android"
    ? "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36"
    : "Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/124.0.0.0 Mobile/15E148 Safari/604.1";

// Injected before the page loads — tells the website it's running in the native app
// so Landing.tsx skips Clerk's web OAuth and messages us instead
const INJECTED_JS = `
  window.__NATIVE_APP__ = true;
  true;
`;


export default function App() {
  const { getToken, isSignedIn, isLoaded } = useAuth();
  const { user } = useUser();
  const webViewRef = useRef<WebView>(null);
  const injectedRef = useRef(false);
  const ssoRunning = useRef(false);
  const pendingTokenRef = useRef<{ token: string; userInfo: Record<string, string> } | null>(null);

  const addLog = (msg: string) => {
    if (__DEV__) console.log(`[RM] ${msg}`);
  };

  useEffect(() => {
    if (!isSignedIn) return;
    const refreshToken = async () => {
      try {
        const token = await getToken();
        if (!token || !webViewRef.current) return;
        webViewRef.current.injectJavaScript(`
          window.__NATIVE_CLERK_TOKEN__ = ${JSON.stringify(token)};
          true;
        `);
      } catch (e: any) {
        addLog(`token refresh failed: ${e?.message ?? e}`);
      }
    };
    const interval = setInterval(refreshToken, TOKEN_REFRESH_MS);
    const appStateSub = AppState.addEventListener("change", (state) => {
      if (state === "active") refreshToken();
    });
    return () => {
      clearInterval(interval);
      appStateSub.remove();
    };
  }, [isSignedIn]);

  useEffect(() => {
    addLog(`Auth: isLoaded=${isLoaded} isSignedIn=${isSignedIn} userId=${user?.id ?? "none"}`);
  }, [isLoaded, isSignedIn, user?.id]);

  useEffect(() => {
    if (isSignedIn && !injectedRef.current) {
      addLog("isSignedIn→true, calling injectSession");
      injectSession("auth-change");
    }
    if (!isSignedIn) {
      addLog("isSignedIn→false (signed out detected)");
      injectedRef.current = false;
    }
  }, [isSignedIn]);

  const injectSession = async (trigger: string) => {
    addLog(`injectSession START trigger=${trigger}`);
    try {
      addLog("Calling getToken()...");
      const token = await getToken();
      addLog(`getToken result: ${token ? "GOT TOKEN len=" + token.length : "NULL"}`);

      if (!token) {
        addLog("ERROR: no token — aborting inject");
        return;
      }
      if (!webViewRef.current) {
        addLog("ERROR: webViewRef is null");
        return;
      }

      const userInfo = {
        id: user?.id ?? "",
        email: user?.primaryEmailAddress?.emailAddress ?? "",
        firstName: user?.firstName ?? "",
        imageUrl: user?.imageUrl ?? "",
      };
      addLog(`Injecting user: ${userInfo.email} id=${userInfo.id}`);

      webViewRef.current.injectJavaScript(`
        (function() {
          window.__NATIVE_APP__ = true;
          window.__NATIVE_CLERK_TOKEN__ = ${JSON.stringify(token)};
          window.__NATIVE_USER__ = ${JSON.stringify(userInfo)};
          window.dispatchEvent(new CustomEvent('native-session-ready', { detail: { user: window.__NATIVE_USER__ } }));
          window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'INJECT_OK', email: window.__NATIVE_USER__.email }));
        })();
        true;
      `);

      injectedRef.current = true;
      addLog(`injectSession DONE for ${userInfo.email}`);
    } catch (e: any) {
      addLog(`injectSession ERROR: ${e?.message ?? e} code=${e?.code ?? "?"} status=${e?.status ?? "?"}`);
      addLog(`Full error: ${JSON.stringify(e)}`);
    }
  };

  const handleNativeSSO = async (provider: "google" | "apple" = "google") => {
    if (ssoRunning.current) {
      addLog("SSO already running — ignoring duplicate call");
      return;
    }
    ssoRunning.current = true;
    addLog("handleNativeSSO START — opening SFSafariViewController");

    try {
      // Open the web sign-in page in SFSafariViewController (a real browser).
      // Google OAuth works here; Clerk sets its session cookie for reelmotionapp.com.
      // After sign-in, /native-signin-complete redirects to reelmotion://signin-done
      // which closes the browser. We then reload the WebView so it picks up the cookie.
      // openAuthSessionAsync watches for the reelmotion:// scheme and closes
      // the SFSafariViewController automatically when /native-signin-complete
      // fires window.location = "reelmotion://signin-done"
      const result = await WebBrowser.openAuthSessionAsync(
        `https://reelmotionapp.com/native-signin?provider=${provider}`,
        "reelmotion://"
      );
      addLog(`Browser closed: type=${result.type}`);

      if (result.type === "success" && result.url) {
        addLog(`Redirect URL received`);
        const parsed = new URL(result.url);
        const token = parsed.searchParams.get("token");
        const userRaw = parsed.searchParams.get("user");

        if (token) {
          const userInfo = userRaw ? JSON.parse(decodeURIComponent(userRaw)) : {};
          addLog(`Token ready for ${userInfo.email ?? "unknown"} — reloading WebView`);
          // Store token then reload — reload guarantees onLoadEnd fires on a
          // fresh stable page, preventing the "injected into mid-load" wipe issue
          pendingTokenRef.current = { token, userInfo };
          webViewRef.current?.reload();
        } else {
          addLog("No token in URL — reloading WebView");
          webViewRef.current?.reload();
        }
      }

    } catch (e: any) {
      addLog(`handleNativeSSO ERROR: ${e?.message ?? e}`);
      Alert.alert("Sign-in Error", e?.message ?? String(e));
    } finally {
      ssoRunning.current = false;
      addLog("handleNativeSSO END");
    }
  };

  const handleOpenWindow = (syntheticEvent: any) => {
    const { targetUrl } = syntheticEvent.nativeEvent;
    addLog(`OpenWindow: ${targetUrl}`);
  };

  const handleWebViewMessage = (event: any) => {
    try {
      const data = JSON.parse(event.nativeEvent.data);
      addLog(`WebView→Native: ${JSON.stringify(data)}`);
      if (data.type === "GOOGLE_SIGN_IN") {
        addLog("Website requested native Google sign-in");
        handleNativeSSO("google");
      } else if (data.type === "SSO_SIGN_IN" && (data.provider === "apple" || data.provider === "google")) {
        handleNativeSSO(data.provider);
      } else if (data.type === "OPEN_URL" && typeof data.url === "string") {
        if (isAllowedExternalUrl(data.url)) {
          Linking.openURL(data.url);
        } else {
          addLog(`Blocked OPEN_URL for disallowed URL: ${data.url}`);
        }
      }
    } catch {
      addLog(`WebView→Native (raw): ${event.nativeEvent.data}`);
    }
  };

  return (
    <View style={styles.container}>
      <WebView
        ref={webViewRef}
        source={{ uri: APP_URL }}
        style={styles.webview}
        userAgent={CHROME_UA}
        javaScriptEnabled
        domStorageEnabled
        sharedCookiesEnabled={true}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction={false}
        allowsFullscreenVideo
        setSupportMultipleWindows={false}
        injectedJavaScript={INJECTED_JS}
        onOpenWindow={handleOpenWindow}
        onMessage={handleWebViewMessage}
        onLoadEnd={() => {
          addLog("WebView onLoadEnd");
          // If a token is waiting from SSO, inject it now that the page is fully loaded
          if (pendingTokenRef.current) {
            const { token, userInfo } = pendingTokenRef.current;
            pendingTokenRef.current = null;
            addLog(`Injecting pending token for ${userInfo.email ?? "unknown"}`);
            webViewRef.current?.injectJavaScript(`
              (function() {
                window.__NATIVE_APP__ = true;
                window.__NATIVE_CLERK_TOKEN__ = ${JSON.stringify(token)};
                window.__NATIVE_USER__ = ${JSON.stringify(userInfo)};
                window.dispatchEvent(new CustomEvent('native-session-ready', { detail: { user: window.__NATIVE_USER__ } }));
              })();
              true;
            `);
            injectedRef.current = true;
            return;
          }
          if (isSignedIn) injectSession("load-end");
        }}
        startInLoadingState
        renderLoading={() => (
          <View style={styles.loader}>
            <ActivityIndicator size="large" color="#E8001D" />
          </View>
        )}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: "#000" },
  webview: { flex: 1, backgroundColor: "#000" },
  loader: {
    position: "absolute",
    top: 0, left: 0, right: 0, bottom: 0,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#000",
  },
});
