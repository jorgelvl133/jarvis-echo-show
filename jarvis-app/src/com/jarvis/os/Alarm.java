package com.jarvis.os;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import android.os.PowerManager;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

/**
 * Alarms that ring even if the page is frozen or busy: Android's alarm clock wakes the device and opens Jarvis,
 * the page rings it as usual (speech + "para"), and the sound itself is made here, on the alarm channel, getting
 * louder. If the page doesn't answer in 6 s, this rings by itself.
 * The page sends its whole list (timers, alarms, reminders) whenever it changes; only the next one is armed.
 */
public class Alarm extends BroadcastReceiver {
    static final String PREFS = "alarms";

    /** items: [{id, kind, at, label}] from the page. Arms the next one (Android keeps only what we give it). */
    static void schedule(Context c, String json) {
        c.getSharedPreferences(PREFS, 0).edit().putString("list", json).apply();
        arm(c);
    }

    static void arm(Context c) {
        AlarmManager am = c.getSystemService(AlarmManager.class);
        PendingIntent pi = PendingIntent.getBroadcast(c, 0, new Intent(c, Alarm.class), PendingIntent.FLAG_UPDATE_CURRENT);
        String id = null; long at = Long.MAX_VALUE, now = System.currentTimeMillis();
        String fired = c.getSharedPreferences(PREFS, 0).getString("fired", "");
        try {
            JSONArray a = new JSONArray(c.getSharedPreferences(PREFS, 0).getString("list", "[]"));
            for (int i = 0; i < a.length(); i++) {
                JSONObject o = a.getJSONObject(i); long t = o.optLong("at");
                if (t > now - 60000 && t < at && !fired.equals(o.optString("id") + "@" + t)) { at = t; id = o.optString("id"); }
            }
        } catch (Exception e) { Log.w("alarm", "list", e); }
        if (id == null) { am.cancel(pi); return; }
        pi = PendingIntent.getBroadcast(c, 0, new Intent(c, Alarm.class).putExtra("id", id).putExtra("at", at), PendingIntent.FLAG_UPDATE_CURRENT);
        Intent show = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        am.setAlarmClock(new AlarmManager.AlarmClockInfo(Math.max(at, now + 1000), PendingIntent.getActivity(c, 1, show, PendingIntent.FLAG_UPDATE_CURRENT)), pi);
        Log.i("alarm", "armed " + id + " in " + (at - now) / 1000 + " s");
    }

    @Override
    public void onReceive(Context c, Intent i) {
        String id = i.getStringExtra("id");
        Log.i("alarm", "fired " + id);
        // never arm this same one again (a snooze moves `at`, so it gets a new key)
        c.getSharedPreferences(PREFS, 0).edit().putString("fired", id + "@" + i.getLongExtra("at", 0)).commit();
        PowerManager.WakeLock wl = c.getSystemService(PowerManager.class).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "jarvis:alarm");
        wl.acquire(15000);
        c.startActivity(new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP).putExtra("alarm", id));
    }

    /* ---------------- the sound: two-tone chirps, from 35% to full volume in 40 s, on the alarm channel ---------------- */

    private static Thread siren;
    private static volatile boolean ringing;
    private static int savedVol = -1;

    static synchronized void sound(Context c, boolean on) {
        AudioManager am = c.getSystemService(AudioManager.class);
        if (on == ringing) return;
        ringing = on;
        if (!on) {
            if (savedVol >= 0) { am.setStreamVolume(AudioManager.STREAM_ALARM, savedVol, 0); savedVol = -1; }
            return; // the loop sees `ringing` and stops
        }
        savedVol = am.getStreamVolume(AudioManager.STREAM_ALARM);
        am.setStreamVolume(AudioManager.STREAM_ALARM, am.getStreamMaxVolume(AudioManager.STREAM_ALARM), 0);
        siren = new Thread(new Runnable() { public void run() { loop(); } }, "siren");
        siren.start();
    }

    private static void loop() {
        final int rate = 22050;
        short[] chirp = tones(rate);
        AudioTrack t = new AudioTrack.Builder()
            .setAudioAttributes(new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build())
            .setAudioFormat(new AudioFormat.Builder().setSampleRate(rate).setEncoding(AudioFormat.ENCODING_PCM_16BIT).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
            .setBufferSizeInBytes(chirp.length * 2).setTransferMode(AudioTrack.MODE_STREAM).build();
        t.play();
        long start = System.currentTimeMillis();
        try {
            while (ringing && System.currentTimeMillis() - start < 180000) { // never more than 3 minutes
                float v = Math.min(1f, .35f + .65f * (System.currentTimeMillis() - start) / 40000f);
                t.setVolume(v);
                t.write(chirp, 0, chirp.length);
            }
        } finally { t.pause(); t.flush(); t.release(); ringing = false; }
    }

    /** ~1.4 s: three rising two-tone chirps, then a pause. */
    static short[] tones(int rate) {
        short[] b = new short[(int) (rate * 1.4)];
        int n = (int) (rate * .16);
        for (int k = 0; k < 3; k++) {
            double f1 = 784 + k * 110, f2 = f1 * 1.26;
            for (int s = 0; s < n; s++) {
                double tt = (double) s / rate, env = Math.min(1, Math.min(s, n - s) / (rate * .01));
                double f = s < n / 2 ? f1 : f2;
                b[k * (int) (rate * .22) + s] = (short) (Math.sin(2 * Math.PI * f * tt) * env * 26000);
            }
        }
        return b;
    }
}
