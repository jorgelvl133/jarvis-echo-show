package com.jarvis.os;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.drawable.Drawable;
import android.location.Criteria;
import android.location.Location;
import android.location.LocationManager;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.view.KeyEvent;
import android.os.Bundle;
import android.os.Handler;
import android.os.SystemClock;
import android.util.Base64;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

import org.json.JSONArray;
import org.json.JSONObject;
import org.vosk.Model;
import org.vosk.Recognizer;
import org.vosk.android.RecognitionListener;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;

/**
 * Jarvis home screen: a full-screen WebView with the bundled Jarvis UI,
 * plus offline voice: Vosk listens all the time, Android TTS speaks.
 * Wake-word logic ("jarvis") lives in the page; this class only streams text.
 */
public class MainActivity extends Activity {
    private static final int REQ_MIC = 1;
    private static final float RATE = 16000f;

    private WebView web;
    private Ear speech;                // null until the models are loaded
    private boolean listening;         // mic should be on (activity visible)
    private TextToSpeech tts;
    private volatile boolean ttsReady;
    private String lastPartial = "";

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setShowWhenLocked(true);
        setTurnScreenOn(true);
        WebView.setWebContentsDebuggingEnabled(true); // lets us inspect it from the PC over USB

        web = new WebView(this);
        web.setBackgroundColor(0xFF000000);
        // keep the page's renderer at high priority even behind other apps, so low memory doesn't kill Jarvis first
        web.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        web.addJavascriptInterface(new Host(), "JarvisHost");
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                String u = r.getUrl().toString();
                if (u.startsWith("file:") || u.startsWith("http")) return false;
                openIntent(u); // intent:, tel:, mailto: ... go to Android
                return true;
            }
            @Override
            public void onPageFinished(WebView v, String url) {
                // page is ready to receive voice events
                boolean mic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
                boolean camOk = checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED;
                if (mic) startVoice();
                if (camOk) startFaces();
                if (!mic || !camOk) requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO, Manifest.permission.CAMERA}, REQ_MIC);
                if (tts == null) startTts();
            }
        });
        setContentView(web);
        web.loadUrl("file:///android_asset/jarvis/index.html");
        Alarm.arm(this);              // after a reboot or an update, the next alarm again
        earWatch.postDelayed(watchEar, 30000);
        onNewIntent(getIntent());
    }

    /* ---------------- alarms (see Alarm.java) ---------------- */

    private boolean alarmAck;
    @Override
    protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        final String id = i == null ? null : i.getStringExtra("alarm");
        if (id == null) return;
        i.removeExtra("alarm");
        alarmAck = false;
        js("jarvisVoice.alarm(" + JSONObject.quote(id) + ")");
        earWatch.postDelayed(new Runnable() { public void run() {
            if (!alarmAck) { android.util.Log.w("alarm", "page silent: ringing by itself"); Alarm.sound(MainActivity.this, true); }
        } }, 6000);
        Alarm.arm(this); // the one after
    }

    /* ---------------- the mic watchdog ---------------- */
    // The mic is paused while Jarvis speaks or Google listens, and resumed when that ends. If an "ended" never comes
    // (TTS engine hiccup, Google stuck) or the recorder dies, Jarvis went deaf until restarted: every 30 s, fix it.
    private final Handler earWatch = new Handler(android.os.Looper.getMainLooper());
    private long pausedAt, voiceAt;
    private boolean googleBusy;
    private final Runnable watchEar = new Runnable() { public void run() {
        long now = SystemClock.uptimeMillis();
        boolean mic = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
        if (speech == null) { if (mic && voiceAt > 0 && now - voiceAt > 120000) { android.util.Log.w("ear", "voice never loaded: retrying"); voiceAt = 0; startVoice(); } }
        else if (listening && (!speech.isOn() || now - speech.lastBuf > 15000)) {
            android.util.Log.w("ear", "mic stuck: restarting it"); speech.stop(); listening = false; resumeMic();
        } else if (!listening && !googleBusy && !(tts != null && tts.isSpeaking()) && now - pausedAt > 45000) {
            android.util.Log.w("ear", "mic left paused: resuming it"); resumeMic();
        }
        earWatch.postDelayed(this, 30000);
    } };

    /* ---------------- voice in: Vosk ---------------- */

    private void startVoice() {
        if (speech != null || voiceAt > 0) return;
        voiceAt = SystemClock.uptimeMillis();
        startForegroundService(new Intent(this, MicService.class)); // must start while we're in front
        js("jarvisVoice.status('loading')");
        new Thread(new Runnable() {
            public void run() {
                try {
                    File dir = new File(getExternalFilesDir(null), "model-es");
                    // Vosk mishears the English name "Jarvis" (and a closed word list never matched it): a dedicated
                    // "Hey Jarvis" detector wakes Jarvis; Vosk stays for offline commands and alarms.
                    final Recognizer rec = new Recognizer(new Model(dir.getAbsolutePath()), RATE);
                    Oww detector = null;
                    try { detector = new Oww(MainActivity.this); }
                    catch (Exception e) { android.util.Log.w("ear", "no wake detector, Vosk listens for jarvis", e); }
                    final Oww oww = detector;
                    runOnUiThread(new Runnable() {
                        public void run() {
                            try {
                                speech = new Ear(oww, rec, new Ear.Wake() {
                                    public void heard(float s) { js("jarvisVoice.wake(" + s + ")"); }
                                });
                                listening = false;
                                resumeMic();
                                js("jarvisVoice.status('" + (oww != null ? "ready" : "ready-vosk") + "')");
                            } catch (Exception e) { voiceError(e); }
                        }
                    });
                } catch (final Exception e) {
                    runOnUiThread(new Runnable() { public void run() { voiceError(e); } });
                }
            }
        }).start();
    }

    private final RecognitionListener listener = new RecognitionListener() {
        public void onPartialResult(String hyp) {
            String t = field(hyp, "partial");
            if (t.isEmpty() || t.equals(lastPartial)) return; // partials repeat every chunk
            lastPartial = t;
            android.util.Log.i("ear", "partial: " + t);
            js("jarvisVoice.partial(" + JSONObject.quote(t) + ")");
        }
        public void onResult(String hyp) {
            String t = field(hyp, "text");
            if (t.isEmpty()) t = lastPartial; // Vosk sometimes ends with an empty final after good partials: keep what it heard
            lastPartial = "";
            if (t.isEmpty()) return;
            android.util.Log.i("ear", "heard: " + t);
            js("jarvisVoice.result(" + JSONObject.quote(t) + ")");
        }
        public void onFinalResult(String hyp) { onResult(hyp); }
        public void onError(Exception e) { voiceError(e); }
        public void onTimeout() { }
    };

    private void resumeMic() {
        if (speech != null && !listening) { listening = speech.startListening(listener); }
    }

    private void pauseMic() {
        if (speech != null && listening) { speech.stop(); listening = false; pausedAt = SystemClock.uptimeMillis(); } // releases the mic for other apps
    }

    private void voiceError(Exception e) {
        if (speech == null) voiceAt = SystemClock.uptimeMillis() - 90000; // failed to load: the watchdog retries in ~30 s
        js("jarvisVoice.status(" + JSONObject.quote("error: " + e.getMessage()) + ")");
    }

    private static String field(String json, String key) {
        try { return new JSONObject(json).optString(key, "").trim(); } catch (Exception e) { return ""; }
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] perms, int[] res) {
        if (code != REQ_MIC) return;
        for (int i = 0; i < perms.length; i++) {
            boolean ok = res[i] == PackageManager.PERMISSION_GRANTED;
            if (Manifest.permission.CAMERA.equals(perms[i])) { if (ok) startFaces(); }
            else if (ok) startVoice();
            else js("jarvisVoice.status('error: sin permiso de micrófono')");
        }
    }

    /* ---------------- the command after "Jarvis": Google's recognizer (online, far more accurate) ---------------- */

    private SpeechRecognizer google;
    // After a reboot the Google app takes 20+ s to start and its first session may never call back, which left
    // Vosk paused (Jarvis deaf). Not ready in 3.5 s, or no answer in 15 s: give up, Vosk takes this command.
    private final Handler gWatch = new Handler(android.os.Looper.getMainLooper());
    private final Runnable gGiveUp = new Runnable() { public void run() {
        android.util.Log.i("ear", "google timeout");
        if (google != null) { google.destroy(); google = null; } // a fresh one next time
        googleBusy = false; resumeMic(); js("jarvisVoice.gError(-2)");
    } };

    /** Vosk stays the offline ear for "Jarvis"; what follows goes to Google. The page falls back to Vosk on errors. */
    private void listenCommand() {
        if (!SpeechRecognizer.isRecognitionAvailable(this)) { js("jarvisVoice.gError(-1)"); return; }
        pauseMic(); // one app on the mic at a time
        googleBusy = true;
        if (google == null) {
            google = SpeechRecognizer.createSpeechRecognizer(this);
            google.setRecognitionListener(new android.speech.RecognitionListener() {
                public void onReadyForSpeech(Bundle b) { gWatch.removeCallbacks(gGiveUp); gWatch.postDelayed(gGiveUp, 15000); js("jarvisVoice.gReady()"); }
                public void onPartialResults(Bundle b) { // still talking: push the give-up watchdog out
                    gWatch.removeCallbacks(gGiveUp); gWatch.postDelayed(gGiveUp, 8000);
                    js("jarvisVoice.gPartial(" + JSONObject.quote(first(b)) + ")"); }
                public void onResults(Bundle b) { gWatch.removeCallbacks(gGiveUp); android.util.Log.i("ear", "google: " + first(b)); googleBusy = false; resumeMic(); js("jarvisVoice.gResult(" + JSONObject.quote(first(b)) + ")"); }
                public void onError(int e) { gWatch.removeCallbacks(gGiveUp); android.util.Log.i("ear", "google error " + e); googleBusy = false; resumeMic(); js("jarvisVoice.gError(" + e + ")"); }
                public void onBeginningOfSpeech() { }
                public void onRmsChanged(float db) { }
                public void onBufferReceived(byte[] b) { }
                public void onEndOfSpeech() { }
                public void onEvent(int t, Bundle b) { }
            });
        }
        google.cancel(); // a session still open would answer "busy"
        gWatch.removeCallbacks(gGiveUp); gWatch.postDelayed(gGiveUp, 3500);
        google.startListening(new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, "es-PE")
            .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
            // a short pause mid-sentence shouldn't end the command (Google may ignore these hints; harmless if so)
            .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1800)
            .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 1500)
            .putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, 2000)
            .putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, getPackageName()));
    }

    private static String first(Bundle b) {
        java.util.ArrayList<String> r = b.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
        return r == null || r.isEmpty() ? "" : r.get(0);
    }

    /* ---------------- camera: the eyes look at whoever is in front ---------------- */

    private FaceWatch faces;
    private boolean camOff; // deep sleep asked for the camera off

    private void startFaces() {
        if (faces == null) faces = new FaceWatch(this, new FaceWatch.Sink() {
            public void face(boolean seen, float x, float y) {
                js("jarvisVoice.face(" + seen + "," + x + "," + y + ")");
            }
        });
        if (!isPausedState && !camOff) faces.start();
    }

    /* ---------------- voice out: Android TTS ---------------- */

    private static final String GOOGLE_TTS = "com.google.android.tts";
    private String ttsEngine;

    private void startTts() {
        // With no default engine set, Android only auto-picks *system* engines, so name an installed one explicitly.
        // The saved choice wins; otherwise Google's (natural Latin American voices), else whatever is installed.
        String want = getSharedPreferences("voice", 0).getString("engine", GOOGLE_TTS), engine = null;
        java.util.List<android.content.pm.ResolveInfo> found = getPackageManager().queryIntentServices(
            new Intent(TextToSpeech.Engine.INTENT_ACTION_TTS_SERVICE), 0);
        for (android.content.pm.ResolveInfo r : found)
            if (engine == null || r.serviceInfo.packageName.equals(want)) engine = r.serviceInfo.packageName;
        ttsEngine = engine;
        tts = new TextToSpeech(this, new TextToSpeech.OnInitListener() {
            public void onInit(int status) {
                ttsReady = status == TextToSpeech.SUCCESS;
                if (ttsReady) {
                    tts.setLanguage(GOOGLE_TTS.equals(ttsEngine) ? new Locale("es", "US") : new Locale("es", "MX"));
                    // default: the deepest natural Latin American male voice (measured ~146 Hz; esf ~154 Hz, sfb/esc are female)
                    String name = getSharedPreferences("voice", 0).getString("voice", GOOGLE_TTS.equals(ttsEngine) ? "es-us-x-esd-local" : null);
                    android.speech.tts.Voice v = findVoice(name);
                    if (v != null) tts.setVoice(v);
                    applyStyle();
                }
                js("jarvisVoice.tts(" + ttsReady + ")");
            }
        }, engine);
        startPlayer();
        tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
            public void onStart(String id) { if (!id.startsWith("fx:") && !id.startsWith("sample:") && id.endsWith(":0")) js("jarvisVoice.started()"); }
            public void onDone(String id) {
                if (id.startsWith("fx:")) queued(id);
                else if (id.startsWith("sample:")) styleSample(id.substring(7));
                else if (id.startsWith("last")) spoken();
            }
            public void onError(String id) {
                if (id.startsWith("fx:")) queued(id); // the player skips the missing file but still ends the speech in order
                else if (!id.startsWith("sample:")) spoken();
            }
        });
    }

    /* JARVIS style: calmer, a bit deeper, and each sentence gets the Fx sound before it plays */
    private volatile int sayGen;
    private final java.util.concurrent.LinkedBlockingQueue<Object[]> playQ = new java.util.concurrent.LinkedBlockingQueue<Object[]>();
    private volatile AudioTrack playing;
    private Thread player;

    private boolean styled() { return !"normal".equals(getSharedPreferences("voice", 0).getString("style", "jarvis")); }
    // older and calmer than the engine's voice: deeper (esd ~146 Hz -> ~117 Hz) and slower; voiceTune() changes both
    private void applyStyle() {
        boolean j = styled(); android.content.SharedPreferences p = getSharedPreferences("voice", 0);
        // the player slows the sound by body(), so the engine renders that much higher and faster to land on pitch/rate
        tts.setPitch(j ? p.getFloat("pitch", 0.8f) / body() : 1f); tts.setSpeechRate(j ? p.getFloat("rate", 0.9f) / body() : 1f);
    }
    /** Playback speed of the styled voice: below 1 every resonance drops too (a bigger chest, less nasal), not just the pitch. */
    private float body() { return styled() ? getSharedPreferences("voice", 0).getFloat("body", 0.88f) : 1f; }
    private File sayFile(int gen, int idx) { return new File(getCacheDir(), "say-" + gen + "-" + idx + ".wav"); }

    /** id = fx:gen:index:last(1|0) */
    private void queued(String id) {
        String[] p = id.split(":");
        int gen = Integer.parseInt(p[1]), idx = Integer.parseInt(p[2]);
        playQ.add(new Object[] { gen, idx, "1".equals(p[3]), sayFile(gen, idx) });
    }

    private void styleSample(String name) {
        try {
            File f = new File(getExternalFilesDir(null), "voz-" + name.replaceAll("[^\\w-]", "_") + ".wav");
            Fx.Wav w = Fx.read(f);
            Fx.write(new File(f.getPath().replace(".wav", "-jarvis.wav")), Fx.process(w.pcm, w.rate), Math.round(w.rate * body()));
        } catch (Exception e) { android.util.Log.w("jarvis", "voice sample: " + e); }
    }

    private void startPlayer() {
        if (player != null) return;
        player = new Thread(new Runnable() {
            public void run() {
                while (true) {
                    Object[] it;
                    try { it = playQ.take(); } catch (InterruptedException e) { return; }
                    int gen = (Integer) it[0]; boolean first = (Integer) it[1] == 0, last = (Boolean) it[2]; File f = (File) it[3];
                    try {
                        if (gen == sayGen) { Fx.Wav w = Fx.read(f); play(Fx.process(w.pcm, w.rate), Math.round(w.rate * body()), gen, first); }
                    } catch (Exception e) { android.util.Log.w("jarvis", "voice fx: " + e); }
                    f.delete();
                    if (last && gen == sayGen) spoken();
                }
            }
        }, "voice-fx");
        player.setDaemon(true);
        player.start();
    }

    private void play(short[] pcm, int rate, int gen, boolean first) {
        AudioTrack t = new AudioTrack(
            new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build(),
            new AudioFormat.Builder().setSampleRate(rate).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build(),
            pcm.length * 2, AudioTrack.MODE_STATIC, AudioManager.AUDIO_SESSION_ID_GENERATE);
        try {
            t.write(pcm, 0, pcm.length);
            if (gen != sayGen) return;
            playing = t;
            t.play();
            if (first) js("jarvisVoice.started()");
            long until = SystemClock.uptimeMillis() + pcm.length * 1000L / rate + 2000;
            while (gen == sayGen && t.getPlaybackHeadPosition() < pcm.length && SystemClock.uptimeMillis() < until) SystemClock.sleep(20);
        } finally {
            playing = null;
            try { t.stop(); } catch (Exception e) { }
            t.release();
        }
    }

    /** Cuts styled speech at once: newer generation, nothing queued, the sentence playing stops. */
    private void cutStyled() {
        sayGen++;
        playQ.clear();
        AudioTrack p = playing;
        if (p != null) try { p.pause(); } catch (Exception e) { }
    }

    private android.speech.tts.Voice findVoice(String name) {
        if (name == null || tts == null) return null;
        try { for (android.speech.tts.Voice v : tts.getVoices()) if (v.getName().equals(name)) return v; } catch (Exception e) { }
        return null;
    }

    private void spoken() {
        runOnUiThread(new Runnable() {
            public void run() { resumeMic(); js("jarvisVoice.spoken()"); }
        });
    }

    /* ---------------- bridge ---------------- */

    private void js(final String code) {
        runOnUiThread(new Runnable() { public void run() { web.evaluateJavascript(code, null); } });
    }

    void openIntent(String uri) {
        try {
            Intent i = Intent.parseUri(uri, Intent.URI_INTENT_SCHEME);
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
        } catch (Exception e) {
            js("toast('No pude abrir eso')");
        }
    }

    /** Exposed to the page as window.JarvisHost. Called on a background thread. */
    class Host {
        @JavascriptInterface
        public void openIntent(final String uri) {
            runOnUiThread(new Runnable() { public void run() { MainActivity.this.openIntent(uri); } });
        }

        /** Returns false when no TTS engine is available, so the page falls back to captions only. */
        @JavascriptInterface
        public boolean speak(final String text) {
            if (!ttsReady) return false;
            runOnUiThread(new Runnable() {
                public void run() {
                    pauseMic(); // don't hear ourselves
                    // one sentence per utterance: the first one plays while the next is synthesized
                    String[] parts = text.split("(?<=[.!?;:])\\s+");
                    if (styled()) {
                        cutStyled(); tts.stop();
                        int gen = sayGen;
                        parts = text.split("(?<=[.!?])\\s+"); // whole sentences only: a cut at ; or : breaks the melody
                        for (int i = 0; i < parts.length; i++)
                            tts.synthesizeToFile(parts[i], null, sayFile(gen, i), "fx:" + gen + ":" + i + ":" + (i == parts.length - 1 ? 1 : 0));
                        return;
                    }
                    for (int i = 0; i < parts.length; i++) {
                        String id = (i == parts.length - 1 ? "last" : "part") + ":" + i;
                        tts.speak(parts[i], i == 0 ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD, null, id);
                    }
                }
            });
            return true;
        }

        /** {engine, engines:[pkg], current, voices:[{name, locale, local, net}]}: Spanish voices of the engine in use. */
        @JavascriptInterface
        public String voices() {
            JSONObject o = new JSONObject();
            try {
                o.put("engine", ttsEngine);
                o.put("style", styled() ? "jarvis" : "normal");
                o.put("pitch", getSharedPreferences("voice", 0).getFloat("pitch", 0.8f)).put("rate", getSharedPreferences("voice", 0).getFloat("rate", 0.9f)).put("body", body());
                JSONArray es = new JSONArray(), engines = new JSONArray();
                for (android.content.pm.ResolveInfo r : getPackageManager().queryIntentServices(new Intent(TextToSpeech.Engine.INTENT_ACTION_TTS_SERVICE), 0))
                    engines.put(r.serviceInfo.packageName);
                o.put("engines", engines);
                if (ttsReady) {
                    android.speech.tts.Voice cur = tts.getVoice();
                    o.put("current", cur == null ? null : cur.getName());
                    for (android.speech.tts.Voice v : tts.getVoices()) {
                        if (!"spa".equals(v.getLocale().getISO3Language())) continue;
                        es.put(new JSONObject().put("name", v.getName()).put("locale", v.getLocale().toString())
                            .put("local", !v.getFeatures().contains(TextToSpeech.Engine.KEY_FEATURE_NOT_INSTALLED) && !v.isNetworkConnectionRequired())
                            .put("net", v.isNetworkConnectionRequired()));
                    }
                }
                o.put("voices", es);
            } catch (Exception e) { }
            return o.toString();
        }

        /** Use this engine (package) and voice from now on; saved, so it survives restarts. Empty voice = engine default. */
        @JavascriptInterface
        public void setVoice(final String engine, final String name) {
            getSharedPreferences("voice", 0).edit().putString("engine", engine).putString("voice", name).commit();
            runOnUiThread(new Runnable() {
                public void run() {
                    if (engine.equals(ttsEngine) && ttsReady) {
                        android.speech.tts.Voice v = findVoice(name);
                        if (v != null) tts.setVoice(v); else tts.setLanguage(new Locale("es", GOOGLE_TTS.equals(ttsEngine) ? "US" : "MX"));
                    } else { ttsReady = false; if (tts != null) tts.shutdown(); startTts(); }
                }
            });
        }

        /** Renders text with a voice to a WAV in the app's files (to compare voices without hearing them). Returns the path. */
        @JavascriptInterface
        public String sample(String name, String text) {
            if (!ttsReady) return "";
            android.speech.tts.Voice before = tts.getVoice(), v = findVoice(name);
            if (v != null) tts.setVoice(v);
            File f = new File(getExternalFilesDir(null), "voz-" + name.replaceAll("[^\\w-]", "_") + ".wav");
            tts.synthesizeToFile(text, null, f, "sample:" + name);
            if (before != null) tts.setVoice(before); // the request already copied its voice when queued
            return f.getAbsolutePath();
        }

        /** Pitch and speed of the Jarvis style (1 = the engine's own); saved. */
        @JavascriptInterface
        public void voiceTune(float pitch, float rate) {
            getSharedPreferences("voice", 0).edit().putFloat("pitch", Math.max(0.5f, Math.min(1.5f, pitch))).putFloat("rate", Math.max(0.5f, Math.min(1.5f, rate))).commit();
            runOnUiThread(new Runnable() { public void run() { if (ttsReady) applyStyle(); } });
        }

        /** "jarvis" (calm, deeper, AI sound) or "normal"; saved. */
        @JavascriptInterface
        public void voiceStyle(final String style) {
            getSharedPreferences("voice", 0).edit().putString("style", "normal".equals(style) ? "normal" : "jarvis").commit();
            runOnUiThread(new Runnable() { public void run() { if (ttsReady) applyStyle(); } });
        }

        @JavascriptInterface
        public void stopSpeaking() {
            cutStyled();
            if (ttsReady) tts.stop();
            runOnUiThread(new Runnable() { public void run() { resumeMic(); } });
        }

        /** Every launchable app: [{label, pkg, icon (base64 PNG)}], sorted by name. */
        @JavascriptInterface
        public String apps() {
            PackageManager pm = getPackageManager();
            Intent main = new Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER);
            List<android.content.pm.ResolveInfo> found = pm.queryIntentActivities(main, 0);
            java.util.Collections.sort(found, new android.content.pm.ResolveInfo.DisplayNameComparator(pm));
            JSONArray out = new JSONArray();
            for (android.content.pm.ResolveInfo ri : found) {
                String pkg = ri.activityInfo.packageName;
                if (pkg.equals(getPackageName())) continue;
                try {
                    out.put(new JSONObject().put("label", ri.loadLabel(pm).toString()).put("pkg", pkg).put("icon", icon(pkg, ri, pm)));
                } catch (Exception ignored) { }
            }
            return out.toString();
        }

        @JavascriptInterface
        public boolean launch(String pkg) {
            Intent i = getPackageManager().getLaunchIntentForPackage(pkg);
            if (i == null) return false;
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(i);
            return true;
        }

        /** Bring Jarvis back in front (allowed from the background via the SYSTEM_ALERT_WINDOW app-op). */
        @JavascriptInterface
        public void toFront() {
            startActivity(new Intent(MainActivity.this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT));
        }

        /** Media volume in percent; relative = change by v. Returns the new level. No Android slider pops up. */
        @JavascriptInterface
        public int volume(int v, boolean relative) {
            AudioManager am = getSystemService(AudioManager.class);
            int max = am.getStreamMaxVolume(AudioManager.STREAM_MUSIC);
            int pct = Math.round(am.getStreamVolume(AudioManager.STREAM_MUSIC) * 100f / max);
            if (relative && v == 0) return pct;
            int want = Math.max(0, Math.min(100, relative ? pct + v : v));
            am.setStreamVolume(AudioManager.STREAM_MUSIC, Math.round(want * max / 100f), 0);
            return Math.round(am.getStreamVolume(AudioManager.STREAM_MUSIC) * 100f / max);
        }

        /** play / pause / next / previous for whatever app is playing (Spotify, YouTube...). */
        @JavascriptInterface
        public void media(String a) {
            int k = "pause".equals(a) ? KeyEvent.KEYCODE_MEDIA_PAUSE : "next".equals(a) ? KeyEvent.KEYCODE_MEDIA_NEXT
                  : "previous".equals(a) ? KeyEvent.KEYCODE_MEDIA_PREVIOUS : KeyEvent.KEYCODE_MEDIA_PLAY;
            AudioManager am = getSystemService(AudioManager.class);
            am.dispatchMediaKeyEvent(new KeyEvent(KeyEvent.ACTION_DOWN, k));
            am.dispatchMediaKeyEvent(new KeyEvent(KeyEvent.ACTION_UP, k));
        }

        /** Vosk understands everything only while needed (alarm ringing, command without Google): it costs ~40% of a core. */
        @JavascriptInterface
        public void voskOn(boolean on) { if (speech != null) speech.voskOn = on; }

        /** The page puts the camera to sleep at night (deep sleep) and wakes it again. */
        @JavascriptInterface
        public void camera(final boolean on) {
            runOnUiThread(new Runnable() { public void run() {
                camOff = !on;
                if (faces != null) { if (on && !isPausedState) faces.start(); else faces.stop(); }
            } });
        }

        /** Debug: best "Hey Jarvis" score over a 16 kHz mono 16-bit WAV file (tunes the threshold without talking to it). */
        @JavascriptInterface
        public float testWake(String path) {
            try {
                byte[] b = java.nio.file.Files.readAllBytes(new File(path).toPath());
                int d = 12; // samples start after the "data" chunk header (its offset varies by writer)
                while (d + 8 <= b.length && !(b[d] == 'd' && b[d + 1] == 'a' && b[d + 2] == 't' && b[d + 3] == 'a')) d++;
                java.nio.ShortBuffer s = java.nio.ByteBuffer.wrap(b, d + 8, b.length - d - 8).order(java.nio.ByteOrder.LITTLE_ENDIAN).asShortBuffer();
                Oww o = new Oww(MainActivity.this);
                short[] chunk = new short[Oww.CHUNK];
                float best = 0;
                while (s.remaining() >= chunk.length) { s.get(chunk); best = Math.max(best, o.process(chunk)); }
                o.close();
                return best;
            } catch (Exception e) { android.util.Log.w("ear", "testWake", e); return -1; }
        }

        /** The page's timers, alarms and reminders: [{id, kind, at, label}] (Android rings them even if the page can't). */
        @JavascriptInterface
        public void alarms(String json) { Alarm.schedule(MainActivity.this, json); }
        /** The page is ringing it (cancels the 6 s fallback). */
        @JavascriptInterface
        public void alarmAck() { alarmAck = true; }
        /** The loud alarm sound on/off. */
        @JavascriptInterface
        public void alarmSound(boolean on) { alarmAck = true; Alarm.sound(MainActivity.this, on); }

        @JavascriptInterface
        public void listenCommand() { runOnUiThread(new Runnable() { public void run() { MainActivity.this.listenCommand(); } }); }

        /** A key kept on the Echo, not in the app or the repo: Android/data/com.jarvis.os/files/<name>.txt ("" if missing). */
        @JavascriptInterface
        public String secret(String name) {
            if (!name.matches("[a-z]+")) return "";
            try {
                byte[] b = java.nio.file.Files.readAllBytes(new File(getExternalFilesDir(null), name + ".txt").toPath());
                return new String(b, "UTF-8").trim();
            } catch (Exception e) { return ""; }
        }

        @JavascriptInterface
        public boolean musicActive() { return getSystemService(AudioManager.class).isMusicActive(); }

        /** Screen brightness while Jarvis is in front: 0..1, or -1 for the system's own. */
        @JavascriptInterface
        public void brightness(final float b) {
            runOnUiThread(new Runnable() { public void run() {
                WindowManager.LayoutParams lp = getWindow().getAttributes();
                lp.screenBrightness = b; getWindow().setAttributes(lp);
            } });
        }

        @JavascriptInterface
        public void setLocation(final double lat, final double lon) {
            runOnUiThread(new Runnable() { public void run() { here = new double[]{lat, lon}; pushLocation(); } });
        }

        /** Wake-on-LAN: the "magic packet" (6 x FF, then the MAC 16 times) by UDP broadcast, 3 times on ports 9 and 7. */
        @JavascriptInterface
        public boolean wakeOnLan(String mac, String broadcast) {
            final String hex = mac == null ? "" : mac.replaceAll("[^0-9A-Fa-f]", "");
            if (hex.length() != 12) return false;
            final byte[] p = new byte[102];
            for (int i = 0; i < 6; i++) p[i] = (byte) 0xFF;
            for (int i = 6; i < 102; i++) p[i] = (byte) Integer.parseInt(hex.substring(((i - 6) % 6) * 2, ((i - 6) % 6) * 2 + 2), 16);
            final String[] targets = broadcast != null && !broadcast.isEmpty() && !broadcast.equals("255.255.255.255")
                ? new String[]{broadcast, "255.255.255.255"} : new String[]{"255.255.255.255"};
            new Thread(new Runnable() { public void run() {
                try (java.net.DatagramSocket s = new java.net.DatagramSocket()) {
                    s.setBroadcast(true);
                    for (int round = 0; round < 3; round++) {
                        for (String t : targets) for (int port : new int[]{9, 7})
                            s.send(new java.net.DatagramPacket(p, p.length, java.net.InetAddress.getByName(t), port));
                        Thread.sleep(250);
                    }
                } catch (Exception e) { android.util.Log.w("jarvis", "wol " + e); }
            } }).start();
            return true;
        }
    }

    private final HashMap<String, String> icons = new HashMap<>();

    private String icon(String pkg, android.content.pm.ResolveInfo ri, PackageManager pm) {
        String cached = icons.get(pkg);
        if (cached != null) return cached;
        Drawable d = ri.loadIcon(pm);
        Bitmap b = Bitmap.createBitmap(96, 96, Bitmap.Config.ARGB_8888);
        d.setBounds(0, 0, 96, 96); d.draw(new Canvas(b));
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        b.compress(Bitmap.CompressFormat.PNG, 100, o); b.recycle();
        String s = Base64.encodeToString(o.toByteArray(), Base64.NO_WRAP);
        icons.put(pkg, s);
        return s;
    }

    /* ---------------- location: the Echo has no GPS ---------------- */

    private double[] here;
    private final Handler locLoop = new Handler(android.os.Looper.getMainLooper());

    /** Reports the home location as GPS + network fixes every 15 s (Maps and Google apps need a fresh fix). */
    private void pushLocation() {
        locLoop.removeCallbacksAndMessages(null);
        if (here == null) return;
        LocationManager lm = getSystemService(LocationManager.class);
        for (String p : new String[]{LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER}) {
            try {
                try { lm.addTestProvider(p, false, false, false, false, false, false, false, Criteria.POWER_LOW, Criteria.ACCURACY_FINE); }
                catch (IllegalArgumentException alreadyThere) { }
                lm.setTestProviderEnabled(p, true);
                Location l = new Location(p);
                l.setLatitude(here[0]); l.setLongitude(here[1]); l.setAccuracy(20);
                l.setTime(System.currentTimeMillis()); l.setElapsedRealtimeNanos(SystemClock.elapsedRealtimeNanos());
                lm.setTestProviderLocation(p, l);
            } catch (SecurityException notMockApp) { return; } // Jarvis isn't the selected mock-location app
        }
        // the Echo never moves: every 15 s keeps the fix fresh for Maps without waking Google services every 3 s
        locLoop.postDelayed(new Runnable() { public void run() { pushLocation(); } }, 15000);
    }

    /* ---------------- lifecycle ---------------- */

    private boolean isPausedState;

    // Android's bars must never show. Immersive mode can be lost without a focus change (after a reinstall, when
    // another app's window or a system dialog passes over): hide them again whenever they come back.
    private final Runnable hideBars = new Runnable() { public void run() {
        getWindow().getDecorView().setSystemUiVisibility(
            View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN
            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
    } };
    private boolean barsWatched;

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (!barsWatched) {
            barsWatched = true;
            getWindow().getDecorView().setOnSystemUiVisibilityChangeListener(new View.OnSystemUiVisibilityChangeListener() {
                public void onSystemUiVisibilityChange(int v) {
                    if ((v & View.SYSTEM_UI_FLAG_HIDE_NAVIGATION) == 0) { web.removeCallbacks(hideBars); web.postDelayed(hideBars, 1500); }
                }
            });
        }
        if (hasFocus) hideBars.run();
    }

    @Override
    public void onBackPressed() { /* this is the home screen: Back has nowhere to go */ }

    @Override
    protected void onResume() {
        super.onResume(); isPausedState = false; resumeMic(); js("jarvisVoice.visible(true)"); hideBars.run();
        if (faces != null && !camOff) faces.start();
    }

    // Another app came to the front: keep the page running and the mic on (MicService allows it),
    // so "Jarvis, ..." still works. Android silences our capture while a call or recorder uses the mic.
    @Override
    protected void onPause() {
        isPausedState = true; js("jarvisVoice.visible(false)");
        if (faces != null) faces.stop(); // free the camera for other apps (Android 11 blocks it in the background anyway)
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        if (speech != null) speech.shutdown();
        gWatch.removeCallbacksAndMessages(null);
        earWatch.removeCallbacksAndMessages(null);
        if (google != null) google.destroy();
        if (tts != null) tts.shutdown();
        super.onDestroy();
    }
}
