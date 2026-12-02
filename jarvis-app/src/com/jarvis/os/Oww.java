package com.jarvis.os;

import android.content.Context;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.FloatBuffer;
import java.util.Collections;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;

/**
 * "Hey Jarvis" detector: openWakeWord's three small models (github.com/dscripka/openWakeWord, models CC BY-NC-SA 4.0),
 * run on the Echo, offline, on every 80 ms of 16 kHz audio. Mirrors openwakeword/utils.py's streaming path:
 * melspectrogram of the last 1280+480 samples (/10 + 2) -> embedding of the last 76 mel frames -> wake model on the
 * last 16 embeddings. ONNX Runtime: TensorFlow Lite 2.16 can't prepare the embedding model on this 32-bit CPU.
 * Not thread-safe: one Ear thread uses it.
 */
class Oww {
    static final int CHUNK = 1280;                // 80 ms
    private static final int CONTEXT = 480;       // 3 mel hops of history, as openWakeWord does
    private static final int MELS = 76, FEATS = 16;
    private final OrtEnvironment env = OrtEnvironment.getEnvironment();
    private final OrtSession mel, emb, kw;
    private final float[] audio = new float[CHUNK + CONTEXT];
    private final float[] mels = new float[MELS * 32];   // rolling, oldest first, row-major [76][32]
    private final float[] feats = new float[FEATS * 96]; // rolling [16][96]
    private int seen;                                     // embeddings computed so far

    Oww(Context c) throws Exception {
        OrtSession.SessionOptions o = new OrtSession.SessionOptions();
        o.setIntraOpNumThreads(1);
        o.setInterOpNumThreads(1);
        try { o.addXnnpack(Collections.singletonMap("intra_op_num_threads", "1")); } // ARM-optimized kernels
        catch (Exception e) { android.util.Log.w("ear", "no XNNPACK for the wake detector", e); }
        mel = env.createSession(read(c, "melspectrogram"), o);
        emb = env.createSession(read(c, "embedding_model"), o);
        kw = env.createSession(read(c, "hey_jarvis_v0.1"), o);
        java.util.Arrays.fill(mels, 1f); // openWakeWord starts from np.ones
    }

    private static byte[] read(Context c, String name) throws Exception {
        InputStream in = c.getAssets().open("oww/" + name + ".onnx");
        ByteArrayOutputStream o = new ByteArrayOutputStream();
        byte[] b = new byte[65536];
        for (int n; (n = in.read(b)) > 0; ) o.write(b, 0, n);
        in.close();
        return o.toByteArray();
    }

    private float[] run(OrtSession s, float[] data, long[] shape) throws Exception {
        try (OnnxTensor t = OnnxTensor.createTensor(env, FloatBuffer.wrap(data), shape);
             OrtSession.Result r = s.run(Collections.singletonMap(s.getInputNames().iterator().next(), t))) {
            FloatBuffer f = ((OnnxTensor) r.get(0)).getFloatBuffer();
            float[] out = new float[f.remaining()];
            f.get(out);
            return out;
        }
    }

    /** One 80 ms chunk (1280 samples) -> "Hey Jarvis" score 0..1; 0 until ~1.3 s of audio has been heard. */
    float process(short[] pcm) throws Exception {
        System.arraycopy(audio, CHUNK, audio, 0, CONTEXT);
        for (int i = 0; i < CHUNK; i++) audio[CONTEXT + i] = pcm[i];
        float[] m = run(mel, audio, new long[]{1, audio.length}); // [1,1,frames,32]
        int frames = m.length / 32;
        int keep = (MELS - frames) * 32;
        System.arraycopy(mels, frames * 32, mels, 0, keep);
        for (int i = 0; i < frames * 32; i++) mels[keep + i] = m[i] / 10f + 2f;

        float[] e = run(emb, mels, new long[]{1, MELS, 32, 1}); // [1,1,1,96]
        System.arraycopy(feats, 96, feats, 0, (FEATS - 1) * 96);
        System.arraycopy(e, 0, feats, (FEATS - 1) * 96, 96);
        if (++seen < FEATS) return 0;
        return run(kw, feats, new long[]{1, FEATS, 96})[0];
    }

    void close() { try { mel.close(); emb.close(); kw.close(); } catch (Exception ignored) { } }
}
