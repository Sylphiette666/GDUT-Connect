package cn.gdut.connect;

import android.content.Context;
import android.content.SharedPreferences;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.util.Base64;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.UUID;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public final class Store {
    private static final Object LOCK = new Object();
    private static final String KEY_ALIAS = "cn.gdut.connect.profiles.v1";
    private static final List<String> CAMPUSES = Arrays.asList("university-town", "panyu", "dongfeng", "longdong");
    private static final int MAX_EVENTS = 40;
    private final SharedPreferences prefs;

    public static final class Profile {
        public final String id, label, username, campus;
        public final boolean consent, agreementAccepted;
        final String revision;

        private Profile(JSONObject json) {
            id = json.optString("id");
            label = json.optString("label");
            username = json.optString("username");
            campus = json.optString("campus");
            consent = json.optBoolean("consent");
            agreementAccepted = json.optBoolean("agreementAccepted");
            revision = json.optString("revision");
        }
    }

    public static final class Event {
        public final String kind, detail;
        public final long at;

        private Event(JSONObject json) {
            kind = json.optString("kind");
            detail = json.optString("detail");
            at = json.optLong("at");
        }
    }

    public Store(Context context) {
        prefs = context.getApplicationContext().getSharedPreferences("gdut_connect", Context.MODE_PRIVATE);
    }

    public List<Profile> profiles() {
        synchronized (LOCK) {
            JSONArray data = array("profiles");
            List<Profile> profiles = new ArrayList<>();
            for (int i = 0; i < data.length(); i++) {
                JSONObject item = data.optJSONObject(i);
                if (item != null) profiles.add(new Profile(item));
            }
            return profiles;
        }
    }

    public Profile active() {
        synchronized (LOCK) {
            return find(prefs.getString("active", ""));
        }
    }

    public Profile find(String id) {
        synchronized (LOCK) {
            JSONObject item = lookup(array("profiles"), id);
            return item == null ? null : new Profile(item);
        }
    }

    public Profile save(String id, String label, String username, String password, String campus,
                        boolean consent, boolean agreementAccepted) throws Exception {
        synchronized (LOCK) {
            label = label == null ? "" : label.trim();
            username = username == null ? "" : username.trim();
            if (!CAMPUSES.contains(campus)) throw new IOException("请选择校区。");
            if (label.length() > 60 || label.matches("(?s).*\\p{Cc}.*")) throw new IOException("账号名称格式不正确。");
            if (username.isEmpty() || username.length() > 100 || username.matches("(?s).*[\\s,\\p{Cc}].*")) {
                throw new IOException("请输入有效的学号或工号。");
            }
            if (!consent) throw new IOException("请确认学校无线认证使用 HTTP。");
            JSONArray data = array("profiles");
            boolean creating = id == null || id.isEmpty();
            JSONObject old = creating ? null : lookup(data, id);
            if (!creating && old == null) throw new IOException("此账号已移除。");
            if (creating) id = UUID.randomUUID().toString();

            int index = data.length();
            for (int i = 0; i < data.length(); i++) {
                JSONObject other = data.getJSONObject(i);
                if (id.equals(other.optString("id"))) {
                    index = i;
                } else if (username.equalsIgnoreCase(other.optString("username")) && campus.equals(other.optString("campus"))) {
                    throw new IOException("此账号已添加到当前校区。");
                }
            }

            JSONObject secret;
            if (password != null && !password.isEmpty()) {
                if (password.length() > 512 || password.indexOf('\u0000') >= 0) throw new IOException("密码格式不正确。");
                secret = seal(id, password);
            } else if (old != null && username.equals(old.optString("username"))) {
                secret = old.getJSONObject("secret");
            } else {
                throw new IOException("请输入校园网密码。");
            }

            JSONObject updated = new JSONObject()
                .put("id", id).put("label", label.isEmpty() ? "校园网账号" : label)
                .put("username", username).put("campus", campus).put("consent", consent)
                .put("agreementAccepted", agreementAccepted).put("secret", secret)
                .put("revision", UUID.randomUUID().toString());
            data.put(index, updated);
            SharedPreferences.Editor editor = prefs.edit().putString("profiles", data.toString())
                .remove(blockKey(id)).remove(blockReasonKey(id));
            if (active() == null) editor.putString("active", id);
            commit(editor);
            return new Profile(updated);
        }
    }

    public void select(String id) throws IOException {
        synchronized (LOCK) {
            if (find(id) == null) throw new IOException("此账号已移除。");
            commit(prefs.edit().putString("active", id));
        }
    }

    public void remove(String id) throws IOException {
        synchronized (LOCK) {
            JSONArray old = array("profiles");
            JSONArray data = new JSONArray();
            for (int i = 0; i < old.length(); i++) {
                JSONObject item = old.optJSONObject(i);
                if (item != null && !item.optString("id").equals(id)) data.put(item);
            }
            SharedPreferences.Editor editor = prefs.edit().putString("profiles", data.toString())
                .remove(blockKey(id)).remove(blockReasonKey(id));
            if (prefs.getString("active", "").equals(id)) {
                JSONObject next = data.optJSONObject(0);
                if (next == null) editor.remove("active");
                else editor.putString("active", next.optString("id"));
            }
            commit(editor);
        }
    }

    String password(Profile profile) throws Exception {
        synchronized (LOCK) {
            JSONObject item = lookup(array("profiles"), profile.id);
            if (item == null || !profile.username.equals(item.optString("username"))) {
                throw new IOException("账号设置已更新，请重新连接。");
            }
            try {
                JSONObject secret = item.getJSONObject("secret");
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                byte[] iv = Base64.decode(secret.getString("iv"), Base64.NO_WRAP);
                cipher.init(Cipher.DECRYPT_MODE, key(false), new GCMParameterSpec(128, iv));
                cipher.updateAAD(profile.id.getBytes(StandardCharsets.UTF_8));
                byte[] bytes = cipher.doFinal(Base64.decode(secret.getString("data"), Base64.NO_WRAP));
                try {
                    return new String(bytes, StandardCharsets.UTF_8);
                } finally {
                    Arrays.fill(bytes, (byte) 0);
                }
            } catch (Exception error) {
                throw new IOException("无法解锁已保存的密码，请重新编辑账号并输入密码。");
            }
        }
    }

    public boolean autoConnect() { return prefs.getBoolean("autoConnect", false); }
    public boolean allowHiddenSsid() { return prefs.getBoolean("allowHiddenSsid", false); }
    public int retrySeconds() { return prefs.getInt("retrySeconds", 5); }
    public int maxRetrySeconds() { return prefs.getInt("maxRetrySeconds", 180); }

    public void setRetrySettings(int retrySeconds, int maxRetrySeconds) throws IOException {
        if (retrySeconds < 1 || retrySeconds > 300 || maxRetrySeconds < retrySeconds || maxRetrySeconds > 3600) {
            throw new IOException("重试间隔超出范围。");
        }
        synchronized (LOCK) {
            commit(prefs.edit().putInt("retrySeconds", retrySeconds).putInt("maxRetrySeconds", maxRetrySeconds)
                .remove("retryLimit"));
        }
    }

    String blockedReason(String id) {
        return prefs.getBoolean(blockKey(id), false) ? prefs.getString(blockReasonKey(id),
            "上次账号认证失败，请核对账号密码后手动连接。") : null;
    }

    void setBlockedReason(Profile expected, String reason) {
        synchronized (LOCK) {
            Profile latest = find(expected.id);
            if (latest == null || !latest.revision.equals(expected.revision)) return;
            SharedPreferences.Editor editor = prefs.edit();
            if (reason == null) editor.remove(blockKey(expected.id)).remove(blockReasonKey(expected.id));
            else editor.putBoolean(blockKey(expected.id), true).putString(blockReasonKey(expected.id), reason);
            editor.apply();
        }
    }

    public void setAutoConnect(boolean enabled) {
        synchronized (LOCK) { prefs.edit().putBoolean("autoConnect", enabled).apply(); }
    }

    public void setAllowHiddenSsid(boolean enabled) {
        synchronized (LOCK) { prefs.edit().putBoolean("allowHiddenSsid", enabled).apply(); }
    }

    public List<Event> events() {
        synchronized (LOCK) {
            JSONArray data = array("events");
            List<Event> events = new ArrayList<>();
            for (int i = 0; i < data.length(); i++) {
                JSONObject item = data.optJSONObject(i);
                if (item != null) events.add(new Event(item));
            }
            return events;
        }
    }

    public void clearEvents() {
        synchronized (LOCK) { prefs.edit().remove("events").apply(); }
    }

    // Only caller-defined messages are used. Remote responses and account data
    // never enter the failure log.
    void recordFailure(String kind, String detail) {
        synchronized (LOCK) {
            JSONArray prior = array("events");
            try {
                JSONObject latest = prior.optJSONObject(0);
                long now = System.currentTimeMillis();
                JSONObject event = new JSONObject().put("kind", kind).put("detail", detail).put("at", now);
                JSONArray events = new JSONArray().put(event);
                boolean repeat = latest != null && detail.equals(latest.optString("detail")) && now - latest.optLong("at") < 60_000;
                for (int i = repeat ? 1 : 0; i < Math.min(prior.length(), MAX_EVENTS - 1); i++) {
                    events.put(prior.get(i));
                }
                prefs.edit().putString("events", events.toString()).apply();
            } catch (JSONException ignored) { }
        }
    }

    private JSONObject seal(String id, String password) throws Exception {
        byte[] bytes = password.getBytes(StandardCharsets.UTF_8);
        try {
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.ENCRYPT_MODE, key(true));
            cipher.updateAAD(id.getBytes(StandardCharsets.UTF_8));
            return new JSONObject()
                .put("iv", Base64.encodeToString(cipher.getIV(), Base64.NO_WRAP))
                .put("data", Base64.encodeToString(cipher.doFinal(bytes), Base64.NO_WRAP));
        } catch (Exception error) {
            throw new IOException("无法将密码加密保存到本机。");
        } finally {
            Arrays.fill(bytes, (byte) 0);
        }
    }

    private static SecretKey key(boolean create) throws Exception {
        KeyStore keyStore = KeyStore.getInstance("AndroidKeyStore");
        keyStore.load(null);
        SecretKey existing = (SecretKey) keyStore.getKey(KEY_ALIAS, null);
        if (existing != null) return existing;
        if (!create) throw new IOException("本机密码密钥不可用。");

        KeyGenerator generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        generator.init(new KeyGenParameterSpec.Builder(KEY_ALIAS,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256).build());
        return generator.generateKey();
    }

    private JSONArray array(String key) {
        try { return new JSONArray(prefs.getString(key, "[]")); }
        catch (JSONException error) { return new JSONArray(); }
    }

    private static JSONObject lookup(JSONArray array, String id) {
        if (id == null || id.isEmpty()) return null;
        for (int i = 0; i < array.length(); i++) {
            JSONObject item = array.optJSONObject(i);
            if (item != null && id.equals(item.optString("id"))) return item;
        }
        return null;
    }

    private static void commit(SharedPreferences.Editor editor) throws IOException {
        if (!editor.commit()) throw new IOException("无法保存本机设置。");
    }

    private static String blockKey(String id) { return "blocked_" + id; }
    private static String blockReasonKey(String id) { return "block_reason_" + id; }
}
