package com.jarvis.os;

import android.media.AudioFormat;
import android.media.AudioRecord;
import android.media.MediaRecorder;
import android.os.SystemClock;
import android.util.Log;

import org.vosk.Recognizer;
import org.vosk.android.RecognitionListener;

/**
 * The mic. Every 80 ms goes to the "Hey Jarvis" detector (light, offline). Vosk (~40% of a core) only runs when
 * the page asks for it: an alarm is ringing ("para"), or a command must be understood without Google (offline,
 * or another app in front). Without the detector (models failed to load) Vosk runs all the time, as before.
 * Replaces Vosk's SpeechService, with the same listener.
 */
class Ear {
    interface Wake { void heard(float score); }
    // openWakeWord's default is .5; the user's real "Hey Jarvis" scored .93-.98, a Spanish TTS voice .38, other speech ~0
    static final float THRESHOLD = .4f;
    private static final int PRE = 19;           // 1.5 s of audio kept for when sound starts
    private double floor = 30;                   // the room's background level; kept across mic restarts
    private final Oww oww;                        // null: no detector, Vosk listens for "jarvis" as before
    private final Recognizer vosk;
    private final Wake wake;
    volatile boolean voskOn;
    private volatile boolean on;
    private Thread thread;
    volatile long lastBuf;                       // when the loop last got audio (the watchdog restarts a stuck mic)

    boolean isOn() { return on; }

    Ear(Oww oww, Recognizer vosk, Wake wake) { this.oww = oww; this.vosk = vosk; this.wake = wake; }

    boolean startListening(final RecognitionListener l) {
        if (on) return true;
        on = true;
        thread = new Thread(new Runnable() { public void run() { loop(l); } }, "ear");
        thread.start();
        return true;
    }

    /** Releases the mic; returns once the loop has stopped (at most one 80 ms read). */
    void stop() {
        on = false;
        if (thread != null) { try { thread.join(1000); } catch (InterruptedException ignored) { } thread = null; }
    }

    void shutdown() { stop(); if (oww != null) oww.close(); }

    private void loop(RecognitionListener l) {
        int min = AudioRecord.getMinBufferSize(16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        AudioRecord ar = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, 16000,
            AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, Oww.CHUNK * 2 * 4));
        if (ar.getState() != AudioRecord.STATE_INITIALIZED) { ar.release(); on = false; l.onError(new Exception("no se pudo abrir el micrófono")); return; }
        ar.startRecording();
        short[] buf = new short[Oww.CHUNK];
        // The detector costs ~40% of a core even with XNNPACK. In a quiet room nobody can be saying "Hey Jarvis":
        // keep the last 1.5 s unprocessed, and when sound starts, run it on that backlog first, then live.
        short[][] pending = new short[PRE][Oww.CHUNK];
        int head = 0, held = 0;
        long lastWake = 0, logAt = 0, openUntil = 0;
        float best = 0;
        boolean fed = false;
        int zeros = 0;
        lastBuf = SystemClock.uptimeMillis();
        while (on) {
            int n = 0;
            while (n < buf.length && on) { int r = ar.read(buf, n, buf.length - n); if (r <= 0) break; n += r; }
            if (n < buf.length) { if (n < 0 || ar.getRecordingState() != AudioRecord.RECORDSTATE_RECORDING) break; continue; }
            long now = SystemClock.uptimeMillis();
            lastBuf = now;
            // digital silence (every sample 0) for ~20 s: the driver stopped feeding us; a fresh recorder fixes it
            boolean allZero = true; for (short v : buf) if (v != 0) { allZero = false; break; }
            if (!allZero) zeros = 0;
            else if (++zeros > 250) {
                Log.w("ear", "mic gave only zeros for 20 s: reopening it");
                ar.stop(); ar.release();
                ar = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, 16000, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, Oww.CHUNK * 2 * 4));
                ar.startRecording(); zeros = 0; continue;
            }
            if (oww != null) {
                double e = rms(buf);
                if (e > Math.max(floor * 2, 50)) openUntil = now + 2000; // quiet room 8-40, a voice across the room 150+
                else if (now >= openUntil) floor = floor * .97 + e * .03;
                if (now < openUntil) {
                    float s = 0;
                    for (; held > 0; held--) s = Math.max(s, detect(pending[(head - held + PRE) % PRE]));
                    s = Math.max(s, detect(buf));
                    best = Math.max(best, s);
                    if (s > THRESHOLD && now - lastWake > 2000) { lastWake = now; Log.i("ear", "hey jarvis " + s); wake.heard(s); }
                } else {
                    System.arraycopy(buf, 0, pending[head], 0, buf.length);
                    head = (head + 1) % PRE; held = Math.min(held + 1, PRE);
                }
                if (now >= logAt) { Log.i("ear", "best wake score in 30 s: " + best + ", room level " + Math.round(floor)); best = 0; logAt = now + 30000; }
            }
            if (voskOn || oww == null) {
                fed = true;
                if (vosk.acceptWaveForm(buf, n)) l.onResult(vosk.getResult());
                else l.onPartialResult(vosk.getPartialResult());
            } else if (fed) { fed = false; vosk.getFinalResult(); } // drop a half-heard sentence
        }
        try { ar.stop(); } catch (Exception ignored) { }
        ar.release();
        on = false; // ended by itself (read error): the watchdog sees it and starts again
    }

    private float detect(short[] chunk) {
        try { return oww.process(chunk); } catch (Exception e) { Log.w("ear", "wake detector", e); return 0; }
    }

    private static double rms(short[] b) {
        double s = 0;
        for (short v : b) s += (double) v * v;
        return Math.sqrt(s / b.length);
    }
}
