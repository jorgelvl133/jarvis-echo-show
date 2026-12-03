package com.jarvis.os;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * The Jarvis sound for the spoken voice: chest-heavy, less nasal, a small soft room and a touch of warmth.
 */
final class Fx {
    private Fx() { }

    static final class Wav { short[] pcm; int rate; }

    static Wav read(File f) throws IOException {
        byte[] b;
        try (FileInputStream in = new FileInputStream(f); ByteArrayOutputStream o = new ByteArrayOutputStream()) {
            byte[] buf = new byte[16384]; int n; while ((n = in.read(buf)) > 0) o.write(buf, 0, n); b = o.toByteArray();
        }
        ByteBuffer bb = ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN);
        Wav w = new Wav(); int off = 12;
        while (off + 8 <= b.length) {
            String id = new String(b, off, 4, "US-ASCII"); int len = bb.getInt(off + 4);
            if (id.equals("fmt ")) w.rate = bb.getInt(off + 12);
            if (id.equals("data")) {
                len = Math.min(len < 0 ? Integer.MAX_VALUE : len, b.length - off - 8); // engines may leave the size unset
                w.pcm = new short[len / 2];
                for (int i = 0; i < w.pcm.length; i++) w.pcm[i] = bb.getShort(off + 8 + i * 2);
                break;
            }
            off += 8 + len + (len & 1);
        }
        if (w.pcm == null || w.rate <= 0) throw new IOException("not a PCM wav");
        return w;
    }

    static void write(File f, short[] pcm, int rate) throws IOException {
        ByteBuffer bb = ByteBuffer.allocate(44 + pcm.length * 2).order(ByteOrder.LITTLE_ENDIAN);
        bb.put("RIFF".getBytes("US-ASCII")).putInt(36 + pcm.length * 2).put("WAVEfmt ".getBytes("US-ASCII"))
          .putInt(16).putShort((short) 1).putShort((short) 1).putInt(rate).putInt(rate * 2).putShort((short) 2).putShort((short) 16)
          .put("data".getBytes("US-ASCII")).putInt(pcm.length * 2);
        for (short s : pcm) bb.putShort(s);
        try (FileOutputStream o = new FileOutputStream(f)) { o.write(bb.array()); }
    }

    /** RBJ biquad, in place. c = {b0, b1, b2, a1, a2} already divided by a0. */
    private static void biquad(float[] x, double[] c) {
        double x1 = 0, x2 = 0, y1 = 0, y2 = 0;
        for (int i = 0; i < x.length; i++) {
            double y = c[0] * x[i] + c[1] * x1 + c[2] * x2 - c[3] * y1 - c[4] * y2;
            x2 = x1; x1 = x[i]; y2 = y1; y1 = y; x[i] = (float) y;
        }
    }
    private static double[] norm(double b0, double b1, double b2, double a0, double a1, double a2) {
        return new double[] { b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0 };
    }
    private static double[] highPass(double f, int rate) {
        double w = 2 * Math.PI * f / rate, a = Math.sin(w) / (2 * 0.707), c = Math.cos(w);
        return norm((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + a, -2 * c, 1 - a);
    }
    private static double[] peak(double f, double q, double db, int rate) {
        double w = 2 * Math.PI * f / rate, a = Math.sin(w) / (2 * q), c = Math.cos(w), g = Math.pow(10, db / 40);
        return norm(1 + a * g, -2 * c, 1 - a * g, 1 + a / g, -2 * c, 1 - a / g);
    }

    private static double[] lowShelf(double f, double db, int rate) {
        double A = Math.pow(10, db / 40), w = 2 * Math.PI * f / rate, c = Math.cos(w), sq = 2 * Math.sqrt(A) * Math.sin(w) / 2 * Math.sqrt(2);
        return norm(A * ((A + 1) - (A - 1) * c + sq), 2 * A * ((A - 1) - (A + 1) * c), A * ((A + 1) - (A - 1) * c - sq),
            (A + 1) + (A - 1) * c + sq, -2 * ((A - 1) + (A + 1) * c), (A + 1) + (A - 1) * c - sq);
    }
    private static double[] highShelf(double f, double db, int rate) {
        double A = Math.pow(10, db / 40), w = 2 * Math.PI * f / rate, c = Math.cos(w), sq = 2 * Math.sqrt(A) * Math.sin(w) / 2 * Math.sqrt(2);
        return norm(A * ((A + 1) + (A - 1) * c + sq), -2 * A * ((A - 1) + (A + 1) * c), A * ((A + 1) + (A - 1) * c - sq),
            (A + 1) - (A - 1) * c + sq, 2 * ((A - 1) - (A + 1) * c), (A + 1) - (A - 1) * c - sq);
    }

    /** Where speech ends: the last 20 ms window louder than -45 dB. The engine leaves ~0.7 s of silence after each sentence. */
    private static int speechEnd(short[] in, int rate) {
        int win = Math.max(1, rate / 50);
        for (int s = (in.length / win - 1) * win; s >= 0; s -= win) {
            double e = 0; for (int i = s; i < s + win && i < in.length; i++) e += (in[i] / 32768.0) * (in[i] / 32768.0);
            if (10 * Math.log10(e / win + 1e-12) > -45) return Math.min(in.length, s + win);
        }
        return in.length;
    }

    // Tuned on the Echo's own voice with a test bench (scratch): no fixed-delay echoes (they ring like a robot),
    // tone within ~4 dB of the natural voice: more chest, 3 dB less nasal, less air.
    static short[] process(short[] in, int rate) {
        int n = speechEnd(in, rate) + rate * 3 / 10; // a natural 0.3 s pause between sentences (the room fades inside it)
        float[] y = new float[n];
        for (int i = 0; i < n && i < in.length; i++) y[i] = in[i] / 32768f;
        // 1) tone (frequencies before the player's slow-down)
        biquad(y, highPass(70, rate));
        biquad(y, lowShelf(200, 4, rate));      // chest
        biquad(y, peak(450, 1.2, -1.5, rate));  // less mud
        biquad(y, peak(1050, 1.0, -3, rate));   // less nose
        biquad(y, peak(2800, 1.1, 1.5, rate));  // clear words
        biquad(y, highShelf(6500, -4, rate));   // less hiss: an older voice
        // 2) a small soft room: four damped combs at unrelated lengths + two allpasses, mostly dry
        float[] wet = new float[n];
        for (double ms : new double[] { 29.7, 37.1, 41.1, 43.7 }) {
            int len = (int) Math.round(ms * rate / 1000); float[] buf = new float[len]; int p = 0; float lp = 0;
            for (int i = 0; i < n; i++) { float o = buf[p]; lp = o * 0.6f + lp * 0.4f; buf[p] = y[i] + lp * 0.55f; wet[i] += o * 0.25f; p = (p + 1) % len; }
        }
        for (double ms : new double[] { 5, 1.7 }) {
            int len = (int) Math.round(ms * rate / 1000); float[] buf = new float[len]; int p = 0;
            for (int i = 0; i < n; i++) { float bo = buf[p], v = wet[i] + bo * 0.5f; buf[p] = v; wet[i] = bo - v * 0.5f; p = (p + 1) % len; }
        }
        // 3) a touch of warmth (soft saturation), then peak at about -1 dB
        double k = 1.5, tk = Math.tanh(k);
        float max = 1e-6f;
        for (int i = 0; i < n; i++) { y[i] = (float) (Math.tanh((y[i] + wet[i] * 0.1f) * k) / tk); max = Math.max(max, Math.abs(y[i])); }
        float g = 0.89f / max;
        short[] out = new short[n];
        for (int i = 0; i < n; i++) out[i] = (short) Math.round(Math.max(-1f, Math.min(1f, y[i] * g)) * 32767);
        return out;
    }
}
