// Hermes native shell: the existing PWA in a WebView (ships instantly from the Studio)
// plus a native voice mode that keeps running with the screen locked.

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing, Linking, Pressable, StyleSheet, Text, View, ScrollView, useColorScheme } from 'react-native';
import { SafeAreaView, SafeAreaProvider } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { WebView, WebViewMessageEvent } from 'react-native-webview';
import * as Haptics from 'expo-haptics';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import Constants from 'expo-constants';
import { HermesClient } from './src/hermesClient';
import { VoiceEngine, VoicePhase, VoiceUpdate } from './src/voiceEngine';

const HERMES_URL: string = (Constants.expoConfig?.extra as any)?.hermesUrl || 'https://tm-studio.tail68ea16.ts.net:8444/';

// react-native-webview's class typings don't line up with React 19's JSX types yet; runtime is fine.
const WV: any = WebView;

// Tells the PWA it's inside the native shell so it shows the Voice mode button.
const INJECT_BEFORE = `window.HERMES_NATIVE = { platform: 'ios', voice: true }; true;`;

type VoiceRequest = { storedSessionId?: string | null; cwd?: string | null; model?: string; provider?: string };

function makeClient() {
  const origin = new URL(HERMES_URL).origin;
  // RN's WebSocket accepts headers; the proxy requires a same-origin Origin header.
  return new HermesClient(HERMES_URL, (url) => new (WebSocket as any)(url, undefined, { headers: { Origin: origin } }));
}

export default function App() {
  return (
    <SafeAreaProvider>
      <Shell />
    </SafeAreaProvider>
  );
}

function Shell() {
  const scheme = useColorScheme();
  const webRef = useRef<WebView | null>(null);
  const [voiceReq, setVoiceReq] = useState<VoiceRequest | null>(null);

  const onMessage = useCallback((e: WebViewMessageEvent) => {
    let msg: any;
    try { msg = JSON.parse(e.nativeEvent.data); } catch { return; }
    if (msg?.type === 'voice.start') {
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium).catch(() => {});
      setVoiceReq({ storedSessionId: msg.storedSessionId, cwd: msg.cwd, model: msg.model, provider: msg.provider });
    } else if (msg?.type === 'haptic') {
      Haptics.selectionAsync().catch(() => {});
    }
  }, []);

  // Keep the Hermes app inside the WebView; open allowed external links (incl. target=_blank) in Safari/Mail/Phone.
  const hermesOrigin = useMemo(() => new URL(HERMES_URL).origin, []);
  const isInternal = useCallback((url: string) => {
    if (url.startsWith('about:') || url.startsWith('blob:') || url.startsWith('data:')) return true;
    try { return new URL(url).origin === hermesOrigin; } catch { return false; }
  }, [hermesOrigin]);
  const isAllowedExternalUrl = useCallback((url: string) => {
    try {
      const proto = new URL(url).protocol.toLowerCase();
      return proto === 'http:' || proto === 'https:' || proto === 'mailto:' || proto === 'tel:' || proto === 'obsidian:';
    } catch {
      return false;
    }
  }, []);
  const onShouldStart = useCallback((req: { url: string; isTopFrame?: boolean }) => {
    if (req.isTopFrame === false || isInternal(req.url)) return true;
    if (isAllowedExternalUrl(req.url)) Linking.openURL(req.url).catch(() => {});
    return false;
  }, [isInternal, isAllowedExternalUrl]);
  const onOpenWindow = useCallback((e: any) => {
    const url = e?.nativeEvent?.targetUrl;
    if (url && isAllowedExternalUrl(url)) Linking.openURL(url).catch(() => {});
  }, [isAllowedExternalUrl]);

  const closeVoice = useCallback((storedSessionId: string | null) => {
    setVoiceReq(null);
    // Re-open the session in the web UI so the spoken turns show up as normal chat history.
    if (storedSessionId) {
      webRef.current?.injectJavaScript(
        `window.hermesNativeVoiceEnded && window.hermesNativeVoiceEnded(${JSON.stringify(storedSessionId)}); true;`,
      );
    }
  }, []);

  return (
    <SafeAreaView style={[styles.root, { backgroundColor: scheme === 'dark' ? '#111' : '#fff' }]} edges={['top', 'left', 'right']}>
      <StatusBar style="auto" />
      <WV
        ref={webRef}
        source={{ uri: HERMES_URL }}
        injectedJavaScriptBeforeContentLoaded={INJECT_BEFORE}
        onMessage={onMessage}
        onShouldStartLoadWithRequest={onShouldStart}
        onOpenWindow={onOpenWindow}
        setSupportMultipleWindows
        originWhitelist={['https://*', 'http://*', 'about:*', 'blob:*', 'data:*']}
        allowsInlineMediaPlayback
        mediaPlaybackRequiresUserAction={false}
        mediaCapturePermissionGrantType="grant"
        allowsBackForwardNavigationGestures={false}
        keyboardDisplayRequiresUserAction={false}
        hideKeyboardAccessoryView
        pullToRefreshEnabled
        sharedCookiesEnabled
        style={styles.web}
      />
      {voiceReq && <VoiceScreen request={voiceReq} onClose={closeVoice} />}
    </SafeAreaView>
  );
}

const PHASE_LABEL: Record<VoicePhase, string> = {
  idle: 'Starting…',
  listening: 'Listening',
  hearing: 'Listening…',
  transcribing: 'Got it…',
  thinking: 'Thinking…',
  speaking: 'Speaking — talk to interrupt',
  error: 'Something went wrong',
};

function VoiceScreen({ request, onClose }: { request: VoiceRequest; onClose: (storedId: string | null) => void }) {
  const client = useMemo(makeClient, []);
  const storedIdRef = useRef<string | null>(request.storedSessionId || null);
  const closedRef = useRef(false);
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const [userText, setUserText] = useState('');
  const [replyText, setReplyText] = useState('');
  const [error, setError] = useState('');
  const level = useRef(new Animated.Value(0)).current;
  const pulse = useRef(new Animated.Value(0)).current;
  const engineRef = useRef<VoiceEngine | null>(null);

  const finishClose = useCallback(() => {
    if (closedRef.current) return;
    closedRef.current = true;
    onClose(storedIdRef.current);
  }, [onClose]);

  useEffect(() => {
    const loop = Animated.loop(Animated.timing(pulse, { toValue: 1, duration: 1600, easing: Easing.inOut(Easing.ease), useNativeDriver: true }));
    loop.start();
    return () => loop.stop();
  }, [pulse]);

  useEffect(() => {
    let cancelled = false;
    const getSessionId = async () => {
      if (storedIdRef.current) {
        const res = await client.rpc('session.resume', { session_id: storedIdRef.current, omit_messages: true });
        return res.session_id as string;
      }
      const params: Record<string, any> = { source: 'gui' };
      if (request.cwd) params.cwd = request.cwd;
      if (request.model) params.model = request.model;
      if (request.provider) params.provider = request.provider;
      const res = await client.rpc('session.create', params);
      storedIdRef.current = res.stored_session_id;
      return res.session_id as string;
    };
    const onUpdate = (u: VoiceUpdate) => {
      if (cancelled) return;
      setPhase(u.phase);
      if (u.level != null) Animated.timing(level, { toValue: Math.min(1, u.level * 12), duration: 90, useNativeDriver: true }).start();
      if (u.userText != null) { setUserText(u.userText); setReplyText(''); }
      if (u.replyText != null) setReplyText(u.replyText);
      if (u.error !== undefined) setError(u.error);
      if (u.phase === 'idle' && engineRef.current && !engineRef.current.active) finishClose();
    };
    (async () => {
      try {
        await client.connect();
        // Approvals aren't voice-friendly yet: deny with gateway's `{ choice: 'deny' }` schema so the agent explains instead of hanging.
        client.onRequest(() => ({ choice: 'deny' }));
        const engine = new VoiceEngine(client, getSessionId, onUpdate);
        engineRef.current = engine;
        await engine.start();
        activateKeepAwakeAsync('voice').catch(() => {});
      } catch (e: any) {
        setPhase('error');
        setError(String(e?.message || e));
      }
    })();
    return () => {
      cancelled = true;
      deactivateKeepAwake('voice');
      engineRef.current?.stop();
      client.close();
    };
  }, [client, request, level, finishClose]);

  const end = async () => {
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => {});
    await engineRef.current?.stop();
    finishClose();
  };

  const scale = Animated.add(
    1,
    Animated.add(
      Animated.multiply(level, 0.35),
      pulse.interpolate({ inputRange: [0, 0.5, 1], outputRange: [0, phase === 'thinking' ? 0.08 : 0.03, 0] }),
    ),
  );
  const orbColor = phase === 'speaking' ? '#7c5cff' : phase === 'thinking' || phase === 'transcribing' ? '#a78bfa' : phase === 'error' ? '#ef4444' : '#4f46e5';

  return (
    <View style={styles.voice}>
      <Text style={styles.voiceTitle}>Hermes Voice</Text>
      <ScrollView style={styles.transcript} contentContainerStyle={{ paddingBottom: 12 }}>
        {!!userText && <Text style={styles.you}>{userText}</Text>}
        {!!replyText && <Text style={styles.reply}>{replyText}</Text>}
        {!!error && <Text style={styles.err}>{error}</Text>}
      </ScrollView>
      <Pressable onPress={() => engineRef.current?.interrupt()} style={styles.orbWrap} accessibilityLabel="Tap to interrupt">
        <Animated.View style={[styles.orb, { backgroundColor: orbColor, transform: [{ scale }] }]} />
      </Pressable>
      <Text style={styles.phase}>{PHASE_LABEL[phase]}</Text>
      <Pressable onPress={end} style={styles.endBtn} accessibilityLabel="End voice mode">
        <Text style={styles.endText}>End</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  web: { flex: 1, backgroundColor: 'transparent' },
  voice: {
    ...StyleSheet.absoluteFill,
    backgroundColor: '#0b0b12',
    alignItems: 'center',
    paddingTop: 64,
    paddingBottom: 48,
    paddingHorizontal: 24,
  },
  voiceTitle: { color: '#c7c7d1', fontSize: 15, fontWeight: '600', letterSpacing: 0.3 },
  transcript: { alignSelf: 'stretch', maxHeight: 260, marginTop: 20 },
  you: { color: '#9aa0b4', fontSize: 16, marginBottom: 10 },
  reply: { color: '#f2f2f7', fontSize: 18, lineHeight: 25 },
  err: { color: '#f87171', fontSize: 14, marginTop: 10 },
  orbWrap: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  orb: { width: 170, height: 170, borderRadius: 85, opacity: 0.95 },
  phase: { color: '#c7c7d1', fontSize: 15, marginBottom: 28 },
  endBtn: { backgroundColor: '#ef4444', paddingHorizontal: 44, paddingVertical: 14, borderRadius: 30 },
  endText: { color: '#fff', fontSize: 17, fontWeight: '600' },
});
