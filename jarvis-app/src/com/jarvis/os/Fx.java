package com.jarvis.os;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

/**
 * The "AI butler" sound for the spoken voice: a mature, warm speaker-like band (less top = less youthful),
 * a slightly moving doubled copy (the digital sheen) and a short metallic room. Works on 16-bit mono WAVs.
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
    private static double[] lowPass(double f, int rate) {
        double w = 2 * Math.PI * f / rate, a = Math.sin(w) / (2 * 0.707), c = Math.cos(w);
        return norm((1 - c) / 2, 1 - c, (1 - c) / 2, 1 + a, -2 * c, 1 - a);
    }
    private static double[] peak(double f, double q, double db, int rate) {
        double w = 2 * Math.PI * f / rate, a = Math.sin(w) / (2 * q), c = Math.cos(w), g = Math.pow(10, db / 40);
        return norm(1 + a * g, -2 * c, 1 - a * g, 1 + a / g, -2 * c, 1 - a / g);
    }

    static short[] process(short[] in, int rate) {
        int tail = rate * 45 / 100, n = in.length + tail; // room tail + an unhurried pause between sentences
        float[] x = new float[n];
        for (int i = 0; i < in.length; i++) x[i] = in[i] / 32768f;
        // 1) tone (frequencies before the player's slow-down): no rumble, chest warmth, the nasal honk (~1.1 kHz) and
        //    boxiness (~2.2 kHz) carved out, only a touch of clarity, the bright top rolled off
        biquad(x, highPass(85, rate));
        biquad(x, peak(190, 0.8, 4, rate));
        biquad(x, peak(1100, 1.4, -5, rate));
        biquad(x, peak(2200, 2.0, -2, rate));
        biquad(x, peak(3400, 1.2, 1.5, rate));
        biquad(x, lowPass(8000, rate));
        // 2) digital sheen: a copy 16-20 ms late whose delay drifts slowly (light chorus)
        float[] y = new float[n];
        for (int i = 0; i < n; i++) {
            double d = (0.018 + 0.002 * Math.sin(2 * Math.PI * 0.6 * i / rate)) * rate, j = i - d;
            int k = (int) Math.floor(j); double fr = j - k;
            float late = k >= 0 && k + 1 < n ? (float) (x[k] * (1 - fr) + x[k + 1] * fr) : 0f;
            y[i] = x[i] + 0.2f * late;
        }
        // 3) a small hard room: two feedback combs, mostly dry
        int[] lens = { (int) (0.023 * rate), (int) (0.031 * rate) };
        float[] room = new float[n];
        for (int len : lens) {
            float[] buf = new float[len]; int p = 0;
            for (int i = 0; i < n; i++) { float o = buf[p]; buf[p] = y[i] + o * 0.35f; room[i] += o; p = (p + 1) % len; }
        }
        float max = 1e-6f;
        for (int i = 0; i < n; i++) { y[i] += room[i] * 0.06f; max = Math.max(max, Math.abs(y[i])); }
        float g = 0.89f / max; // peak at about -1 dB
        short[] out = new short[n];
        for (int i = 0; i < n; i++) out[i] = (short) Math.round(Math.max(-1f, Math.min(1f, y[i] * g)) * 32767);
        return out;
    }
}
