package cn.gdut.connect;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.ImageDecoder;
import android.graphics.Paint;
import android.graphics.RectF;
import android.net.Uri;
import android.os.Build;
import android.view.View;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.StandardCopyOption;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

final class AppWallpaper {
    static final ExecutorService IO = Executors.newSingleThreadExecutor();
    private static final int MAX_BYTES = 20 * 1024 * 1024;
    private static final int MAX_DECODED_SIDE = 2048;
    private static final long MAX_PIXELS = 120_000_000;
    private final Context application;
    private final File image;

    AppWallpaper(Context context) {
        application = context.getApplicationContext();
        image = new File(application.getFilesDir(), "local-wallpaper.image");
    }

    Bitmap load() throws IOException {
        return image.isFile() ? decode(image) : null;
    }

    Bitmap set(Uri uri) throws IOException {
        if (uri == null || !"content".equals(uri.getScheme())) throw new IOException("请选择本机的一张图片。");
        File temporary = File.createTempFile("wallpaper-", ".image", image.getParentFile());
        try {
            long count = 0;
            try (InputStream source = application.getContentResolver().openInputStream(uri);
                 FileOutputStream destination = new FileOutputStream(temporary)) {
                if (source == null) throw new IOException("无法读取所选图片。");
                byte[] buffer = new byte[32 * 1024];
                int length;
                while ((length = source.read(buffer)) != -1) {
                    count += length;
                    if (count > MAX_BYTES) throw new IOException("所选图片超过 20 MB。");
                    destination.write(buffer, 0, length);
                }
            }
            Bitmap result = decode(temporary);
            try {
                Files.move(temporary.toPath(), image.toPath(), StandardCopyOption.ATOMIC_MOVE,
                        StandardCopyOption.REPLACE_EXISTING);
            } catch (AtomicMoveNotSupportedException exception) {
                Files.move(temporary.toPath(), image.toPath(), StandardCopyOption.REPLACE_EXISTING);
            }
            return result;
        } finally {
            Files.deleteIfExists(temporary.toPath());
        }
    }

    void reset() throws IOException {
        Files.deleteIfExists(image.toPath());
    }

    private static Bitmap decode(File file) throws IOException {
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeFile(file.getPath(), bounds);
        int width = bounds.outWidth;
        int height = bounds.outHeight;
        if (width <= 0 || height <= 0 || (long) width * height > MAX_PIXELS) {
            throw new IOException("无法识别图片，或图片尺寸过大。");
        }
        int sample = 1;
        while (Math.max(width, height) / sample > MAX_DECODED_SIDE) sample *= 2;
        Bitmap result;
        if (Build.VERSION.SDK_INT >= 28) {
            int targetSample = sample;
            result = ImageDecoder.decodeBitmap(ImageDecoder.createSource(file), (decoder, info, source) -> {
                decoder.setAllocator(ImageDecoder.ALLOCATOR_SOFTWARE);
                decoder.setTargetSampleSize(targetSample);
            });
        } else {
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inSampleSize = sample;
            result = BitmapFactory.decodeFile(file.getPath(), options);
        }
        if (result == null) throw new IOException("无法打开所选图片。");
        return result;
    }

    static final class Backdrop extends View {
        private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        private final RectF centerCrop = new RectF();
        private Bitmap image;
        private int opacity;

        Backdrop(Context context, int opacity) {
            super(context);
            setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            setOpacity(opacity);
        }

        void setImage(Bitmap value) {
            image = value;
            invalidate();
        }

        void setOpacity(int value) {
            opacity = value;
            invalidate();
        }

        @Override
        protected void onDraw(Canvas canvas) {
            super.onDraw(canvas);
            if (image == null || opacity == 0) return;
            float scale = Math.max(getWidth() / (float) image.getWidth(), getHeight() / (float) image.getHeight());
            float width = image.getWidth() * scale;
            float height = image.getHeight() * scale;
            float left = (getWidth() - width) / 2;
            float top = (getHeight() - height) / 2;
            centerCrop.set(left, top, left + width, top + height);
            paint.setAlpha(Math.round(255 * opacity / 100f));
            canvas.drawBitmap(image, null, centerCrop, paint);
        }
    }
}
