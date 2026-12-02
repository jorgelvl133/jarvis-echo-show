package com.jarvis.os;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.ImageFormat;
import android.graphics.PointF;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.media.FaceDetector;
import android.media.Image;
import android.media.ImageReader;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.SystemClock;
import android.util.Log;
import android.util.Size;
import java.nio.ByteBuffer;
import java.util.Collections;

/**
 * Front camera -> where the nearest face is, so the eyes can look at you.
 * The Echo's camera has no face detector of its own and is invisible to the old Camera API,
 * so: Camera2 at the smallest size, and android.media.FaceDetector on a grey frame 1-2 times a second.
 * Frames stay in memory for a moment and are never saved or sent anywhere.
 */
class FaceWatch {
    interface Sink { void face(boolean seen, float x, float y); }

    private final Context ctx;
    private final Sink sink;
    private final Handler bg; // camera work runs here, never on the UI thread
    private boolean wanted;
    private CameraDevice dev;
    private CameraCaptureSession session;
    private ImageReader reader;
    private int rotate; // degrees from sensor to screen (the Echo's screen rotation is 0)
    private boolean front;
    private long lastFrame, lastSent, failedAt = -1L << 30;
    private boolean seen;
    private FaceDetector detector, winDetector;
    private Bitmap frame, winFrame;
    private int[] px, winPx;
    private byte[] bytes;
    private static final int WIN_W = 160, WIN_H = 120; // tracking window, in the ~320-wide frame
    private float lastX = -1, lastY;                   // last face center in that frame (-1: search everywhere)

    FaceWatch(Context ctx, Sink sink) {
        this.ctx = ctx;
        this.sink = sink;
        HandlerThread t = new HandlerThread("face");
        t.start();
        bg = new Handler(t.getLooper());
        ((CameraManager) ctx.getSystemService(Context.CAMERA_SERVICE)).registerAvailabilityCallback(new CameraManager.AvailabilityCallback() {
            public void onCameraAvailable(String id) { // e.g. privacy button turned off again (not our own rest)
                if (dev == null && reader == null && !resting) { failedAt = -1 << 30; if (wanted) open(); }
            }
        }, bg);
    }

    void start() { bg.post(new Runnable() { public void run() { wanted = true; wake(); } }); }
    void stop()  { bg.post(new Runnable() { public void run() { wanted = false; bg.removeCallbacks(probe); resting = false; close(); } }); }

    // Nobody in front for a minute: the camera (and its driver, ~25% CPU) rests, looking for ~3 s every 10 s.
    private static final long AWAY_MS = 60000, LOOK_MS = 2500, REST_MS = 5000;
    private boolean resting;
    private long openedAt, seenAt;
    private final Runnable probe = new Runnable() { public void run() { resting = false; if (wanted) open(); } };
    private void wake() { bg.removeCallbacks(probe); resting = false; seenAt = SystemClock.uptimeMillis(); open(); }

    @SuppressWarnings("MissingPermission") // MainActivity only starts this once CAMERA is granted
    private void open() {
        if (dev != null || reader != null) return;
        // With the Echo's privacy button on, opening the camera crashes its driver: don't keep hammering it.
        // The availability callback (constructor) retries as soon as the camera comes back.
        if (SystemClock.uptimeMillis() - failedAt < 5 * 60000) return;
        try {
            CameraManager cm = (CameraManager) ctx.getSystemService(Context.CAMERA_SERVICE);
            String[] ids = cm.getCameraIdList();
            if (ids.length == 0) { Log.w("face", "no camera"); return; }
            String id = ids[0];
            for (String i : ids) {
                Integer f = cm.getCameraCharacteristics(i).get(CameraCharacteristics.LENS_FACING);
                if (f != null && f == CameraCharacteristics.LENS_FACING_FRONT) { id = i; break; }
            }
            CameraCharacteristics ch = cm.getCameraCharacteristics(id);
            Integer facing = ch.get(CameraCharacteristics.LENS_FACING);
            Integer orient = ch.get(CameraCharacteristics.SENSOR_ORIENTATION);
            front = facing == null || facing != CameraCharacteristics.LENS_FACING_BACK;
            int o = orient == null ? 0 : orient;
            rotate = front ? (360 - o) % 360 : o;
            // With the privacy button on, the Echo's driver publishes half-empty camera info (Android throws here)
            // and opening the camera would crash it: so this check doubles as "is the camera switched on?".
            android.hardware.camera2.params.StreamConfigurationMap map;
            try { map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP); } catch (NullPointerException e) { map = null; }
            if (map == null) { Log.w("face", "camera off (privacy button?)"); failedAt = SystemClock.uptimeMillis(); return; }
            Size best = null;
            Size[] sizes = map.getOutputSizes(ImageFormat.YUV_420_888);
            if (sizes != null) for (Size s : sizes)
                if (s.getWidth() >= 320 && (best == null || s.getWidth() * s.getHeight() < best.getWidth() * best.getHeight())) best = s;
            if (best == null) best = new Size(640, 480);
            Log.i("face", "camera " + id + " front=" + front + " orient=" + o + " " + best);
            openedAt = SystemClock.uptimeMillis();
            reader = ImageReader.newInstance(best.getWidth(), best.getHeight(), ImageFormat.YUV_420_888, 2);
            reader.setOnImageAvailableListener(new ImageReader.OnImageAvailableListener() {
                public void onImageAvailable(ImageReader r) { onImage(r); }
            }, bg);
            cm.openCamera(id, new CameraDevice.StateCallback() {
                public void onOpened(CameraDevice d) {
                    dev = d;
                    if (!wanted) { close(); return; }
                    startSession();
                }
                public void onDisconnected(CameraDevice d) { dev = d; close(); } // another app took the camera
                public void onError(CameraDevice d, int e) { Log.w("face", "camera error " + e); failedAt = SystemClock.uptimeMillis(); dev = d; close(); }
            }, bg);
        } catch (Exception e) {
            Log.w("face", "no camera", e);
            failedAt = SystemClock.uptimeMillis();
            close();
        }
    }

    private void startSession() {
        try {
            dev.createCaptureSession(Collections.singletonList(reader.getSurface()), new CameraCaptureSession.StateCallback() {
                public void onConfigured(CameraCaptureSession s) {
                    if (dev == null) return;
                    session = s;
                    try {
                        CaptureRequest.Builder b = dev.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
                        b.addTarget(reader.getSurface());
                        // we look at ~3 frames a second: 15 fps (a range this camera lists) halves the driver's CPU vs 30
                        b.set(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, new android.util.Range<Integer>(15, 15));
                        s.setRepeatingRequest(b.build(), null, bg);
                    } catch (Exception e) { Log.w("face", "request: " + e); close(); }
                }
                public void onConfigureFailed(CameraCaptureSession s) { Log.w("face", "session failed"); close(); }
            }, bg);
        } catch (Exception e) { Log.w("face", "session: " + e); close(); }
    }

    private void close() {
        if (session != null) { try { session.close(); } catch (Exception ignored) {} session = null; }
        if (dev != null) { dev.close(); dev = null; }
        if (reader != null) { reader.close(); reader = null; }
        lastX = -1;
        if (seen) { seen = false; sink.face(false, 0, 0); }
    }

    private void onImage(ImageReader r) {
        Image img = r.acquireLatestImage();
        if (img == null) return;
        try {
            long now = SystemClock.uptimeMillis();
            // ~9/s while following someone (small window around them), 2/s to notice someone arriving (whole frame)
            if (now - lastFrame < (seen ? 110 : 500)) return;
            lastFrame = now;
            int w = img.getWidth(), h = img.getHeight();
            int k = Math.max(1, w / 320), sw = (w / k) & ~1, sh = h / k; // ~320 wide: far faces stay big enough; even width for FaceDetector
            if (detector == null || frame.getWidth() != sw || frame.getHeight() != sh) {
                detector = new FaceDetector(sw, sh, 1);
                frame = Bitmap.createBitmap(sw, sh, Bitmap.Config.RGB_565);
                px = new int[sw * sh];
                winDetector = new FaceDetector(WIN_W, WIN_H, 1);
                winFrame = Bitmap.createBitmap(WIN_W, WIN_H, Bitmap.Config.RGB_565);
                winPx = new int[WIN_W * WIN_H];
            }
            Image.Plane luma = img.getPlanes()[0];
            ByteBuffer buf = luma.getBuffer();
            int row = luma.getRowStride(), step = luma.getPixelStride();
            if (bytes == null || bytes.length < buf.remaining()) bytes = new byte[buf.remaining()];
            buf.get(bytes, 0, buf.remaining()); // one bulk copy: per-pixel ByteBuffer.get was slow
            // Tracking: once a face is found, search only a 160x120 window around it (4x less work than the frame);
            // lost in the window -> the whole frame next time.
            boolean win = seen && lastX >= 0 && sw >= WIN_W && sh >= WIN_H;
            int ox = win ? Math.max(0, Math.min(sw - WIN_W, (int) lastX - WIN_W / 2)) : 0;
            int oy = win ? Math.max(0, Math.min(sh - WIN_H, (int) lastY - WIN_H / 2)) : 0;
            int cw = win ? WIN_W : sw, ch = win ? WIN_H : sh;
            int[] p = win ? winPx : px;
            for (int y = 0; y < ch; y++) {
                int base = (oy + y) * k * row;
                for (int x = 0; x < cw; x++) {
                    int g = bytes[base + (ox + x) * k * step] & 0xff;
                    p[y * cw + x] = 0xff000000 | (g << 16) | (g << 8) | g;
                }
            }
            Bitmap bmp = win ? winFrame : frame;
            bmp.setPixels(p, 0, cw, 0, 0, cw, ch);
            FaceDetector.Face[] found = new FaceDetector.Face[1];
            long t0 = SystemClock.uptimeMillis();
            boolean hit = (win ? winDetector : detector).findFaces(bmp, found) > 0 && found[0].confidence() > .3f;
            stat(SystemClock.uptimeMillis() - t0, hit, win);
            if (hit) {
                PointF m = new PointF();
                found[0].getMidPoint(m);
                lastX = ox + m.x; lastY = oy + m.y;
                report(true, lastX / sw * 2 - 1, lastY / sh * 2 - 1);
                seenAt = now;
            } else {
                if (win) lastX = -1;
                report(false, 0, 0);
                if (now - seenAt > AWAY_MS && now - openedAt > LOOK_MS) { // nobody around: rest, then look again
                    resting = true; close(); bg.postDelayed(probe, REST_MS);
                }
            }
        } catch (Exception e) {
            Log.w("face", "frame: " + e);
        } finally {
            img.close();
        }
    }

    private long statAt, statMs;
    private int statN, statHit, statWin;
    /** Every 30 s: how many searches, how long each took, how many found a face (logcat "face"). */
    private void stat(long ms, boolean hit, boolean win) {
        statN++; statMs += ms; if (hit) statHit++; if (win) statWin++;
        long now = SystemClock.uptimeMillis();
        if (now - statAt < 30000) return;
        Log.i("face", statN + " searches (" + statWin + " in the window), " + (statMs / Math.max(1, statN)) + " ms each, " + statHit + " found");
        statAt = now; statN = statHit = statWin = 0; statMs = 0;
    }

    /** Sensor coords (-1..1) -> the screen as you see it: a front camera works like a mirror. */
    private void report(boolean on, float sx, float sy) {
        long now = SystemClock.uptimeMillis();
        if (!on && !seen) return;
        if (!on && now - lastSent < 1500) return; // a missed frame or two isn't someone leaving
        if (on) lastSent = now;
        seen = on;
        if (!on) { sink.face(false, 0, 0); return; }
        double a = Math.toRadians(rotate);
        float mx = front ? -sx : sx; // the person on your left shows on the sensor's right
        float x = (float) (mx * Math.cos(a) - sy * Math.sin(a)), y = (float) (mx * Math.sin(a) + sy * Math.cos(a));
        sink.face(true, x, y);
    }
}
