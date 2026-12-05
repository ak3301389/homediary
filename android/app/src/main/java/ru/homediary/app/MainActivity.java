package ru.homediary.app;

import android.Manifest;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;

import androidx.activity.EdgeToEdge;
import androidx.appcompat.app.AppCompatActivity;
import androidx.core.app.ActivityCompat;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import androidx.core.view.WindowCompat;

import com.getcapacitor.BridgeActivity;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // Плагин регистрируем строго ДО super.onCreate(): BridgeActivity.onCreate()
        // собирает Bridge из своего bridgeBuilder, и класс, добавленный позже,
        // в мост уже не попадёт (registerPlugin() пишет именно в bridgeBuilder).
        registerPlugin(AndroidUpdaterPlugin.class);

        super.onCreate(savedInstanceState);

        EdgeToEdge.enable(this);

        // Белые иконки статус-бара (часы, батарея, Wi-Fi): шапка приложения всегда
        // тёмная, поэтому «светлая» (тёмная по цвету) схема иконок не подходит.
        WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView())
            .setAppearanceLightStatusBars(false);

        // Звук напоминания (notification.mp3) должен играть сразу, без клика по
        // экрану: WebView по умолчанию требует пользовательский жест.
        WebView webView = getBridge().getWebView();
        if (webView != null) {
            WebSettings settings = webView.getSettings();
            settings.setMediaPlaybackRequiresUserGesture(false);
        }
    }

    /**
     * Нативный мост для веб-части (www/app.js):
     *   • downloadAndInstall            — скачивание APK релиза + установщик;
     *   • requestNotificationPermission — POST_NOTIFICATIONS на Android 13+;
     *   • showNotification              — системное уведомление-напоминание.
     *
     * Класс вложенный и статический: Capacitor создаёт экземпляр через
     * getDeclaredConstructor().newInstance(), а имя плагина в JS берётся из
     * аннотации (@CapacitorPlugin(name = "AndroidUpdater")), поэтому имя класса
     * роли не играет.
     */
    @CapacitorPlugin(name = "AndroidUpdater")
    public static class AndroidUpdaterPlugin extends Plugin {

        // Имя файла обновления внутри cacheDir (см. res/xml/file_paths.xml).
        private static final String APK_NAME = "update.apk";
        private static final String CHANNEL_ID = "home_diary_alerts";
        private static final String CHANNEL_NAME = "Напоминания";
        private static final int NOTIFICATION_ID = 1001;
        private static final int REQ_POST_NOTIFICATIONS = 1011;
        private static final long[] VIBRATION_PATTERN = { 0, 300, 200, 300 };
        private static final int MAX_REDIRECTS = 10;

        // ----------------------------------------------------------- обновление

        @PluginMethod
        public void downloadAndInstall(PluginCall call) {
            String url = call.getString("url");
            if (url == null || url.trim().isEmpty()) {
                call.reject("Не передан url для скачивания APK");
                return;
            }

            final Context context = getContext().getApplicationContext();
            final File apkFile = new File(getContext().getCacheDir(), APK_NAME);
            final String source = url.trim();

            // Скачивание — в фоне: WebView не должен подвисать на десятки секунд.
            new Thread(
                () -> {
                    try {
                        downloadApk(source, apkFile);
                        launchInstaller(context, apkFile);
                        runOnUi(() -> call.resolve(new JSObject().put("path", apkFile.getAbsolutePath())));
                    } catch (Exception ex) {
                        runOnUi(() -> call.reject("Не удалось скачать обновление: " + ex.getMessage(), ex));
                    }
                },
                "android-updater-download"
            )
                .start();
        }

        /**
         * Скачивает файл в target, вручную разбирая редиректы: GitHub Releases
         * отвечает 302 на objects.githubusercontent.com, а HttpURLConnection не
         * следует за сменой хоста, поэтому Location читаем сами.
         */
        private void downloadApk(String url, File target) throws IOException {
            if (target.exists() && !target.delete()) {
                throw new IOException("Не удалось перезаписать " + target.getName());
            }

            String currentUrl = url;
            for (int hop = 0; hop < MAX_REDIRECTS; hop++) {
                HttpURLConnection connection = (HttpURLConnection) new URL(currentUrl).openConnection();
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(20000);
                connection.setReadTimeout(60000);
                connection.setRequestProperty("Accept", "application/octet-stream");
                connection.setRequestProperty("User-Agent", "HomeDiary-AndroidUpdater");

                int code = connection.getResponseCode();

                if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                    String location = connection.getHeaderField("Location");
                    connection.disconnect();
                    if (location == null || location.isEmpty()) {
                        throw new IOException("Редирект без заголовка Location");
                    }
                    currentUrl = new URL(new URL(currentUrl), location).toString();
                    continue;
                }

                if (code != HttpURLConnection.HTTP_OK) {
                    connection.disconnect();
                    throw new IOException("HTTP " + code);
                }

                long total = connection.getContentLengthLong();
                long read = 0;
                int lastPercent = -1;

                try (
                    InputStream input = connection.getInputStream();
                    FileOutputStream output = new FileOutputStream(target)
                ) {
                    byte[] buffer = new byte[8192];
                    int chunk;
                    while ((chunk = input.read(buffer)) > 0) {
                        output.write(buffer, 0, chunk);
                        read += chunk;
                        int percent = total > 0 ? (int) Math.min(100, (read * 100) / total) : -1;
                        if (percent != lastPercent) {
                            lastPercent = percent;
                            emitProgress(percent, read, total);
                        }
                    }
                    output.flush();
                } finally {
                    connection.disconnect();
                }

                if (read <= 0) {
                    throw new IOException("Получен пустой файл");
                }
                return;
            }

            throw new IOException("Слишком много редиректов");
        }

        /** Прогресс скачивания в JS: событие updateProgress → #update-status. */
        private void emitProgress(int percent, long bytes, long total) {
            JSObject data = new JSObject();
            data.put("percent", percent);
            data.put("bytes", bytes);
            data.put("total", total);
            runOnUi(() -> notifyListeners("updateProgress", data));
        }

        /** Открывает системный установщик пакетов на скачанный APK. */
        private void launchInstaller(Context context, File apkFile) {
            String authority = context.getPackageName() + ".fileprovider";
            Uri apkUri = FileProvider.getUriForFile(context, authority, apkFile);

            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            context.startActivity(intent);
        }

        /**
         * Ответы плагина и события уходят в WebView, поэтому всё, что приходит из
         * фонового потока, поднимаем на UI-поток (evaluateJavascript не любит
         * чужие потоки).
         */
        private void runOnUi(Runnable action) {
            AppCompatActivity activity = getActivity();
            if (activity == null) {
                action.run();
                return;
            }
            activity.runOnUiThread(action);
        }

        // ---------------------------------------------------------- уведомления

        /**
         * На Android 13+ уведомления требуют runtime-разрешения
         * POST_NOTIFICATIONS. На более старых версиях оно не нужно — сразу
         * отвечаем текущим состоянием.
         */
        @PluginMethod
        public void requestNotificationPermission(PluginCall call) {
            AppCompatActivity activity = getActivity();
            if (activity == null) {
                call.reject("Активность недоступна");
                return;
            }

            if (Build.VERSION.SDK_INT < 33) {
                call.resolve(new JSObject().put("granted", notificationsEnabled()));
                return;
            }

            int state = ContextCompat.checkSelfPermission(activity, Manifest.permission.POST_NOTIFICATIONS);
            if (state == PackageManager.PERMISSION_GRANTED) {
                call.resolve(new JSObject().put("granted", true));
                return;
            }

            // Системный диалог появляется асинхронно, поэтому call закрываем сразу:
            // веб-часть не должна ждать ответа пользователя, а фактическую выдачу
            // разрешения и так видно по areNotificationsEnabled().
            ActivityCompat.requestPermissions(activity, new String[] { Manifest.permission.POST_NOTIFICATIONS }, REQ_POST_NOTIFICATIONS);
            call.resolve(new JSObject().put("granted", false).put("requested", true));
        }

        /** Системное уведомление-напоминание (канал IMPORTANCE_HIGH: звук + вибрация). */
        @PluginMethod
        public void showNotification(PluginCall call) {
            String title = call.getString("title", "Бытовой дневник");
            String body = call.getString("body", "");

            Context context = getContext().getApplicationContext();
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) {
                call.reject("NotificationManager недоступен");
                return;
            }
            ensureChannel(context, manager);

            // Тап по уведомлению открывает приложение. Строго ACTION_MAIN +
            // CATEGORY_LAUNCHER, без extras и без deleteIntent: любое содержимое
            // в интенте ломает переиспользование PendingIntent и приводит к
            // открытию «пустой» активити.
            Intent intent = new Intent(Intent.ACTION_MAIN);
            intent.setClassName(context, MainActivity.class.getName());
            intent.addCategory(Intent.CATEGORY_LAUNCHER);
            intent.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);

            PendingIntent contentIntent = PendingIntent.getActivity(
                context,
                NOTIFICATION_ID,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
            );

            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(R.mipmap.ic_launcher)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_ALARM)
                .setVibrate(VIBRATION_PATTERN)
                .setAutoCancel(true)
                .setContentIntent(contentIntent);

            try {
                NotificationManagerCompat.from(context).notify(NOTIFICATION_ID, builder.build());
            } catch (SecurityException ex) {
                call.reject("Нет разрешения на уведомления: " + ex.getMessage(), ex);
                return;
            }

            call.resolve(new JSObject().put("shown", true).put("granted", notificationsEnabled()));
        }

        /** Создаёт канал уведомлений один раз: дальше Android хранит его сам. */
        private void ensureChannel(Context context, NotificationManager manager) {
            if (manager.getNotificationChannel(CHANNEL_ID) != null) {
                return;
            }

            NotificationChannel channel = new NotificationChannel(CHANNEL_ID, CHANNEL_NAME, NotificationManager.IMPORTANCE_HIGH);
            channel.setDescription("Напоминания о бытовых задачах");
            channel.enableLights(true);
            channel.enableVibration(true);
            channel.setVibrationPattern(VIBRATION_PATTERN);

            AudioAttributes sound = new AudioAttributes.Builder()
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .build();
            channel.setSound(RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION), sound);

            manager.createNotificationChannel(channel);
        }

        private boolean notificationsEnabled() {
            return NotificationManagerCompat.from(getContext()).areNotificationsEnabled();
        }
    }
}
